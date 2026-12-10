const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { issueKey, verifyKey, revokeKey } = require("./keys");
async function issueLegacy(directory, duration, now = Date.now()) {
    const result = await issueKey(directory, duration, now, "gemini");
    await fs.writeFile(path.join(directory, result.id), JSON.stringify({ expiresAt: result.expiresAt }));
    return result;
}
const { createModelServer } = require("./server");
const { createSecurity } = require("./security");

test("security limits persist across restart and isolate identifiers", async (t) => {
    const directory = await tempDirectory(t);
    let limits = createSecurity(directory);
    assert.equal(await limits.limit('test', 'first', 2, 1000), true);
    assert.equal(await limits.limit('test', 'first', 2, 1001), true);
    limits = createSecurity(directory);
    assert.equal(await limits.limit('test', 'first', 2, 1002), false);
    assert.equal(await limits.limit('test', 'second', 2, 1002), true);
    assert.equal(await limits.limit('test', 'first', 2, 61000), true);
});
const { claudeUpstream } = require("./claude-upstream");

async function tempDirectory(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "model-gateway-"));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

async function fixture(t, upstreamFetch) {
    const directory = await tempDirectory(t);
    const { key } = await issueLegacy(directory, "12h");
    const server = createModelServer({ directory, upstreamFetch,
        claude: claudeUpstream("https://api.anthropic.com", "api-key"),
        providerKeys: { gemini: "google-only", claude: "anthropic-only", deepseek: "deepseek-only" }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { directory, key, url: `http://127.0.0.1:${server.address().port}` };
}

test("12h, 24h, 1d, 1w expire at the correct time; raw keys are not persisted", async (t) => {
    const directory = await tempDirectory(t);
    for (const [duration, hours] of Object.entries({ "1h": 1, "2h": 2, "6h": 6, "12h": 12, "24h": 24, "1d": 24, "1w": 168 })) {
        const { key, id, expiresAt } = await issueLegacy(directory, duration, 1000);
        assert.equal(expiresAt, 1000 + hours * 3600000);
        assert.deepEqual(await verifyKey(directory, key, expiresAt - 1), { id, provider: null });
        assert.equal(await verifyKey(directory, key, expiresAt), null);
        assert(!([...(await fs.readdir(directory)), await fs.readFile(path.join(directory, id), "utf8")].join(" ")).includes(key));
        await revokeKey(directory, id);
        assert.equal(await verifyKey(directory, key, 1000), null);
    }
    await assert.rejects(issueKey(directory, "invalid", Date.now(), "gemini"));
});

test("routes the same key to Gemini, Claude streaming, and DeepSeek using server credentials", async (t) => {
    const calls = [];
    const { url, key } = await fixture(t, async (target, request) => {
        calls.push({ target, headers: request.headers, body: request.body });
        if (target.host === "api.anthropic.com") {
            return new Response("event: message_stop\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
    });
    const chat = JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] });
    const geminiModels = await fetch(url + "/gemini/v1beta/models?pageToken=2&key=ignored", { headers: { "x-goog-api-key": key } });
    assert.equal(geminiModels.status, 200);
    const requests = [
        ["/gemini/v1beta/openai/chat/completions", { Authorization: `Bearer ${key}` }],
        ["/claude/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01" }],
        ["/deepseek/v1/chat/completions", { Authorization: `Bearer ${key}` }]
    ];
    for (const [route, headers] of requests) {
        const response = await fetch(url + route, { method: "POST", headers, body: chat });
        assert.equal(response.status, 200);
        assert((await response.text()).length > 0);
        if (route.includes("/claude/")) assert.match(response.headers.get("content-type"), /event-stream/);
    }
    assert.equal(calls[0].target.search, "?pageToken=2");
    assert.equal(calls[0].headers.get("x-goog-api-key"), "google-only");
    assert.equal(calls[1].headers.get("authorization"), "Bearer google-only");
    assert.equal(calls[2].headers.get("x-api-key"), "anthropic-only");
    assert.equal(calls[3].headers.get("authorization"), "Bearer deepseek-only");
    assert.equal(JSON.parse(calls[3].body).max_tokens, 8192);
    assert(!calls.some(({ headers }) => [...headers.values()].includes(key)));
});

test("rejects expired keys and unrelated routes; upstream authentication errors omit secrets", async (t) => {
    const { directory, url, key } = await fixture(t, async () => new Response("google-only", { status: 401 }));
    const expired = await issueLegacy(directory, "12h", 0);
    const models = url + "/gemini/v1beta/models";
    assert.equal((await fetch(models)).status, 401);
    assert.equal((await fetch(models, { headers: { "x-goog-api-key": expired.key } })).status, 401);
    assert.equal((await fetch(url + "/claude/v1/admin/api_keys", { headers: { "x-api-key": key } })).status, 404);
    const response = await fetch(models, { headers: { "x-goog-api-key": key } });
    assert.equal(response.status, 502);
    assert(!(await response.text()).includes("google-only"));
});

