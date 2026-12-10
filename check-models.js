const fs = require("node:fs/promises");
const path = require("node:path");
const { claudeUpstream } = require("./claude-upstream");
const claude = claudeUpstream();

const prompt = 'Return only this JSON object: {"summary":"ok","changes":[],"commands":[]}.';
const providers = {
    gemini: {
        key: process.env.GEMINI_API_KEY,
        list: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
        endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    },
    claude: {
        key: process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY,
        list: claude.models + "?limit=100",
        endpoint: claude.messages
    },
    deepseek: {
        key: process.env.DEEPSEEK_API_KEY,
        list: "https://api.deepseek.com/models",
        endpoint: "https://api.deepseek.com/chat/completions"
    }
};

function headersFor(name, key, listing) {
    if (name === "claude") return claude.headers(key);
    if (name === "gemini" && listing) return { "x-goog-api-key": key };
    return { Authorization: `Bearer ${key}` };
}

async function candidates(name, provider) {
    const url = new URL(provider.list);
    const models = [];
    do {
        const result = await fetch(url, { headers: headersFor(name, provider.key, true), redirect: "error", signal: AbortSignal.timeout(15000) });
        if (!result.ok) {
            await result.body?.cancel();
            return { status: result.status, models: [] };
        }
        const page = await result.json();
        if (name === "gemini") {
            for (const model of page.models || []) {
                const id = model.name?.replace(/^models\//, "");
                if (id?.startsWith("gemini-") && model.supportedGenerationMethods?.includes("generateContent")
                    && !/(?:tts|audio|transcribe|live|image|robotics|embedding|computer-use|nano-banana|customtools)/i.test(id)) {
                    models.push({ id, name: model.displayName || id });
                }
            }
            if (!page.nextPageToken) break;
            url.searchParams.set("pageToken", page.nextPageToken);
        } else {
            for (const model of page.data || []) {
                if (typeof model.id === "string" && model.lifecycle !== "retired") {
                    models.push({ id: model.id, name: model.display_name || model.name || model.id });
                }
            }
            if (!page.has_more || !page.last_id) break;
            url.searchParams.set("after_id", page.last_id);
        }
    } while (true);
    return { status: 200, models };
}

async function probe(name, provider, model) {
    try {
        const response = await fetch(provider.endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headersFor(name, provider.key, false) },
            body: JSON.stringify({
                model: model.id,
                messages: [{ role: "user", content: prompt }],
                max_tokens: 768
            }),
            signal: AbortSignal.timeout(25000), redirect: "error"
        });
        if (!response.ok) {
            await response.body?.cancel();
            return String(response.status);
        }
        const payload = await response.json();
        const content = name === "claude"
            ? payload.content?.filter((block) => block.type === "text").map((block) => block.text).join("")
            : payload.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) return "no-text";
        try {
            const proposal = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
            return typeof proposal.summary === "string" && Array.isArray(proposal.changes)
                && Array.isArray(proposal.commands) ? "ok" : "invalid-response";
        } catch {
            return "invalid-response";
        }
    } catch (error) {
        return error.name === "TimeoutError" ? "timeout" : "network-error";
    }
}

async function checkProvider(name, provider) {
    if (!provider.key) return { result: "missing-key", models: [] };
    const { status, models } = await candidates(name, provider);
    if (status !== 200) return { result: String(status), models: [] };
    const verified = [];
    for (let index = 0; index < models.length; index += 3) {
        const group = models.slice(index, index + 3);
        const results = await Promise.all(group.map((model) => probe(name, provider, model)));
        group.forEach((model, offset) => {
            console.log(`${name} ${model.id} ${results[offset]}`);
            if (results[offset] === "ok") verified.push(model);
        });
    }
    return { result: "checked", models: verified };
}

async function main() {
    const providerName = process.argv[2];
    if (providerName && !Object.hasOwn(providers, providerName)) throw new Error("Nhà cung cấp không hợp lệ.");
    const bundled = path.join(__dirname, "verified-models.json");
    const target = process.env.MODEL_CATALOG_PATH || bundled;
    const previous = providerName ? await fs.readFile(target, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return fs.readFile(bundled, "utf8");
    }) : null;
    const catalog = { checkedAt: new Date().toISOString(), providers: previous ? JSON.parse(previous).providers : {} };
    for (const [name, provider] of Object.entries(providers).filter(([name]) => !providerName || name === providerName)) {
        catalog.providers[name] = await checkProvider(name, provider);
        console.log(`${name}: ${catalog.providers[name].models.length} verified (${catalog.providers[name].result})`);
    }
    await fs.writeFile(target + ".pending", JSON.stringify(catalog, null, 2) + "\n");
    await fs.rename(target + ".pending", target);
}

main().catch(() => {
    console.error("Không thể cập nhật danh sách model đã kiểm thử.");
    process.exitCode = 1;
});
