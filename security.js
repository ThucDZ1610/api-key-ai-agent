const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// This store serializes updates in one Node process. It is not a distributed lock.
function createSecurity(directory) {
    let queue = Promise.resolve();
    const file = path.join(directory, '.security-limits');
    async function limit(scope, identifier, maximum, now = Date.now()) {
        const name = scope + ':' + createHash('sha256').update(identifier).digest('hex');
        const operation = queue.then(async () => {
            await fs.mkdir(directory, { recursive: true, mode: 0o700 });
            let state;
            try { state = JSON.parse(await fs.readFile(file, 'utf8')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; state = {}; }
            if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid rate state');
            for (const [key, entry] of Object.entries(state)) {
                if (!entry || !Number.isSafeInteger(entry.until) || !Number.isSafeInteger(entry.count)) throw new Error('Invalid rate state');
                if (entry.until <= now) delete state[key];
            }
            const entry = state[name] || { count: 0, until: now + 60000 };
            if (entry.count >= maximum) return false;
            entry.count++;
            state[name] = entry;
            const temp = file + '.' + randomBytes(8).toString('hex') + '.pending';
            await fs.writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            await fs.rename(temp, file);
            return true;
        });
        queue = operation.catch(() => {});
        return operation;
    }
    return { limit };
}

function audit(event, details = {}) {
    console.warn(JSON.stringify({ type: 'security', event, time: new Date().toISOString(), ...details }));
}

// Forwarded headers are deliberately ignored: clients can forge them unless a
// trusted proxy is configured at the network edge.
function peer(req) { return req.socket.remoteAddress || 'unknown'; }
module.exports = { createSecurity, audit, peer };
