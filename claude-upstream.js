function claudeUpstream(configuredBase = process.env.CLAUDE_BASE_URL, configuredAuth = process.env.CLAUDE_AUTH_MODE) {
    const url = new URL(configuredBase || "https://api.anthropic.com");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("CLAUDE_BASE_URL phải là URL HTTPS của nhà cung cấp.");
    }
    const mode = configuredAuth || "api-key";
    if (mode !== "api-key" && mode !== "bearer") throw new Error("CLAUDE_AUTH_MODE không hợp lệ.");
    const base = url.href.replace(/\/+$/, "").replace(/\/v1$/, "");
    return {
        models: base + "/v1/models",
        messages: base + "/v1/messages",
        headers(key, version = "2023-06-01") {
            return {
                "anthropic-version": version,
                ...(mode === "bearer" ? { Authorization: `Bearer ${key}` } : { "x-api-key": key })
            };
        }
    };
}

module.exports = { claudeUpstream };
