// relaybot. — inbox controller
import { COUNTRIES, COUNTRY_LABEL, COUNTRY_SHORT } from "./countries.js";

const $ = s => document.querySelector(s);
const h = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const HELPER = "com.arges.relaybot";
const DAY = 86400_000;
const KEYS = ["items", "accounts", "settings", "meta"];

const state = {
  items: {}, accounts: [], settings: {}, meta: {}, byEmail: {},
  scope: "important", country: "all", search: "", hideHandled: false, openId: null, view: "all",
};

if (new URLSearchParams(location.search).get("full") === "1") document.body.classList.add("full");

init();

async function init() {
  const got = await chrome.storage.local.get(KEYS);
  for (const k of KEYS) state[k] = got[k] || (k === "accounts" ? [] : {});
  indexAccounts();
  state.view = state.settings.view || "all";
  wire();
  render();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let dirty = false;
    for (const k of KEYS) if (changes[k]) { state[k] = changes[k].newValue || (k === "accounts" ? [] : {}); dirty = true; }
    if (changes.accounts) indexAccounts();
    if (dirty) render();
  });
  setInterval(renderFooter, 60_000);
}

function indexAccounts() {
  state.byEmail = Object.fromEntries((state.accounts || []).map(a => [a.email, a]));
}

// ---------- wiring ----------------------------------------------------------
function wire() {
  $("#btnScan").addEventListener("click", syncNow);
  $("#btnFull").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("src/panel.html?full=1") }));
  $("#btnSettings").addEventListener("click", () => chrome.runtime.openOptionsPage());

  const search = $("#search");
  search.addEventListener("input", () => {
    state.search = search.value.trim().toLowerCase();
    $("#searchClear").hidden = !state.search;
    renderTabs(); renderList();
  });
  $("#searchClear").addEventListener("click", () => {
    search.value = ""; state.search = ""; $("#searchClear").hidden = true;
    search.focus(); renderTabs(); renderList();
  });
  $("#segScope").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    state.scope = b.dataset.scope;
    for (const c of $("#segScope").children) c.classList.toggle("active", c === b);
    renderTabs(); renderList();
  });
  $("#segView").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    state.view = b.dataset.view;
    chrome.storage.local.get("settings").then(({ settings = {} }) => chrome.storage.local.set({ settings: { ...settings, view: state.view } }));
    renderTabs(); renderList(); renderViewBar();
  });
  $("#hideHandled").addEventListener("click", e => {
    state.hideHandled = !state.hideHandled;
    e.currentTarget.setAttribute("aria-pressed", String(state.hideHandled));
    renderTabs(); renderList();
  });

  $("#readerBack").addEventListener("click", closeReader);
  $("#readerHandle").addEventListener("click", () => state.openId && toggleHandled(state.openId));
  $("#openGmail").addEventListener("click", openInGmail);
  $("#copyLink").addEventListener("click", copyLink);
  $("#toggleRead").addEventListener("click", () => state.openId && toggleRead(state.openId));

  document.addEventListener("keydown", e => {
    if (e.target.matches("input, textarea")) { if (e.key === "Escape") e.target.blur(); return; }
    if (e.key === "Escape" && state.openId) closeReader();
    else if (e.key === "/" && !state.openId) { e.preventDefault(); search.focus(); }
  });
}

async function syncNow() {
  $("#btnScan").classList.add("spin");
  try { await chrome.runtime.sendMessage({ type: "syncNow" }); } catch (_) {}
}

// ---------- people + filtering ----------------------------------------------
const account = m => state.byEmail[m.account] || {};
function displayName(m) {
  const a = account(m);
  return a.name || a.auto_name || (m.account || "").split("@")[0] || "Unknown";
}
function countryOf(m) {
  const c = account(m).country;
  return c && c !== "other" ? c : m.country || "other";
}

