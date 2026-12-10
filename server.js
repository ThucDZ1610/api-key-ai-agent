const http = require("node:http");
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { keyDirectory, verifyKey } = require("./keys");
const { createAdmin } = require("./admin");
const { claudeUpstream } = require("./claude-upstream");
const { createSecurity, audit, peer } = require("./security");

const routes = new Map([
    ["GET /gemini/v1beta/models", ["gemini", "https://generativelanguage.googleapis.com/v1beta/models", ["pageToken", "pageSize"]]],
    ["POST /gemini/v1beta/openai/chat/completions", ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"]],
    ["GET /claude/v1/models", ["claude", "https://api.anthropic.com/v1/models", ["after_id", "before_id", "limit"]]],
    ["POST /claude/v1/messages", ["claude", "https://api.anthropic.com/v1/messages"]],
    ["POST /deepseek/v1/chat/completions", ["deepseek", "https://api.deepseek.com/chat/completions"]]
]);

function sendJson(res, status, message) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: { message } }));
}

async function readPayload(req) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > 24 * 1024 * 1024) return { error: 413 };
        chunks.push(chunk);
    }
    try {
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!data || typeof data.model !== "string" || !Array.isArray(data.messages)) return { error: 400 };
        for (const limit of [data.max_tokens, data.max_completion_tokens]) {
            if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 65536)) return { error: 400 };
        }
        if (data.max_completion_tokens === undefined && data.max_tokens === undefined) data.max_tokens = 8192;
        return { body: JSON.stringify(data) };
    } catch {
        return { error: 400 };
    }
}