test("health check is public and a new server instance reads existing key records", async (t) => {
    const directory = await tempDirectory(t);
    const { key } = await issueLegacy(directory, "1w");
    const options = { directory, providerKeys: { gemini: "server-only" },
        upstreamFetch: async () => Response.json({ models: [] })
    };
    for (let restart = 0; restart < 2; restart += 1) {
        const server = createModelServer(options);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        try {
            const url = `http://127.0.0.1:${server.address().port}`;
            const health = await fetch(url + "/healthz");
            assert.deepEqual(await health.json(), { ok: true });
            const response = await fetch(url + "/gemini/v1beta/models", { headers: { "x-goog-api-key": key } });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { models: [] });
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    }
});

test("Claude proxy uses its configured HTTPS endpoint and only forwards the upstream bearer key", async (t) => {
    const directory = await tempDirectory(t);
    const { key } = await issueLegacy(directory, "12h");
    const calls = [];
    const server = createModelServer({
        directory,
        providerKeys: { claude: "provider-token" },
        claude: claudeUpstream("https://relay.example/path/v1/", "bearer"),
        upstreamFetch: async (url, request) => {
            calls.push({ url: url.href, headers: request.headers });
            return Response.json({ ok: true });
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const root = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(root + "/claude/v1/models?limit=2", { headers: { "x-api-key": key } })).status, 200);
    assert.equal((await fetch(root + "/claude/v1/messages", { method: "POST", headers: { "x-api-key": key },
        body: JSON.stringify({ model: "claude-test", messages: [] }) })).status, 200);
    assert.deepEqual(calls.map(({ url }) => url), [
        "https://relay.example/path/v1/models?limit=2", "https://relay.example/path/v1/messages"
    ]);
    for (const { headers } of calls) {
        assert.equal(headers.get("authorization"), "Bearer provider-token");
        assert.equal(headers.get("x-api-key"), null);
    }
    assert.throws(() => claudeUpstream("http://relay.example"));
});

test("gateway returns the verified catalog only to a valid key and hides providers without credentials", async (t) => {
    const directory = await tempDirectory(t);
    const { key } = await issueLegacy(directory, "12h");
    const catalogPath = path.join(directory, "catalog.json");
    const gemini = { result: "checked", models: [{ id: "gemini-ok", name: "Verified model" }] };
    await fs.writeFile(catalogPath, JSON.stringify({ checkedAt: "test", providers: {
        gemini, deepseek: { result: "checked", models: [{ id: "deepseek-ok", name: "Other model" }] }
    }}));
    const server = createModelServer({ directory, catalogPath, providerKeys: { gemini: "configured" } });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/models/verified`;
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    assert.deepEqual((await response.json()).providers, {
        gemini, deepseek: { result: "missing-key", models: [] }
    });
});

test("web admin requires a session and same-origin writes; issue, list, revoke and logout work", async (t) => {
    const directory = await tempDirectory(t);
    const password = "test-only-admin-password-012345";
    const server = createModelServer({ directory, adminOptions: { password, publicUrl: "https://gateway.example" },
        providerKeys: { gemini: "test-google-only", deepseek: "rejected-upstream-secret" },
        upstreamFetch: async (url) => new URL(url).hostname === "api.deepseek.com"
            ? new Response("rejected-upstream-secret", { status: 401 })
            : Response.json({ models: [] })
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}`;
    const requiredOrigin = "https://gateway.example";
    const post = (route, data, { cookie, origin = requiredOrigin } = {}) => fetch(url + route, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...(cookie && { Cookie: cookie }) },
        body: JSON.stringify(data)
    });
    const page = await fetch(url + "/admin");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert(!(await page.text()).includes("test-google-only"));
    for (const asset of ["style.css", "app.js"]) assert.equal((await fetch(url + "/admin/" + asset)).status, 200);
    assert.equal((await fetch(url + "/admin/.env")).status, 404);
    assert.equal((await post("/admin/api/keys", { duration: "12h" })).status, 401);
    assert.equal((await post("/admin/api/login", { password }, { origin: "https://other.example" })).status, 403);
    assert.equal((await post("/admin/api/login", { password: "wrong" })).status, 401);
    const login = await post("/admin/api/login", { password });
    assert.equal(login.status, 200);
    const header = login.headers.get("set-cookie");
    assert.match(header, /^__Host-gateway_admin=/);
    assert.match(header, /HttpOnly; SameSite=Strict; Secure/);
    const cookie = header.split(";")[0];
    assert.equal((await post("/admin/api/keys", { duration: "12h" }, { cookie, origin: "https://other.example" })).status, 403);
    assert.equal((await post("/admin/api/revoke", { id: "../.env" }, { cookie })).status, 400);
    assert.equal((await post("/admin/api/keys", { duration: "custom" }, { cookie })).status, 400);
    const rejected = await post("/admin/api/keys", { duration: "12h", provider: "deepseek" }, { cookie });
    assert.equal(rejected.status, 503);
    assert(!(await rejected.text()).includes("rejected-upstream-secret"));
    const response = await post("/admin/api/keys", { duration: "12h", provider: "gemini" }, { cookie });
    assert.equal(response.status, 201);
    const { id, key } = await response.json();
    const catalog = await fetch(url + "/models/verified", { headers: { Authorization: `Bearer ${key}` } });
    assert.equal((await catalog.json()).keyProvider, "gemini");
    const listed = await (await fetch(url + "/admin/api/keys", { headers: { Cookie: cookie } })).json();
    assert.deepEqual(listed.keys.map((record) => record.id), [id]);
    assert(!JSON.stringify(listed).includes(key));
    const lookup = () => fetch(url + "/gemini/v1beta/models", { headers: { "x-goog-api-key": key } });
    assert.equal((await lookup()).status, 200);
    assert.equal((await post("/admin/api/revoke", { id }, { cookie })).status, 200);
    assert.equal((await lookup()).status, 401);
    assert.equal((await post("/admin/api/logout", {}, { cookie })).status, 200);
    assert.equal((await fetch(url + "/admin/api/keys", { headers: { Cookie: cookie } })).status, 401);
});