function inScope(m) {
  if (state.hideHandled && m.handled) return false;
  if (state.scope === "important") return m.flagged;
  if (state.scope === "finance") return m.finance;
  if (state.scope === "unread") return !m.read;
  return true;
}
function inSearch(m) {
  if (!state.search) return true;
  const hay = [displayName(m), COUNTRY_LABEL[countryOf(m)], m.subject, m.from_name, m.from_email,
    m.snippet, m.body, m.account, (m.reasons || []).join(" ")].join(" ").toLowerCase();
  return state.search.split(/\s+/).every(t => hay.includes(t));
}
function live(m) {
  const a = state.byEmail[m.account];
  if (!a || !a.enabled || m.ts < Date.now() - (state.meta.keepDays || 10) * DAY) return false;
  const me = me_();
  if (state.view === "mine" && me) return a.owner_id === me.id;
  if (state.view === "team" && me) return a.team_id != null && a.team_id === me.team_id;
  return true;
}
const me_ = () => state.meta?.me || state.settings?.user || null;

// Heads choose Mine / My team / Everyone; admins Mine / Everyone. Counselors only have their own.
function renderViewBar() {
  const role = me_()?.role;
  const show = role === "head" || role === "admin";
  $("#viewBar").hidden = !show;
  $("#viewTeam").hidden = role !== "head";
  if (!show || (role !== "head" && state.view === "team")) state.view = "all";
  for (const b of $("#segView").children) b.classList.toggle("active", b.dataset.view === state.view);
}
const pool = () => Object.values(state.items).filter(live).filter(inScope).filter(inSearch);
const visible = () => pool()
  .filter(m => state.country === "all" || countryOf(m) === state.country)
  .sort((a, b) => b.ts - a.ts);

// ---------- render ----------------------------------------------------------
function render() { renderViewBar(); renderTabs(); renderList(); renderFooter(); }

function renderTabs() {
  const p = pool();
  const counts = {};
  for (const m of p) { const c = countryOf(m); counts[c] = (counts[c] || 0) + 1; }
  if (state.country !== "all" && !counts[state.country]) state.country = "all";
  const tab = (key, label, n) => {
    const b = h("button", state.country === key ? "active" : "");
    b.append(label, h("span", "n", String(n)));
    b.onclick = () => { state.country = key; renderTabs(); renderList(); };
    return b;
  };
  const nav = $("#tabs");
  nav.hidden = p.length === 0;
  nav.replaceChildren(tab("all", "All", p.length),
    ...COUNTRIES.filter(c => counts[c.key]).map(c => tab(c.key, c.short, counts[c.key])));
}

function renderList() {
  const items = visible();
  if (!items.length) { $("#list").replaceChildren(emptyState()); return; }
  const frag = document.createDocumentFragment();
  let lastDay = "";
  for (const m of items) {
    const day = dayLabel(m.ts);
    if (day !== lastDay) { frag.appendChild(h("div", "day", day)); lastDay = day; }
    frag.appendChild(row(m));
  }
  $("#list").replaceChildren(frag);
}

function row(m) {
  const r = h("div", "row" + (m.read ? "" : " unread") + (m.handled ? " handled" : ""));
  r.tabIndex = 0;
  const who = h("div", "r-who");
  who.append(h("b", null, displayName(m)), h("span", "c", `(${COUNTRY_SHORT[countryOf(m)] || "Other"})`));

  const side = h("div", "r-side");
  const check = h("button", "check" + (m.handled ? " on" : ""));
  check.title = m.handled ? "Handled. Click to undo" : "Mark handled";
  check.setAttribute("aria-label", check.title);
  check.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;
  check.addEventListener("click", e => { e.stopPropagation(); toggleHandled(m.id); });
  side.append(h("span", "r-time", clock(m.ts)), check);

  r.append(who, side, h("div", "r-subject", m.subject || "(no subject)"), h("div", "r-snippet", m.snippet || m.from_name || ""));
  const label = priorityLabel(m);
  if (label || m.reasons?.length || (m.handled && m.handled_by)) {
    const why = h("div", "r-why");
    if (label) why.append(h("span", `pri ${label.cls}`, label.text));
    if (m.reasons?.length) why.append(h("span", null, m.reasons.slice(0, 3).join(" · ")));
    if (m.handled && m.handled_by) why.append(h("span", "by", `· Handled by ${firstName(m.handled_by)}`));
    r.append(why);
  }
  r.addEventListener("click", () => openReader(m.id));
  r.addEventListener("keydown", e => { if (e.key === "Enter") openReader(m.id); });
  return r;
}

function priorityLabel(m) {
  if (m.priority === "high") return { cls: "high", text: "High" };
  if (m.finance) return { cls: "finance", text: "Finance" };
  if (m.priority === "medium") return { cls: "medium", text: "Medium" };
  return null;
}

