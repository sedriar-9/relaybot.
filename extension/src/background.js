// relaybot. — background service worker.
// Your server holds every student's mail and your read / handled ticks. This
// worker keeps a local copy in sync so the inbox opens instantly.
import { getAll, get, set } from "./storage.js";

const ALARM = "relaybot-sync";
const DAY = 86400_000;

// ---------- lifecycle -------------------------------------------------------
chrome.runtime.onInstalled.addListener(async () => {
  for (const old of ["relaybot-scan", "relaybot-feed", "relaybot-hub"]) await chrome.alarms.clear(old);
  await setup();
  sync();
});
chrome.runtime.onStartup.addListener(async () => { await setup(); sync(); });

async function setup() {
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch (_) {}
  await scheduleAlarm();
}

async function scheduleAlarm() {
  const { settings } = await getAll();
  const mins = Math.max(1, Math.min(60, Number(settings.pullMinutes) || 3));
  const cur = await chrome.alarms.get(ALARM);
  if (!cur || cur.periodInMinutes !== mins) {
    await chrome.alarms.clear(ALARM);
    await chrome.alarms.create(ALARM, { periodInMinutes: mins, delayInMinutes: 0.1 });
  }
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM) sync(); });

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case "signIn": sendResponse(await signIn(msg.url, msg.email, msg.password)); break;
        case "signOut": sendResponse(await signOut()); break;
        case "syncNow": sync(); sendResponse({ ok: true }); break;
        case "patch": sendResponse(await patchItem(msg.id, msg.patch)); break;
        case "getBody": sendResponse(await getBody(msg.id)); break;
        case "rescheduleAlarm": await scheduleAlarm(); sendResponse({ ok: true }); break;
        default: sendResponse({ ok: false });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});

// ---------- storage lock ----------------------------------------------------
// Every read-modify-write of storage runs one at a time, so a sync and a tick
// in the panel can never overwrite each other.
let chain = Promise.resolve();
function exclusive(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}
const setMeta = patch => exclusive(async () => set({ meta: { ...(await get("meta")), ...patch } }));

