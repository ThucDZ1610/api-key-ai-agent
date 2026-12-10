const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const durations = { "12h": 12, "24h": 24, "1d": 24, "1w": 168 };
const keyDirectory = path.resolve(process.env.KEY_DIRECTORY || path.join(__dirname, ".keys"));
const keyPattern = /^tg_[A-Za-z0-9_-]{43}$/;
const digest = (key) => createHash("sha256").update(key).digest("hex");

async function issueKey(directory, duration, now = Date.now()) {
    if (!Object.hasOwn(durations, duration)) throw new Error("Chọn hạn 12h, 24h, 1d hoặc 1w.");
    const key = "tg_" + randomBytes(32).toString("base64url");
    const id = digest(key);
    const expiresAt = now + durations[duration] * 3600000;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const pending = path.join(directory, id + ".pending");
    await fs.writeFile(pending, JSON.stringify({ expiresAt }), { flag: "wx", mode: 0o600 });
    try {
        await fs.rename(pending, path.join(directory, id));
    } catch (error) {
        await fs.unlink(pending);
        throw error;
    }
    return { key, id, expiresAt };
}

async function verifyKey(directory, key, now = Date.now()) {
    if (!keyPattern.test(key || "")) return null;
    const id = digest(key);
    try {
        const record = JSON.parse(await fs.readFile(path.join(directory, id), "utf8"));
        return Number.isSafeInteger(record.expiresAt) && now < record.expiresAt ? id : null;
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
}

async function revokeKey(directory, id) {
    if (!/^[a-f0-9]{64}$/.test(id || "")) throw new Error("ID key không hợp lệ.");
    await fs.unlink(path.join(directory, id));
}

async function listKeys(directory) {
    const names = await fs.readdir(directory).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    const records = await Promise.all(names.filter((id) => /^[a-f0-9]{64}$/.test(id)).map(async (id) => {
        try {
            const record = JSON.parse(await fs.readFile(path.join(directory, id), "utf8"));
            return Number.isSafeInteger(record.expiresAt) ? { id, expiresAt: record.expiresAt } : null;
        } catch (error) {
            if (error.code === "ENOENT") return null;
            throw error;
        }
    }));
    return records.filter(Boolean).sort((left, right) => right.expiresAt - left.expiresAt);
}

if (require.main === module) {
    (async () => {
        const [action, value] = process.argv.slice(2);
        if (action === "issue") {
            const { key, id, expiresAt } = await issueKey(keyDirectory, value);
            console.log(`Key: ${key}\nID thu hồi: ${id}\nHết hạn: ${new Date(expiresAt).toISOString()}`);
        } else if (action === "revoke") {
            await revokeKey(keyDirectory, value);
            console.log("Đã thu hồi key.");
        } else {
            throw new Error("Dùng npm run key -- issue 12h hoặc npm run key -- revoke <id>.");
        }
    })().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { keyDirectory, issueKey, verifyKey, revokeKey, listKeys, keyPattern };