function emptyState() {
  const e = h("div", "empty");
  const { serverUrl, token } = state.settings;
  if (!serverUrl || !token || state.meta.error === "signedOut") {
    e.append(h("h3", null, state.meta.error === "signedOut" ? "Signed out" : "Connect to your server"),
      h("p", null, state.meta.error === "signedOut"
        ? "Your server asked relaybot. to sign in again. This happens after the password is changed."
        : "Sign in with your relaybot. server address and password. Your students and mail are kept there."));
    const b = h("button", "btn solid", "Open Settings");
    b.onclick = () => chrome.runtime.openOptionsPage();
    e.append(b);
  } else if (!Object.values(state.items).some(live)) {
    e.append(h("h3", null, "Nothing here yet"),
      h("p", null, `Mail from your connected students appears here. relaybot. shows the last ${state.meta.keepDays || 10} days.`));
    const b = h("button", "btn solid", "Check now");
    b.onclick = syncNow;
    e.append(b);
  } else if (state.search) {
    e.append(h("h3", null, "No matches"), h("p", null, `Nothing for “${state.search}”. Try a student’s name, a country or a word from the subject.`));
  } else {
    e.append(h("h3", null, "You’re all caught up"), h("p", null, "No mail under this filter. Switch to All to see everything."));
  }
  return e;
}

function renderFooter() {
  const meta = state.meta || {};
  const n = (state.accounts || []).filter(a => a.enabled).length;
  $("#btnScan").classList.toggle("spin", !!meta.syncing);
  const f = $("#ftMeta");
  f.classList.toggle("warn", !!meta.error);
  if (!state.settings.serverUrl || !state.settings.token) { f.textContent = "Not connected"; return; }
  if (meta.error === "signedOut") { f.textContent = "Signed out · see Settings"; return; }
  if (meta.error) { f.textContent = "Can’t reach the server"; f.title = meta.error; return; }
  f.title = "";
  const me = me_();
  const who = me && !me.owner && me.name ? `${me.name.split(" ")[0]} · ` : "";
  f.textContent = `${who}${n} student${n === 1 ? "" : "s"} · ${meta.syncing ? "checking…" : meta.lastSync ? `updated ${relTime(meta.lastSync)}` : "not checked yet"}`;
}

// ---------- reader ----------------------------------------------------------
async function openReader(id) {
  const m = state.items[id]; if (!m) return;
  state.openId = id;
  if (!m.read) patchItem(id, { read: true });

  const reader = $("#reader");
  reader.hidden = false;
  requestAnimationFrame(() => reader.classList.add("open"));
  $("#readerHandle").classList.toggle("on", !!m.handled);
  $("#readerHandle").title = m.handled ? "Handled. Click to undo" : "Mark handled";
  $("#toggleRead").textContent = "Mark unread";

  const kicker = h("div", "rb-kicker");
  kicker.append(h("b", null, displayName(m)), ` · ${COUNTRY_LABEL[countryOf(m)] || "Other"} · ${m.account}`);
  const from = h("div", "rb-from");
  const text = h("div", "rb-from-text");
  text.append(h("div", "rb-name", m.from_name || m.from_email), h("div", "rb-addr", m.from_email));
  from.append(h("div", "rb-avatar", (m.from_name || m.from_email || "?").trim().charAt(0).toUpperCase()), text, h("div", "rb-date", fullTime(m.ts)));

  const parts = [kicker, h("h1", "rb-subject", m.subject || "(no subject)"), from];
  const label = priorityLabel(m);
  if (m.reasons?.length) {
    const why = h("div", "rb-why");
    why.append(h("span", "lbl", "Flagged"), h("span", null, [label?.text, ...m.reasons].filter(Boolean).join(" · ")));
    parts.push(why);
  }
  if (m.handled && m.handled_by) {
    const done = h("div", "rb-handled");
    done.append(h("span", "lbl", "Handled"), h("span", null, `by ${m.handled_by}${m.handled_at ? ` · ${relTime(m.handled_at)}` : ""}`));
    parts.push(done);
  }
  const content = h("div", "rb-content", readable(m.body || m.snippet || ""));
  parts.push(content);
  const body = $("#readerBody");
  body.replaceChildren(...parts);
  body.scrollTop = 0;

  if (!m.body && m.has_body !== false) {
    const loading = h("div", "rb-loading");
    loading.append(h("i"), "Loading the full email");
    body.append(loading);
    let res = null;
    try { res = await chrome.runtime.sendMessage({ type: "getBody", id }); } catch (_) {}
    loading.remove();
    if (state.openId !== id) return;
    if (res?.ok) content.textContent = readable(res.body || m.snippet || "");
    else body.append(h("div", "rb-note", "Couldn’t load the full email from the server. Showing the preview."));
  }
}

