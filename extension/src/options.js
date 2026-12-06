// relaybot. — extension settings
const $ = s => document.querySelector(s);
const HELPER = "com.arges.relaybot";

let settings = {};
let meta = {};
let accounts = [];

boot();

async function boot() {
  const got = await chrome.storage.local.get(["settings", "meta", "accounts"]);
  settings = { serverUrl: "", token: "", pullMinutes: 3, notify: true, notifyScope: "all", user: null, ...(got.settings || {}) };
  meta = got.meta || {};
  accounts = got.accounts || [];
  $("#pullMinutes").value = settings.pullMinutes;
  $("#notify").checked = settings.notify !== false;
  $("#notifyScope").value = settings.notifyScope || "all";
  $("#serverUrl").value = settings.serverUrl || "";
  render();
  wire();
  checkHelper();
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== "local") return;
    if (c.settings) settings = { ...settings, ...c.settings.newValue };
    if (c.meta) meta = c.meta.newValue || {};
    if (c.accounts) accounts = c.accounts.newValue || [];
    render();
  });
}

function wire() {
  $("#openPanel").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("src/panel.html?full=1") }));
  $("#signInBox").addEventListener("submit", signIn);
  $("#signOut").addEventListener("click", async () => {
    if (!confirm("Sign out of the server on this computer? Your data stays on the server.")) return;
    await chrome.runtime.sendMessage({ type: "signOut" });
    toast("Signed out");
  });
  $("#syncNow").addEventListener("click", () => { chrome.runtime.sendMessage({ type: "syncNow" }); toast("Checking…"); });
  $("#pullMinutes").addEventListener("change", saveInbox);
  $("#notify").addEventListener("change", saveInbox);
  $("#notifyScope").addEventListener("change", saveInbox);
  $("#helperCheck").addEventListener("click", checkHelper);
}

function render() {
  const signedIn = !!(settings.serverUrl && settings.token) && meta.error !== "signedOut";
  $("#signInBox").hidden = signedIn;
  $("#connectedBox").hidden = !signedIn;
  $("#serverState").textContent = signedIn ? "Connected" : meta.error === "signedOut" ? "Signed out" : "Not connected";
  if (meta.error === "signedOut") hint("signInHint", "The server signed this computer out (usually after a password change). Sign in again.", true);
  if (signedIn) {
    $("#connectedUrl").textContent = settings.serverUrl;
    const me = meta.me || settings.user;
    const ROLE = { admin: "Admin", head: "Team head", counselor: "Counselor" };
    $("#signedInAs").textContent = !me ? "Connected" : me.owner ? "Signed in as the owner" : `Signed in as ${me.name || me.email} · ${ROLE[me.role] || me.role}${settings.user?.team ? ` · ${settings.user.team.name}` : ""}`;
    // Counselors only ever see their own students, so the choice doesn't apply.
    const role = me?.role;
    $("#notifyScopeRow").hidden = !role || role === "counselor";
    $("#notifyScope").querySelector('option[value="team"]').hidden = role !== "head";
    $("#openDashboard").href = settings.serverUrl;
    const on = accounts.filter(a => a.enabled).length;
    $("#syncState").textContent = meta.error
      ? `Problem: ${meta.error}`
      : `${on} student${on === 1 ? "" : "s"} on${accounts.length > on ? `, ${accounts.length - on} off` : ""} · ${meta.syncing ? "checking…" : meta.lastSync ? `updated ${ago(meta.lastSync)}` : "not checked yet"}`;
    $("#syncState").classList.toggle("err-text", !!meta.error);
  }
}

async function signIn(e) {
  e.preventDefault();
  const raw = $("#serverUrl").value.trim();
  const email = $("#email").value.trim();
  const password = $("#password").value;
  if (!raw || !password) { hint("signInHint", "Enter the server address and your password.", true); return; }
  let origin;
  try {
    origin = new URL(/^https?:\/\//i.test(raw) ? raw : (/^(localhost|127\.0\.0\.1)/.test(raw) ? "http://" : "https://") + raw).origin;
  } catch (_) { hint("signInHint", "That address doesn’t look right. It looks like https://relaybot-yourname.vercel.app", true); return; }

  // Chrome only lets relaybot. talk to addresses you approve.
  let granted = false;
  try { granted = await chrome.permissions.request({ origins: [`${origin}/*`] }); } catch (_) {}
  if (!granted) { hint("signInHint", "relaybot. needs your permission to talk to the server. Click Sign in again and choose Allow.", true); return; }

  const btn = $("#signIn");
  btn.disabled = true; btn.textContent = "Signing in…";
  let res;
  try { res = await chrome.runtime.sendMessage({ type: "signIn", url: origin, email, password }); }
  catch (_) { res = { ok: false, error: "relaybot. needs a restart. Reload it in chrome://extensions." }; }
  btn.disabled = false; btn.textContent = "Sign in";
  if (!res?.ok) { hint("signInHint", res?.error || "Couldn’t sign in.", true); return; }
  $("#password").value = "";
  toast("Signed in. Loading your students…");
}

async function saveInbox() {
  const mins = Math.max(1, Math.min(60, parseInt($("#pullMinutes").value, 10) || 3));
  $("#pullMinutes").value = mins;
  const { settings: cur = {} } = await chrome.storage.local.get("settings");
  await chrome.storage.local.set({ settings: { ...cur, pullMinutes: mins, notify: $("#notify").checked, notifyScope: $("#notifyScope").value } });
  try { await chrome.runtime.sendMessage({ type: "rescheduleAlarm" }); } catch (_) {}
  toast("Saved");
}

// ---------- helper ----------------------------------------------------------
function checkHelper() {
  $("#helperDetail").textContent = "Checking…";
  $("#helperDetail").classList.remove("err-text");
  try {
    chrome.runtime.sendNativeMessage(HELPER, { action: "profiles" }, res => {
      if (chrome.runtime.lastError || !res) {
        $("#helperState").textContent = "Not installed";
        $("#helperDetail").textContent = "Not installed yet. Without it, Open in Gmail opens the email in this profile.";
        return;
      }
      if (!res.ok) {
        $("#helperState").textContent = "Needs attention";
        $("#helperDetail").textContent = res.error || "The helper is installed but couldn’t read Chrome’s profiles.";
        $("#helperDetail").classList.add("err-text");
        return;
      }
      const profiles = res.profiles || [];
      const emails = new Set(profiles.flatMap(p => p.emails || []));
      const matched = accounts.filter(a => emails.has(a.email)).length;
      $("#helperState").textContent = "Installed";
      $("#helperDetail").textContent = `Installed. Found ${profiles.length} Chrome profile${profiles.length === 1 ? "" : "s"}` +
        (accounts.length ? `, ${matched} of ${accounts.length} students matched to a profile.` : ".");
    });
  } catch (_) {
    $("#helperState").textContent = "Not installed";
    $("#helperDetail").textContent = "Not installed yet.";
  }
}

// ---------- helpers ---------------------------------------------------------
function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}
function hint(id, msg, isErr) {
  const e = $("#" + id);
  e.textContent = msg;
  e.classList.toggle("err", !!isErr);
}
let toastT;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 1800);
}
