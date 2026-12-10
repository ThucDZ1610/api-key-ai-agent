const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { issueKey, listKeys, revokeKey } = require("./keys");

const assets = new Map([
    ["/admin", ["index.html", "text/html; charset=utf-8"]],
    ["/admin/style.css", ["style.css", "text/css; charset=utf-8"]],
    ["/admin/app.js", ["app.js", "text/javascript; charset=utf-8"]]
]);
const sessionLifetime = 30 * 60 * 1000;
const hash = (value) => createHash("sha256").update(value).digest();
const securityHeaders = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY"
};

function send(res, status, data, headers = {}) {
    res.writeHead(status, { ...securityHeaders, "Content-Type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(data));
}

async function readJson(req) {
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 4096) {
            req.resume();
            return null;
        }
        chunks.push(chunk);
    }
    try {
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return data && typeof data === "object" && !Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

function createAdmin({ directory, password = process.env.ADMIN_PASSWORD, publicUrl = process.env.ADMIN_ORIGIN || process.env.RENDER_EXTERNAL_URL } = {}) {
    const origin = publicUrl ? new URL(publicUrl).origin : "";
    if (origin && !origin.startsWith("https://")) throw new Error("ADMIN_ORIGIN phải dùng HTTPS.");
    const passwordHash = typeof password === "string" && password.length >= 20 ? hash(password) : null;
    const sessions = new Map();
    let loginFailures = 0;
    let attemptWindowEnds = 0;

    return async function admin(req, res, route) {
        if (req.method === "GET" && (route === "/" || route === "/admin/")) {
            res.writeHead(302, { ...securityHeaders, Location: "/admin" });
            res.end();
            return true;
        }
        if (req.method === "GET" && assets.has(route)) {
            const [file, type] = assets.get(route);
            const data = await readFile(path.join(__dirname, "admin-web", file));
            res.writeHead(200, { ...securityHeaders, "Content-Type": type });
            res.end(data);
            return true;
        }
        if (!route.startsWith("/admin/api/")) return false;
        const error = (status, message) => send(res, status, { error: { message } });
        if (!passwordHash) {
            error(503, "Chưa cấu hình mật khẩu quản trị.");
            return true;
        }
        const host = req.headers.host || "";
        const localOrigin = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host) ? `http://${host}` : "";
        const allowedOrigin = origin || localOrigin;
        if (!allowedOrigin || (req.method === "POST" && req.headers.origin !== allowedOrigin)
            || req.headers["sec-fetch-site"] === "cross-site") {
            error(403, "Yêu cầu phải đến từ trang quản trị.");
            return true;
        }
        const now = Date.now();
        for (const [id, expiresAt] of sessions) if (expiresAt <= now) sessions.delete(id);
        const sessionName = origin ? "__Host-gateway_admin" : "gateway_admin";
        const cookie = (value, age) => `${sessionName}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${origin ? "; Secure" : ""}`;
        const token = (req.headers.cookie || "").split(/;\s*/).find((value) => value.startsWith(sessionName + "="))?.slice(sessionName.length + 1);
        const session = /^[a-f0-9]{64}$/.test(token || "") ? hash(token).toString("hex") : "";

        if (req.method === "POST" && route === "/admin/api/login") {
            if (now >= attemptWindowEnds) {
                loginFailures = 0;
                attemptWindowEnds = now + 60000;
            }
            if (loginFailures >= 8) {
                error(429, "Thử đăng nhập lại sau một phút.");
                return true;
            }
            loginFailures += 1;
            const data = await readJson(req);
            if (typeof data?.password !== "string" || !timingSafeEqual(passwordHash, hash(data.password))) {
                error(401, "Mật khẩu không đúng.");
                return true;
            }
            loginFailures = 0;
            sessions.delete(session);
            if (sessions.size >= 50) sessions.delete(sessions.keys().next().value);
            const nextToken = randomBytes(32).toString("hex");
            sessions.set(hash(nextToken).toString("hex"), now + sessionLifetime);
            send(res, 200, { ok: true }, { "Set-Cookie": cookie(nextToken, sessionLifetime / 1000) });
            return true;
        }
        if (!sessions.has(session)) {
            error(401, "Vui lòng đăng nhập quản trị.");
            return true;
        }
        if (req.method === "GET" && route === "/admin/api/keys") {
            send(res, 200, { keys: await listKeys(directory), now });
        } else if (req.method === "POST" && route === "/admin/api/logout") {
            sessions.delete(session);
            send(res, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
        } else if (req.method === "POST" && route === "/admin/api/keys") {
            const data = await readJson(req);
            if (!["12h", "24h", "1d", "1w"].includes(data?.duration)) error(400, "Chọn thời hạn hợp lệ.");
            else send(res, 201, await issueKey(directory, data.duration, now));
        } else if (req.method === "POST" && route === "/admin/api/revoke") {
            const data = await readJson(req);
            if (typeof data?.id !== "string" || !/^[a-f0-9]{64}$/.test(data.id)) {
                error(400, "ID key không hợp lệ.");
            } else {
                try {
                    await revokeKey(directory, data.id);
                    send(res, 200, { ok: true });
                } catch (exception) {
                    if (exception.code !== "ENOENT") throw exception;
                    error(404, "Key đã bị thu hồi hoặc đã được xóa.");
                }
            }
        } else error(404, "Endpoint không khả dụng.");
        return true;
    };
}

module.exports = { createAdmin };