function closeReader() {
  $("#reader").classList.remove("open");
  state.openId = null;
  setTimeout(() => { if (!state.openId) $("#reader").hidden = true; }, 220);
}

const gmailLink = m => `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(m.account)}#all/${m.msg_id}`;

// With the profile helper installed, open the mail in the student's own Chrome
// profile. Without it, open it here.
async function openInGmail() {
  const m = state.items[state.openId]; if (!m) return;
  const url = gmailLink(m);
  const res = await new Promise(resolve => {
    try {
      chrome.runtime.sendNativeMessage(HELPER, { action: "open", email: m.account, url }, r => {
        resolve(chrome.runtime.lastError ? { ok: false, missing: true } : r || { ok: false });
      });
    } catch (_) { resolve({ ok: false, missing: true }); }
  });
  if (res.ok) { flash($("#openGmail"), "Opened in their profile"); return; }
  chrome.tabs.create({ url });
  if (!res.missing && res.error) flash($("#openGmail"), "No profile found, opened here");
}

async function copyLink() {
  const m = state.items[state.openId]; if (!m) return;
  try { await navigator.clipboard.writeText(gmailLink(m)); flash($("#copyLink"), "Copied"); }
  catch (_) { flash($("#copyLink"), "Couldn’t copy"); }
}

function flash(btn, text) {
  const label = btn.dataset.label || btn.innerHTML;
  btn.dataset.label = label;
  btn.textContent = text;
  setTimeout(() => { btn.innerHTML = label; delete btn.dataset.label; }, 1800);
}

// ---------- ticks -----------------------------------------------------------
async function patchItem(id, patch) {
  if (!state.items[id]) return;
  state.items = { ...state.items, [id]: { ...state.items[id], ...patch } };
  try { await chrome.runtime.sendMessage({ type: "patch", id, patch }); } catch (_) {}
}
async function toggleHandled(id) {
  const m = state.items[id]; if (!m) return;
  const on = !m.handled;
  patchItem(id, { handled: on });
  if (state.openId === id) {
    $("#readerHandle").classList.toggle("on", on);
    $("#readerHandle").title = on ? "Handled. Click to undo" : "Mark handled";
  }
  renderTabs(); renderList();
}
async function toggleRead(id) {
  const m = state.items[id]; if (!m) return;
  patchItem(id, { read: !m.read });
  if (m.read) closeReader();
  renderList();
}

// Plain-text emails often arrive hard-wrapped at ~70 characters and with *bold*
// markers. Re-flow broken lines into paragraphs so they read naturally.
function readable(text) {
  const lines = String(text || "").replace(/\r/g, "")
    .replace(/(^|\s)\*(?=[^\s*])/g, "$1")          // opening *bold
    .replace(/([^\s*])\*(?=\s|$|[.,;:!?])/g, "$1")  // closing bold*
    .replace(/[ \t]{2,}/g, " ")
    .split("\n").map(l => l.replace(/^\s*[*•]\s+/, "• ").trimEnd());
  const out = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    const listy = /^\s*(•|-|\d{1,2}[.)])\s/.test(line);
    // Join onto the previous line when that line was cut short mid-sentence.
    const cut = prev && !/[.!?:]$/.test(prev.trim()) && (prev.length >= 45 || /^\s*[a-z]/.test(line));
    if (prev && prev.trim() && line.trim() && !listy && cut) {
      out[out.length - 1] = `${prev} ${line.trim()}`;
    } else {
      out.push(line);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
const firstName = s => String(s || "").trim().split(/\s+/)[0];

// ---------- time ------------------------------------------------------------
function dayLabel(ts) {
  const d = new Date(ts); d.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - d) / DAY);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return new Date(ts).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}
function clock(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 3600) return s < 60 ? "now" : `${Math.floor(s / 60)}m`;
  return new Date(ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
function relTime(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function fullTime(ts) {
  return new Date(ts).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