// ---------- talking to the server ------------------------------------------
export function normaliseUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(s) ? "http://" : "https://") + s;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}`;
  } catch (_) {
    return "";
  }
}

async function call(path, { method = "GET", body, serverUrl, token } = {}) {
  // Normal calls use the saved server + token; sign-in passes its own.
  if (serverUrl === undefined) ({ serverUrl, token } = await get("settings"));
  if (!serverUrl) return { ok: false, status: 0, error: "Not connected to a server yet." };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(serverUrl + path, {
      method,
      credentials: "omit",
      signal: ctrl.signal,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data;
    try { data = await r.json(); }
    catch (_) { data = { ok: false, error: r.status === 404 ? "That address isn’t a relaybot. server." : `The server replied with HTTP ${r.status}.` }; }
    return { ...data, status: r.status };
  } catch (e) {
    return { ok: false, status: 0, error: e.name === "AbortError" ? "The server took too long to answer." : "Couldn’t reach the server. Check the address and your internet connection." };
  } finally {
    clearTimeout(t);
  }
}

async function signIn(rawUrl, email, password) {
  const serverUrl = normaliseUrl(rawUrl);
  if (!serverUrl) return { ok: false, error: "Enter your server address, for example https://relaybot.vercel.app" };
  email = String(email || "").trim();
  const res = await call("/api/login", { method: "POST", body: { email, password }, serverUrl, token: "" });
  if (!res.ok || !res.token) {
    return { ok: false, error: res.status === 401 ? (email ? "That email and password don’t match." : "That password isn’t right.") : res.error || "Couldn’t sign in." };
  }
  await exclusive(async () => {
    const settings = await get("settings");
    // Start from a clean copy; the server has everything.
    await set({ settings: { ...settings, serverUrl, token: res.token, user: res.user || null, view: "all" }, items: {}, accounts: [], meta: { ...(await get("meta")), cursor: 0, error: "", lastSync: 0, me: null } });
  });
  await updateBadge({});
  await sync();
  return { ok: true, serverUrl, user: res.user };
}

async function signOut() {
  const settings = await get("settings");
  await exclusive(async () => set({ settings: { ...settings, token: "", user: null }, items: {}, accounts: [], meta: { ...(await get("meta")), cursor: 0, error: "", lastSync: 0, me: null } }));
  await updateBadge({});
  return { ok: true };
}

// ---------- sync ------------------------------------------------------------
let syncing = null;
function sync() {
  if (!syncing) syncing = doSync().finally(() => { syncing = null; });
  return syncing;
}

async function doSync() {
  const { settings, meta } = await getAll();
  if (!settings.serverUrl || !settings.token) return;
  await setMeta({ syncing: true });
  const firstSync = !meta.cursor;
  let cursor = meta.cursor || 0;
  let error = "";
  const fresh = [];

  for (let page = 0; page < 40; page++) {
    const res = await call(`/api/sync?cursor=${cursor}&limit=400`);
    if (!res.ok) {
      error = res.status === 401 ? "signedOut" : res.error || "Sync failed.";
      break;
    }
    await exclusive(async () => {
      const items = await get("items");
      for (const it of res.items) {
        const prev = items[it.id];
        if (!prev && !it.read && it.priority === "high") fresh.push(it);
        items[it.id] = { ...it, body: prev?.body || "" };
      }
      cursor = res.cursor;
      const keepDays = res.settings?.keepDays || 10;
      prune(items, res.accounts, keepDays);
      await set({ items, accounts: res.accounts, meta: { ...(await get("meta")), cursor, keepDays, me: res.me || null } });
      await updateBadge(items);
    });
    if (!res.more) break;
  }

  await setMeta({ syncing: false, error, ...(error ? {} : { lastSync: Date.now() }) });
  // Skip bulk arrivals (a student turned back on), notify about genuinely new mail.
  if (!firstSync && !error && settings.notify && fresh.length && fresh.length <= 25) {
    const accounts = await get("accounts");
    const mine = forMe(fresh, accounts, (await get("meta")).me, settings.notifyScope);
    if (mine.length) notify(mine, accounts);
  }
}

// Drop mail that is older than the keep window, or belongs to a student who was
// turned off or removed on the server. (Turning them back on resends it.)
function prune(items, accounts, keepDays) {
  const on = new Set(accounts.filter(a => a.enabled).map(a => a.email));
  const cutoff = Date.now() - keepDays * DAY;
  for (const [id, m] of Object.entries(items)) {
    if (m.ts < cutoff || !on.has(m.account)) delete items[id];
  }
}

// ---------- ticks and bodies -----------------------------------------------
async function patchItem(id, patch) {
  const clean = {};
  for (const k of ["read", "handled"]) if (typeof patch?.[k] === "boolean") clean[k] = patch[k];
  let before;
  await exclusive(async () => {
    const items = await get("items");
    if (!items[id]) return;
    before = { read: items[id].read, handled: items[id].handled };
    items[id] = { ...items[id], ...clean };
    await set({ items });
    await updateBadge(items);
  });
  if (!before) return { ok: false };
  const res = await call("/api/mail", { method: "POST", body: { id, ...clean } });
  if (!res.ok) {
    // Couldn't save on the server: undo locally so nothing looks saved that isn't.
    await exclusive(async () => {
      const items = await get("items");
      if (items[id]) { items[id] = { ...items[id], ...before }; await set({ items }); await updateBadge(items); }
    });
    await setMeta({ error: res.status === 401 ? "signedOut" : "Couldn’t save that change to the server." });
  }
  return { ok: res.ok, error: res.error };
}

async function getBody(id) {
  const items = await get("items");
  if (items[id]?.body) return { ok: true, body: items[id].body };
  const res = await call(`/api/mail?id=${encodeURIComponent(id)}`);
  if (!res.ok) return { ok: false, error: res.error };
  await exclusive(async () => {
    const cur = await get("items");
    if (cur[id]) { cur[id] = { ...cur[id], body: res.body || "" }; await set({ items: cur }); }
  });
  return { ok: true, body: res.body || "" };
}

// ---------- badge + notifications ------------------------------------------
async function updateBadge(items) {
  const n = Object.values(items).filter(m => m.flagged && !m.read && !m.handled).length;
  try {
    await chrome.action.setBadgeText({ text: n ? String(n > 999 ? "999+" : n) : "" });
    await chrome.action.setBadgeBackgroundColor({ color: "#3d55c4" });
  } catch (_) {}
}

// Heads and admins can choose to be notified only about their team or their own students.
function forMe(items, accounts, me, scope) {
  if (!me || !scope || scope === "all") return items;
  const byEmail = Object.fromEntries(accounts.map(a => [a.email, a]));
  return items.filter(m => {
    const a = byEmail[m.account] || {};
    return scope === "mine" ? a.owner_id === me.id : a.team_id != null && a.team_id === me.team_id;
  });
}

function notify(fresh, accounts) {
  const byEmail = Object.fromEntries(accounts.map(a => [a.email, a]));
  const who = m => byEmail[m.account]?.name || byEmail[m.account]?.auto_name || m.account.split("@")[0];
  const top = fresh[0];
  try {
    chrome.notifications.create(`relaybot-${Date.now()}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("assets/icon128.png"),
      title: fresh.length === 1 ? `${who(top)}: ${top.reasons?.[0] || "Important mail"}` : `${fresh.length} important mails`,
      message: fresh.length === 1 ? top.subject : `${who(top)}: ${top.subject}`,
      priority: 1,
    });
  } catch (_) {}
}

chrome.notifications.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/panel.html?full=1") });
});