function createModelServer({
    directory = keyDirectory,
    providerKeys = {
        gemini: process.env.GEMINI_API_KEY,
        claude: process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY,
        deepseek: process.env.DEEPSEEK_API_KEY
    },
    upstreamFetch = fetch,
    adminOptions,
    claude = claudeUpstream(),
    catalogPath = process.env.MODEL_CATALOG_PATH || path.join(__dirname, "verified-models.json")
} = {}) {
    const security = createSecurity(directory);
    async function checkProvider(provider) {
        const key = providerKeys[provider];
        if (!key) return "missing";
        const targets = {
            gemini: ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { "x-goog-api-key": key }],
            claude: [claude.models + "?limit=1", claude.headers(key)],
            deepseek: ["https://api.deepseek.com/models", { Authorization: `Bearer ${key}` }]
        };
        const [url, headers] = targets[provider];
        try {
            const response = await upstreamFetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
            await response.body?.cancel();
            return response.ok ? "ok" : response.status;
        } catch {
            return "unreachable";
        }
    }
    const admin = createAdmin({ directory, ...adminOptions, security, checkProvider });
    const usage = new Map();
    let inFlight = 0;
    return http.createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
        const controller = new AbortController();
        res.on("close", () => controller.abort());
        let counted = false;
        try {
            const url = new URL(req.url, "http://localhost");
            if (await admin(req, res, url.pathname)) return;
            if (req.method === "GET" && url.pathname === "/healthz") {
                res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
                return res.end('{"ok":true}');
            }
            const catalogRequest = req.method === "GET" && url.pathname === "/models/verified";
            const route = routes.get(`${req.method} ${url.pathname}`);
            if (!route && !catalogRequest) return sendJson(res, 404, "Endpoint không khả dụng.");

            if (!await security.limit('api-peer', peer(req), 120)) {
                audit('api_rate_limited');
                return sendJson(res, 429, 'Đã đạt giới hạn truy cập. Vui lòng thử lại sau.');
            }

            const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "")?.[1];
            const credential = await verifyKey(directory, bearer || req.headers["x-api-key"] || req.headers["x-goog-api-key"]);
            if (!credential) {
                audit('invalid_key');
                return sendJson(res, 401, "Key phụ không hợp lệ, đã hết hạn hoặc đã bị thu hồi.");
            }
            const { id, provider: keyProvider } = credential;
            if (catalogRequest) {
                const source = await fs.readFile(catalogPath, "utf8").catch((error) => {
                    if (error.code !== "ENOENT") throw error;
                    return fs.readFile(path.join(__dirname, "verified-models.json"), "utf8");
                });
                const catalog = JSON.parse(source);
                const providers = Object.fromEntries(Object.keys(catalog.providers).map((provider) => [
                    provider, providerKeys[provider] && (!keyProvider || keyProvider === provider)
                        ? catalog.providers[provider] : { result: "missing-key", models: [] }
                ]));
                res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
                return res.end(JSON.stringify({ checkedAt: catalog.checkedAt, keyProvider, providers }));
            }
            const [provider, target, query = []] = route;
            if (keyProvider && keyProvider !== provider) return sendJson(res, 403, "Key này không có quyền dùng nhà cung cấp đã chọn.");
            const providerKey = providerKeys[provider];
            if (!providerKey) return sendJson(res, 503, `Server chưa cấu hình ${provider}.`);
            const now = Date.now();
            for (const [key, value] of usage) if (value.until <= now && !value.active) usage.delete(key);
            const rate = usage.get(id) || { until: now + 60000, count: 0, active: 0 };
            if (rate.until <= now) {
                rate.until = now + 60000;
                rate.count = 0;
            }
            if (rate.active >= 2 || inFlight >= 12 || !await security.limit('api-key', id, 20)) {
                audit('key_rate_limited', { id });
                return sendJson(res, 429, "Đã đạt giới hạn số yêu cầu. Vui lòng thử lại sau.");
            }
            rate.count += 1;
            rate.active += 1;
            usage.set(id, rate);
            inFlight += 1;
            counted = true;
            res.once("close", () => { rate.active -= 1; });

            const upstream = new URL(provider === "claude" ? (req.method === "GET" ? claude.models : claude.messages) : target);
            for (const name of query) {
                if (url.searchParams.has(name)) upstream.searchParams.set(name, url.searchParams.get(name));
            }
            const headers = new Headers({ "Content-Type": "application/json" });
            if (provider === "claude") {
                for (const [header, value] of Object.entries(claude.headers(providerKey, req.headers["anthropic-version"]))) {
                    headers.set(header, value);
                }
            } else if (provider === "gemini" && req.method === "GET") {
                headers.set("x-goog-api-key", providerKey);
            } else {
                headers.set("Authorization", `Bearer ${providerKey}`);
            }
            let body;
            if (req.method === "POST") {
                const payload = await readPayload(req);
                if (payload.error) {
                    req.resume();
                    return sendJson(res, payload.error, "Nội dung hoặc giới hạn token không hợp lệ.");
                }
                body = payload.body;
            }
            const response = await upstreamFetch(upstream, {
                method: req.method, headers, body, redirect: "error",
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000)])
            });
            if (!response.ok) {
                await response.body?.cancel();
                return sendJson(res, response.status === 401 || response.status === 403 ? 502 : response.status,
                    `${provider} trả về lỗi HTTP ${response.status}.`);
            }
            res.writeHead(response.status, {
                "Content-Type": response.headers.get("content-type") || "application/json",
                "Cache-Control": "no-store",
                "X-Accel-Buffering": "no"
            });
            if (response.body) await pipeline(Readable.fromWeb(response.body), res);
            else res.end();
        } catch (error) {
            if (!res.headersSent && !res.destroyed) {
                sendJson(res, error.name === "TimeoutError" ? 504 : 502, "Gateway không hoàn tất yêu cầu.");
            } else if (!res.destroyed) res.destroy();
        } finally {
            if (counted) inFlight -= 1;
        }
    });
}

if (require.main === module) {
    (async () => {
        const host = process.env.HOST || "127.0.0.1";
        const port = Number(process.env.PORT || 8787);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT không hợp lệ.");
        await fs.mkdir(keyDirectory, { recursive: true, mode: 0o700 });
        await fs.access(keyDirectory, constants.W_OK);
        createModelServer().listen(port, host, () => console.log(`Model gateway đang nghe ở ${host}:${port}`));
    })().catch((error) => {
        console.error(`Không thể khởi động gateway: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { createModelServer };
