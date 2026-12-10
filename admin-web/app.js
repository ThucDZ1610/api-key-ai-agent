"use strict";

const byId = (id) => document.getElementById(id);
const login = byId("login");
const dashboard = byId("dashboard");
const guard = byId("guard");
const workspace = byId("workspace");
const keyInput = byId("new-key");
const formatDate = new Intl.DateTimeFormat("vi-VN", { dateStyle: "medium", timeStyle: "short" });
let locked = false;

function clearNewKey() {
    keyInput.value = "";
    byId("issued").hidden = true;
}

function refreshGuard() {
    const desktop = matchMedia("(pointer: fine)").matches;
    const docked = desktop && (outerWidth - innerWidth > 235 || outerHeight - innerHeight > 250);
    if (docked && !locked) {
        clearNewKey();
        byId("password").value = "";
    }
    locked = docked;
    guard.hidden = !locked;
    workspace.inert = locked;
    byId("logout").inert = locked;
}

document.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    const shortcut = key === "f12"
        || (event.ctrlKey && event.shiftKey && ["i", "j", "c"].includes(key))
        || (event.metaKey && event.altKey && ["i", "j", "c"].includes(key));
    if (shortcut) {
        event.preventDefault();
        refreshGuard();
    }
}, { capture: true });
window.addEventListener("resize", refreshGuard);
window.addEventListener("focus", refreshGuard);
window.setInterval(() => { if (!document.hidden) refreshGuard(); }, 750);
refreshGuard();

async function api(endpoint, data) {
    const options = data === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data)
    };
    const response = await fetch(`/admin/api/${endpoint}`, options);
    const result = await response.json();
    if (!response.ok) {
        throw Object.assign(new Error(result.error?.message || "Yêu cầu thất bại."), { status: response.status });
    }
    return result;
}

function showLogin(message = "") {
    clearNewKey();
    byId("key-list").replaceChildren();
    byId("logout").hidden = true;
    dashboard.hidden = true;
    login.hidden = false;
    byId("login-status").textContent = message;
}

async function renderKeys() {
    const { keys, now } = await api("keys");
    const items = keys.map(({ id, expiresAt }) => {
        const row = document.createElement("li");
        row.className = "key-row";
        const info = document.createElement("div");
        const label = document.createElement("strong");
        label.className = "key-id";
        label.textContent = id.slice(0, 10);
        const expiry = document.createElement("small");
        expiry.textContent = `${expiresAt > now ? "Hết hạn" : "Đã hết hạn"} · ${formatDate.format(expiresAt)}`;
        info.append(label, expiry);
        const revoke = document.createElement("button");
        revoke.type = "button";
        revoke.className = "secondary danger";
        revoke.textContent = "Thu hồi";
        revoke.addEventListener("click", () => {
            if (!locked && confirm("Thu hồi key này?")) {
                withButton(revoke, async () => {
                    await api("revoke", { id });
                    clearNewKey();
                    await renderKeys();
                });
            }
        });
        row.append(info, revoke);
        return row;
    });
    byId("key-list").replaceChildren(...items);
    byId("empty").hidden = Boolean(items.length);
    login.hidden = true;
    dashboard.hidden = false;
    byId("logout").hidden = false;
}

async function withButton(button, action, status = byId("dashboard-status")) {
    if (locked || button.disabled) return;
    button.disabled = true;
    status.textContent = "";
    try {
        await action();
    } catch (error) {
        if (error.status === 401 && status.id !== "login-status") showLogin("Phiên đăng nhập đã hết hạn.");
        else status.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

byId("login-form").addEventListener("submit", (event) => {
    event.preventDefault();
    withButton(event.submitter, async () => {
        const field = byId("password");
        const password = field.value;
        field.value = "";
        await api("login", { password });
        await renderKeys();
    }, byId("login-status"));
});

byId("issue-form").addEventListener("submit", (event) => {
    event.preventDefault();
    withButton(event.submitter, async () => {
        const { key } = await api("keys", { duration: byId("duration").value });
        if (!locked) {
            keyInput.value = key;
            byId("issued").hidden = false;
        }
        await renderKeys();
    });
});

byId("copy").addEventListener("click", (event) => {
    withButton(event.currentTarget, async () => {
        try {
            await navigator.clipboard.writeText(keyInput.value);
            byId("dashboard-status").textContent = "Đã sao chép key.";
        } catch {
            keyInput.select();
            byId("dashboard-status").textContent = "Dùng Ctrl+C để sao chép key đã chọn.";
        }
    });
});
byId("refresh").addEventListener("click", (event) => withButton(event.currentTarget, renderKeys));
byId("logout").addEventListener("click", (event) => withButton(event.currentTarget, async () => {
    await api("logout", {});
    showLogin();
}));

renderKeys().catch((error) => showLogin(error.status === 401 ? "" : error.message));