test("local admin trust cannot be obtained by spoofing a localhost Host behind a proxy", async (t) => {
    const directory = await tempDirectory(t);
    const server = createModelServer({
        directory, adminOptions: { password: "test-only-admin-password-012345", publicUrl: "" }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    const response = await fetch(`http://127.0.0.1:${port}/admin/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: `localhost:${port}`,
            Origin: `http://localhost:${port}`, "X-Forwarded-For": "203.0.113.1" },
        body: JSON.stringify({ password: "test-only-admin-password-012345" })
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("set-cookie"), null);
});

test("login limit persists across server restarts", async (t) => {
    const directory = await tempDirectory(t);
    const options = { directory, adminOptions: { password: "test-only-admin-password-012345", publicUrl: "https://gateway.example" } };
    async function start() {
        const server = createModelServer(options);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        return server;
    }
    async function login(server) {
        return fetch(`http://127.0.0.1:${server.address().port}/admin/api/login`, {
            method: "POST", headers: { "Content-Type": "application/json", Origin: "https://gateway.example" },
            body: JSON.stringify({ password: "wrong" })
        });
    }
    let server = await start();
    try {
        for (let attempt = 0; attempt < 8; attempt++) assert.equal((await login(server)).status, 401);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    server = await start();
    try {
        assert.equal((await login(server)).status, 429);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test("rejects either oversized token field before forwarding", async (t) => {
    let called = false;
    const { url, key } = await fixture(t, async () => { called = true; return Response.json({}); });
    const response = await fetch(url + "/gemini/v1beta/openai/chat/completions", {
        method: "POST", headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "test", messages: [], max_tokens: 90000, max_completion_tokens: 1 })
    });
    assert.equal(response.status, 400);
    assert.equal(called, false);
});

test("new keys only access their selected provider and persist across restart", async (t) => {
    const directory = await tempDirectory(t);
    const keys = {};
    for (const provider of ["gemini", "claude", "deepseek"]) {
        keys[provider] = await issueKey(directory, "1h", Date.now(), provider);
    }
    const calls = [];
    const options = { directory, providerKeys: { gemini: "g", claude: "c", deepseek: "d" },
        upstreamFetch: async (url) => { calls.push(url.host); return Response.json({ ok: true }); } };
    const server = createModelServer(options);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const root = `http://127.0.0.1:${server.address().port}`;
    const endpoints = {
        gemini: "/gemini/v1beta/openai/chat/completions",
        claude: "/claude/v1/messages",
        deepseek: "/deepseek/v1/chat/completions"
    };
    for (const [owner, { key }] of Object.entries(keys)) {
        assert.equal((await verifyKey(directory, key)).provider, owner);
        for (const [provider, endpoint] of Object.entries(endpoints)) {
            const response = await fetch(root + endpoint, {
                method: "POST", headers: { Authorization: `Bearer ${key}` },
                body: JSON.stringify({ model: "test", messages: [] })
            });
            assert.equal(response.status, provider === owner ? 200 : 403);
        }
        const catalog = await (await fetch(root + "/models/verified", {
            headers: { Authorization: `Bearer ${key}` }
        })).json();
        for (const provider of Object.keys(endpoints)) {
            if (provider !== owner) assert.deepEqual(catalog.providers[provider].models, []);
        }
    }
    assert.equal(calls.length, 3);
});
