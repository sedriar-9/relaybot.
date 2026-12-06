// relaybot. dashboard
const $ = s => document.querySelector(s);
const h = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

const COUNTRIES = [
  ["", "No country"], ["uk", "United Kingdom"], ["italy", "Italy"], ["malta", "Malta"], ["europe", "Europe (other)"],
  ["usa", "USA"], ["canada", "Canada"], ["australia", "Australia"], ["newzealand", "New Zealand"],
  ["malaysia", "Malaysia"], ["southkorea", "South Korea"], ["japan", "Japan"], ["other", "Other"],
];
const COUNTRY = Object.fromEntries(COUNTRIES);
const ROLE = { admin: "Admin", head: "Team head", counselor: "Counselor" };
const STALE_MS = 2 * 3600e3; // connectors check in at least hourly
const PAGE = 150;

const state = {
  me: null, accounts: [], users: [], teams: [],
  filter: "all", owner: "", search: "", editing: null, editingPerson: null, shown: PAGE, selected: new Set(),
  settings: null, ingestToken: "", serverUrl: "", templateStatus: null, connectCode: "", colleagues: [],
};
const isAdmin = () => state.me?.role === "admin";
const canManage = () => ["admin", "head"].includes(state.me?.role);
// Per student: may I turn them on/off, assign or remove them?  May I rename and share them?
const manages = a => isAdmin() || (state.me?.role === "head" && !!state.me.team && a.team_id === state.me.team.id);
const edits = a => manages(a) || (state.me?.id > 0 && a.owner_id === state.me.id);

// ---------- api ----------
async function api(path, { method = "GET", body } = {}) {
  const r = await fetch(path, {
    method, credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try { data = await r.json(); } catch (_) { data = { ok: false, error: `The server replied with HTTP ${r.status}.` }; }
  if (r.status === 401 && path !== "/api/login") { showLogin("Please sign in again."); throw new Error(data.error); }
  if (!data.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

// ---------- boot ----------
boot();
async function boot() {
  wire();
  try {
    const s = await api("/api/login");
    s.signedIn ? showApp(s.user) : showLogin();
  } catch (e) {
    showLogin(e.message);
  }
}

function showLogin(msg) {
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#loginErr").textContent = msg || "";
  ($("#email").value ? $("#password") : $("#email")).focus();
}

async function showApp(user) {
  state.me = user;
  $("#login").hidden = true;
  $("#app").hidden = false;
  applyRole();
  route();
  const jobs = [loadAccounts(), loadSettings()];
  if (canManage()) jobs.push(loadPeople());
  await Promise.all(jobs);
}

// Show only what this person can use.
function applyRole() {
  const role = state.me.role;
  for (const el of document.querySelectorAll("[data-roles]")) el.hidden = !el.dataset.roles.split(" ").includes(role);
  $("#whoName").textContent = state.me.name || state.me.email || "Owner";
  $("#whoRole").textContent = state.me.owner ? "Full access" : `${ROLE[role]}${state.me.team ? ` · ${state.me.team.name}` : ""}`;
  $("#ownerPwNote").hidden = !state.me.owner;
  $("#pwForm").hidden = !!state.me.owner;
  $("#addDesc").innerHTML = role === "counselor"
    ? "One per line as <code>email, name, country</code>. Paste straight from a spreadsheet. The students are added to you. Students who already belong to someone else are skipped; ask them to share."
    : "One per line as <code>email, name, country, counselor</code>. The counselor is their login email or name, and is optional. Paste straight from a spreadsheet. Students show as “Waiting to connect” until their connector sends mail.";
}

function wire() {
  $("#loginForm").addEventListener("submit", async e => {
    e.preventDefault();
    const btn = $("#loginBtn");
    btn.disabled = true; btn.textContent = "Signing in…"; $("#loginErr").textContent = "";
    try {
      const d = await api("/api/login", { method: "POST", body: { email: $("#email").value.trim(), password: $("#password").value } });
      $("#password").value = "";
      await showApp(d.user);
    } catch (err) {
      $("#loginErr").textContent = err.message;
      $("#password").select();
    } finally {
      btn.disabled = false; btn.textContent = "Sign in";
    }
  });
  $("#signOut").addEventListener("click", async () => {
    try { await api("/api/login", { method: "DELETE" }); } catch (_) {}
    state.me = null;
    showLogin();
  });
  window.addEventListener("hashchange", route);

  // students
  $("#search").addEventListener("input", e => { state.search = e.target.value.trim().toLowerCase(); state.shown = PAGE; renderList(); });
  $("#filter").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    state.filter = b.dataset.f; state.shown = PAGE;
    for (const c of $("#filter").children) c.classList.toggle("active", c === b);
    renderList();
  });
  $("#ownerFilter").addEventListener("change", e => { state.owner = e.target.value; state.shown = PAGE; renderList(); });
  $("#addBtn").addEventListener("click", () => { $("#addBox").hidden = !$("#addBox").hidden; if (!$("#addBox").hidden) $("#addText").focus(); });
  $("#addCancel").addEventListener("click", () => { $("#addBox").hidden = true; });
  $("#addSave").addEventListener("click", importStudents);
  $("#bulkClear").addEventListener("click", () => { state.selected.clear(); renderList(); });
  $("#bulkAssign").addEventListener("click", bulkAssign);

  // people
  $("#addPersonBtn").addEventListener("click", () => { $("#personBox").hidden = !$("#personBox").hidden; if (!$("#personBox").hidden) $("#pName").focus(); });
  $("#personCancel").addEventListener("click", () => { $("#personBox").hidden = true; });
  $("#personBox").addEventListener("submit", addPerson);
  $("#teamForm").addEventListener("submit", async e => {
    e.preventDefault();
    const name = $("#teamName").value.trim(); if (!name) return;
    try { applyPeople(await api("/api/users", { method: "POST", body: { action: "team-create", name } })); $("#teamName").value = ""; toast(`Added team ${name}`); }
    catch (err) { toast(err.message); }
  });
  $("#secretCopy").addEventListener("click", e => copy(e.currentTarget, $("#secretValue").value));
  $("#secretDone").addEventListener("click", () => { $("#secretBox").hidden = true; $("#secretValue").value = ""; });

  // connect
  $("#copyConnector").addEventListener("click", copyConnector);
  $("#saveTemplate").addEventListener("click", saveTemplate);
  $("#templateUrl").addEventListener("keydown", e => { if (e.key === "Enter") saveTemplate(); });
  $("#copyCopyUrl").addEventListener("click", e => $("#copyUrl").value && copy(e.currentTarget, $("#copyUrl").value));
  $("#copyServer").addEventListener("click", e => copy(e.currentTarget, state.serverUrl));
  $("#copyCode").addEventListener("click", e => state.connectCode && copy(e.currentTarget, state.connectCode));
  $("#refreshIngest").addEventListener("click", async () => {
    try { const d = await api("/api/settings"); renderIngest(d.lastIngest); await loadAccounts(); } catch (err) { toast(err.message); }
  });
  $("#checkShare").addEventListener("click", async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = "Checking…";
    try { const d = await api("/api/settings?check=1"); state.templateStatus = d.templateStatus; renderSteps(); if (d.templateStatus === "shared") toast("Shared correctly. Students can copy it now."); }
    catch (err) { toast(err.message); }
    b.disabled = false; b.textContent = "Check again";
  });

  // settings
  $("#keepDays").addEventListener("change", async e => {
    try { await saveSettings({ keepDays: Number(e.target.value) }); toast("Saved"); } catch (err) { toast(err.message); }
  });
  $("#saveDomains").addEventListener("click", async () => {
    const list = $("#domains").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    try { await saveSettings({ trustedDomains: list }); hint("domainsHint", `Saved ${list.length} domain${list.length === 1 ? "" : "s"}. Re-checking mail…`); await recheck("domainsHint"); }
    catch (err) { hint("domainsHint", err.message, true); }
  });
  $("#saveRules").addEventListener("click", async () => {
    const rules = [];
    for (const line of $("#rules").value.split(/\r?\n/)) {
      const [phrase, weight, reason, country] = line.split("|").map(s => (s || "").trim());
      if (phrase) rules.push({ phrase, weight: Number(weight) || 5, reason: reason || phrase, country: country || null });
    }
    try { await saveSettings({ customRules: rules }); hint("rulesHint", `Saved ${rules.length} keyword${rules.length === 1 ? "" : "s"}. Re-checking mail…`); await recheck("rulesHint"); }
    catch (err) { hint("rulesHint", err.message, true); }
  });
  $("#pwForm").addEventListener("submit", async e => {
    e.preventDefault();
    try {
      await api("/api/users", { method: "POST", body: { action: "my-password", current: $("#pwCurrent").value, next: $("#pwNext").value } });
      $("#pwCurrent").value = ""; $("#pwNext").value = "";
      hint("pwHint", "Password changed.");
    } catch (err) { hint("pwHint", err.message, true); }
  });
}

function route() {
  const tabs = ["students", "people", "connect", "settings"].filter(t => t !== "people" || canManage());
  const tab = (location.hash.slice(1) || "students").replace(/[^a-z]/g, "");
  const known = tabs.includes(tab) ? tab : "students";
  for (const t of ["students", "people", "connect", "settings"]) $(`#tab-${t}`).hidden = t !== known;
  for (const a of $("#tabs").children) a.classList.toggle("active", a.dataset.tab === known);
}

// ---------- students ----------
async function loadAccounts() {
  const d = await api("/api/accounts");
  state.accounts = d.accounts;
  renderOwnerFilter();
  renderList();
}

const displayName = a => a.name || a.auto_name || "";
const statusOf = a => !a.last_sync ? "waiting" : Date.now() - a.last_sync > STALE_MS ? "stale" : "ok";

function renderOwnerFilter() {
  const sel = $("#ownerFilter");
  const cur = state.owner;
  const opts = [["", "All counselors"], ["none", "Unassigned"], ...state.users.filter(u => u.active).map(u => [String(u.id), u.name || u.email])];
  sel.replaceChildren(...opts.map(([v, label]) => { const o = h("option", null, label); o.value = v; return o; }));
  sel.value = opts.some(([v]) => v === cur) ? cur : "";
  state.owner = sel.value;
}

function renderList() {
  const all = state.accounts;
  const counts = { all: all.length, on: 0, off: 0, stale: 0, waiting: 0 };
  for (const a of all) {
    counts[a.enabled ? "on" : "off"]++;
    const s = statusOf(a);
    if (a.enabled && s === "stale") counts.stale++;
    if (s === "waiting") counts.waiting++;
  }
  for (const b of $("#filter").children) {
    b.replaceChildren(b.textContent.replace(/\d+$/, "").trim(), h("span", "n", String(counts[b.dataset.f])));
  }
  const unassigned = all.filter(a => !a.owner_id).length;
  const who = state.me.role === "counselor" ? "Your students" : state.me.role === "head" ? `${state.me.team?.name || "Your"} team` : "All students";
  $("#summary").textContent = !all.length
    ? (state.me.role === "counselor" ? "No students are assigned to you yet. Ask your team head or an admin." : "No students yet. Add them here, or connect them from the Connect tab.")
    : [`${who}: ${all.length}`, `${counts.on} on`, counts.off && `${counts.off} off`, counts.stale && `${counts.stale} not syncing`,
       counts.waiting && `${counts.waiting} waiting to connect`, canManage() && unassigned && `${unassigned} unassigned`]
      .filter(Boolean).join(" · ");

  const list = all.filter(a => {
    const s = statusOf(a);
    if (state.filter === "on" && !a.enabled) return false;
    if (state.filter === "off" && a.enabled) return false;
    if (state.filter === "stale" && !(a.enabled && s === "stale")) return false;
    if (state.filter === "waiting" && s !== "waiting") return false;
    if (state.owner === "none" && a.owner_id) return false;
    if (state.owner && state.owner !== "none" && String(a.owner_id) !== state.owner) return false;
    if (!state.search) return true;
    return `${displayName(a)} ${a.email} ${COUNTRY[a.country] || ""} ${a.owner_name || ""} ${a.team_name || ""}`.toLowerCase().includes(state.search);
  });

  // keep the selection to what's still visible
  for (const e of [...state.selected]) if (!all.some(a => a.email === e)) state.selected.delete(e);
  renderBulk();

  const box = $("#list");
  if (!list.length) {
    box.replaceChildren(h("div", "empty-row", all.length ? "No students match." : "Students appear here as soon as they connect."));
    return;
  }
  const rows = [];
  if (canManage()) rows.push(selectAllRow(list));
  rows.push(...list.slice(0, state.shown).map(row));
  if (list.length > state.shown) {
    const more = h("div", "more-row");
    const b = h("button", "btn", `Show ${Math.min(PAGE, list.length - state.shown)} more`);
    b.onclick = () => { state.shown += PAGE; renderList(); };
    more.append(b);
    rows.push(more);
  }
  box.replaceChildren(...rows);
}

function selectAllRow(list) {
  const r = h("label", "select-all");
  const cb = h("input"); cb.type = "checkbox";
  const visible = list.slice(0, state.shown);
  cb.checked = visible.length > 0 && visible.every(a => state.selected.has(a.email));
  cb.addEventListener("change", () => {
    for (const a of visible) cb.checked ? state.selected.add(a.email) : state.selected.delete(a.email);
    renderList();
  });
  r.append(cb, h("span", null, `Select ${visible.length === list.length ? "all" : "these"} ${visible.length}`));
  return r;
}

function renderBulk() {
  const n = state.selected.size;
  $("#bulk").hidden = !n || !canManage();
  if (!n) return;
  $("#bulkCount").textContent = `${n} selected · assign to`;
  const sel = $("#bulkTarget");
  const prev = sel.value;
  const choose = h("option", null, "Choose…"); choose.value = ""; choose.disabled = true;
  sel.replaceChildren(choose, ...assignOptions());
  sel.value = [...sel.options].some(o => o.value === prev && prev) ? prev : "";
}

// "Assign to" choices: people (grouped by team), and for admins whole teams.
function assignOptions() {
  const opts = [];
  const add = (parent, value, label) => { const o = h("option", null, label); o.value = value; parent.append(o); };
  const groups = new Map();
  for (const u of state.users.filter(u => u.active)) {
    const t = state.teams.find(t => t.id === u.team_id)?.name || "No team";
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(u);
  }
  for (const [team, users] of groups) {
    const g = h("optgroup"); g.label = team;
    for (const u of users) add(g, `u:${u.id}`, `${u.name || u.email} (${ROLE[u.role]})`);
    opts.push(g);
  }
  const g = h("optgroup"); g.label = "No counselor";
  if (isAdmin()) {
    for (const t of state.teams) add(g, `t:${t.id}`, `${t.name} team, unassigned`);
    add(g, "none", "No team, unassigned");
  } else {
    add(g, `t:${state.me.team?.id}`, "Unassigned in my team");
  }
  opts.push(g);
  return opts;
}
function parseTarget(v) {
  if (v.startsWith("u:")) return { ownerId: Number(v.slice(2)), teamId: null };
  if (v.startsWith("t:")) return { ownerId: null, teamId: Number(v.slice(2)) };
  return { ownerId: null, teamId: null };
}

async function bulkAssign() {
  if (!$("#bulkTarget").value) { toast("Choose who to assign them to first."); return; }
  const emails = [...state.selected];
  const label = $("#bulkTarget").selectedOptions[0]?.textContent || "";
  try {
    const d = await api("/api/accounts", { method: "POST", body: { action: "assign", emails, ...parseTarget($("#bulkTarget").value) } });
    state.accounts = d.accounts;
    state.selected.clear();
    renderList();
    toast(`Assigned ${d.assigned} student${d.assigned === 1 ? "" : "s"} to ${label}`);
  } catch (err) { toast(err.message); }
}

function row(a) {
  const r = h("div", "st" + (a.enabled ? "" : " off") + (canManage() ? " with-check" : ""));
  if (canManage()) {
    const pick = h("input", "pick"); pick.type = "checkbox";
    pick.checked = state.selected.has(a.email);
    pick.setAttribute("aria-label", `Select ${displayName(a) || a.email}`);
    pick.addEventListener("change", () => { pick.checked ? state.selected.add(a.email) : state.selected.delete(a.email); renderList(); });
    r.append(pick);
  }
  const sw = h("input", "switch");
  sw.type = "checkbox"; sw.checked = a.enabled; sw.disabled = !manages(a);
  sw.title = !manages(a) ? (a.enabled ? "On" : "Turned off by a team head or admin") : a.enabled ? "On: their mail shows in relaybot. Click to turn off." : "Off: their mail is hidden. Click to turn on.";
  sw.setAttribute("aria-label", `${displayName(a) || a.email}: ${a.enabled ? "on" : "off"}`);
  sw.addEventListener("change", () => update(a.email, { enabled: sw.checked }, sw.checked ? "Turned on" : "Turned off"));

  const main = h("div", "st-main");
  const name = h("div", "st-name" + (displayName(a) ? "" : " unnamed"));
  name.append(h("span", null, displayName(a) || a.email.split("@")[0]));
  if (a.country) name.append(h("span", "c", `(${COUNTRY[a.country] || a.country})`));
  main.append(name);
  const sub = h("div", "st-sub");
  sub.append(a.email);
  const mine = state.me.id > 0 && a.owner_id === state.me.id;
  if (state.me.role !== "counselor" || !mine) {
    sub.append(" · ");
    sub.append(a.owner_name ? h("span", "owner", mine ? "You" : a.owner_name) : h("span", "owner none", a.team_name ? `Unassigned (${a.team_name})` : "Unassigned"));
    if (a.owner_name && a.team_name && isAdmin()) sub.append(h("span", "team", ` · ${a.team_name}`));
  }
  const shares = a.shared_with || [];
  if (shares.length) {
    const meShared = shares.some(s => s.id === state.me.id);
    sub.append(" · ", h("span", "shared", meShared && !mine ? "Shared with you" : `Shared with ${shares.map(s => s.name).join(", ")}`));
  }
  main.append(sub);

  const right = h("div", "st-right");
  const s = statusOf(a);
  right.append(h("span", "st-status " + s,
    s === "waiting" ? "Waiting to connect"
      : `${s === "stale" ? "No sync for" : "Synced"} ${ago(a.last_sync)}${s === "stale" ? "" : " ago"} · ${a.mail_count ? `${a.mail_count} mail${a.mail_count === 1 ? "" : "s"}` : `no mail in the last ${state.settings?.keepDays || 10} days`}`));
  if (edits(a)) {
    const edit = h("button", "btn", state.editing === a.email ? "Close" : "Edit");
    edit.onclick = () => { state.editing = state.editing === a.email ? null : a.email; renderList(); };
    right.append(edit);
  }
  r.append(sw, main, right);
  if (state.editing === a.email) r.append(editor(a));
  return r;
}

function editor(a) {
  const box = h("div", "st-edit");
  const name = h("input", "input");
  name.value = a.name; name.placeholder = a.auto_name || "Student’s name";
  const sel = h("select", "input");
  for (const [k, label] of COUNTRIES) { const o = h("option", null, label); o.value = k; sel.append(o); }
  sel.value = a.country || "";
  const managed = manages(a);
  const who = h("select", "input who-select");
  if (managed) {
    who.append(...assignOptions());
    who.value = a.owner_id ? `u:${a.owner_id}` : a.team_id ? `t:${a.team_id}` : "none";
  }
  const save = h("button", "btn solid", "Save");
  save.onclick = async () => {
    try {
      const before = a.owner_id ? `u:${a.owner_id}` : a.team_id ? `t:${a.team_id}` : "none";
      let d = await api("/api/accounts", { method: "POST", body: { action: "update", email: a.email, name: name.value, country: sel.value } });
      if (managed && who.value !== before) d = await api("/api/accounts", { method: "POST", body: { action: "assign", emails: [a.email], ...parseTarget(who.value) } });
      state.accounts = d.accounts; state.editing = null; renderList(); toast("Saved");
    } catch (err) { toast(err.message); }
  };
  name.addEventListener("keydown", e => { if (e.key === "Enter") save.click(); });
  const remove = h("button", "btn danger", "Remove");
  remove.onclick = async () => {
    const whoName = displayName(a) || a.email;
    if (!confirm(`Remove ${whoName} and all their mail from relaybot.?\n\nIf their connector is still set up, they’ll come back with their next mail. To pause them instead, use the on/off switch.`)) return;
    try { const d = await api("/api/accounts", { method: "POST", body: { action: "remove", email: a.email } }); state.accounts = d.accounts; state.editing = null; renderList(); toast(`Removed ${whoName}`); }
    catch (err) { toast(err.message); }
  };
  const lbl = (text, el) => { const l = h("label", "mini"); l.append(h("span", null, text), el); return l; };
  box.append(lbl("Name", name), lbl("Country", sel));
  if (managed) box.append(lbl("Counselor", who));
  box.append(save, h("span", "spacer"));
  if (managed) box.append(remove);
  if (a.auto_name && !a.name) box.append(h("div", "from", `“${a.auto_name}” was picked up from their mail. Type a name to replace it.`));
  box.append(shareEditor(a));
  setTimeout(() => name.focus(), 0);
  return box;
}

// Share a student with colleagues: they can read the student's mail and tick it.
function shareEditor(a) {
  const wrap = h("div", "share-edit");
  wrap.append(h("span", "lbl", "Shared with"));
  const shares = a.shared_with || [];
  if (!shares.length) wrap.append(h("span", "lbl", "nobody yet ·"));
  for (const s of shares) {
    const chip = h("span", "chip-x", s.name);
    const x = h("button", null, "×");
    x.title = `Stop sharing with ${s.name}`;
    x.setAttribute("aria-label", x.title);
    x.onclick = () => shareAction(a, "unshare", s.id, `Stopped sharing with ${s.name}`);
    chip.append(x);
    wrap.append(chip);
  }
  const pick = h("select", "input");
  const first = h("option", null, "Share with…"); first.value = ""; first.disabled = true; pick.append(first);
  const taken = new Set([a.owner_id, ...shares.map(s => s.id)]);
  for (const c of state.colleagues.filter(c => !taken.has(c.id))) {
    const o = h("option", null, c.name); o.value = c.id; pick.append(o);
  }
  pick.value = "";
  const go = h("button", "btn", "Share");
  go.onclick = () => pick.value ? shareAction(a, "share", Number(pick.value), `Shared with ${pick.selectedOptions[0].textContent}`) : toast("Choose who to share with.");
  wrap.append(pick, go);
  return wrap;
}

async function shareAction(a, action, userId, msg) {
  try {
    const d = await api("/api/accounts", { method: "POST", body: { action, email: a.email, userId } });
    state.accounts = d.accounts; renderList(); toast(msg);
  } catch (err) { toast(err.message); }
}

async function update(email, patch, msg) {
  try {
    const d = await api("/api/accounts", { method: "POST", body: { action: "update", email, ...patch } });
    state.accounts = d.accounts;
    renderList();
    toast(msg);
  } catch (err) {
    toast(err.message);
    renderList();
  }
}

async function importStudents() {
  const students = [];
  let bad = 0;
  for (const raw of $("#addText").value.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^"?e-?mail"?\s*[,\t;]/i.test(line)) continue;
    const parts = splitCsv(line).map(p => p.trim());
    const i = parts.findIndex(p => p.includes("@"));
    if (i < 0) { bad++; continue; }
    const rest = parts.filter((_, j) => j !== i);
    students.push({ email: parts[i].toLowerCase(), name: rest[0] || "", country: rest[1] || "", counselor: rest[2] || "" });
  }
  if (!students.length) { hint("addHint", "Add at least one line with an email address.", true); return; }
  try {
    const d = await api("/api/accounts", { method: "POST", body: { action: "import", students } });
    state.accounts = d.accounts;
    renderList();
    $("#addText").value = "";
    $("#addBox").hidden = true;
    const extra = [bad && `skipped ${bad} line${bad === 1 ? "" : "s"}`, d.unknownCounselors?.length && `couldn’t find counselor ${d.unknownCounselors.join(", ")}`,
      d.alreadyTaken?.length && `${d.alreadyTaken.length} already belong to someone else (ask them to share)`].filter(Boolean);
    toast(`Saved ${d.saved} student${d.saved === 1 ? "" : "s"}${extra.length ? ` · ${extra.join(" · ")}` : ""}`);
  } catch (err) { hint("addHint", err.message, true); }
}

function splitCsv(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if ((c === "," || c === "\t" || c === ";") && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// ---------- people ----------
async function loadPeople() {
  applyPeople(await api("/api/users"));
}

function applyPeople(d) {
  state.users = d.users;
  state.teams = d.teams;
  renderOwnerFilter();
  renderPeople();
  renderList();
}

function renderPeople() {
  const active = state.users.filter(u => u.active);
  $("#peopleSummary").textContent = isAdmin()
    ? `${active.length} ${active.length === 1 ? "person" : "people"} in ${state.teams.length} team${state.teams.length === 1 ? "" : "s"}. The owner login (ADMIN_PASSWORD) always works too.`
    : `${state.me.team?.name || "Your"} team. Ask an admin to add or change logins.`;

  // team picker in the add form
  const pTeam = $("#pTeam");
  pTeam.replaceChildren(h("option", null, "No team"), ...state.teams.map(t => { const o = h("option", null, t.name); o.value = t.id; return o; }));
  pTeam.firstChild.value = "";

  const box = $("#peopleList");
  if (!state.users.length) {
    box.replaceChildren(h("div", "empty-row", isAdmin() ? "No one yet. Add your team heads and counselors with “Add person”." : "No one in your team yet."));
  } else {
    box.replaceChildren(...state.users.map(personRow));
  }

  const tbox = $("#teamList");
  tbox.replaceChildren(...(state.teams.length ? state.teams.map(teamRow) : [h("div", "empty-row", "No teams yet. Add one below, e.g. Italy.")]));
}

function personRow(u) {
  const r = h("div", "person" + (u.active ? "" : " off"));
  const main = h("div", "st-main");
  const name = h("div", "st-name");
  name.append(h("span", null, u.name || u.email), h("span", "pill " + u.role, ROLE[u.role]));
  if (!u.active) name.append(h("span", "pill off", "Deactivated"));
  const team = state.teams.find(t => t.id === u.team_id);
  main.append(name, h("div", "st-sub", [u.email, team ? team.name : "No team", u.last_login ? `last sign-in ${ago(u.last_login)} ago` : "hasn’t signed in yet"].join(" · ")));
  const right = h("div", "st-right");
  right.append(h("span", "st-status", `${u.students} student${u.students === 1 ? "" : "s"}`));
  if (isAdmin()) {
    const edit = h("button", "btn", state.editingPerson === u.id ? "Close" : "Edit");
    edit.onclick = () => { state.editingPerson = state.editingPerson === u.id ? null : u.id; renderPeople(); };
    right.append(edit);
  }
  r.append(main, right);
  if (state.editingPerson === u.id) r.append(personEditor(u));
  return r;
}

function personEditor(u) {
  const box = h("div", "st-edit");
  const name = h("input", "input"); name.value = u.name; name.placeholder = "Name";
  const role = h("select", "input");
  for (const [k, label] of Object.entries(ROLE)) { const o = h("option", null, label); o.value = k; role.append(o); }
  role.value = u.role;
  const team = h("select", "input");
  team.append(h("option", null, "No team"), ...state.teams.map(t => { const o = h("option", null, t.name); o.value = t.id; return o; }));
  team.firstChild.value = "";
  team.value = u.team_id ?? "";
  const save = h("button", "btn solid", "Save");
  save.onclick = () => personAction({ action: "update", id: u.id, name: name.value, role: role.value, teamId: team.value || null }, "Saved", true);
  const reset = h("button", "btn", "Reset password");
  reset.onclick = async () => {
    if (!confirm(`Give ${u.name || u.email} a new password? Their current password and every signed-in browser and extension stop working.`)) return;
    const d = await personAction({ action: "reset", id: u.id }, null);
    if (d) showSecret(u, d.password);
  };
  const active = h("button", "btn", u.active ? "Deactivate" : "Reactivate");
  active.onclick = () => personAction({ action: "update", id: u.id, active: !u.active }, u.active ? "Deactivated. They’ve been signed out." : "Reactivated");
  const remove = h("button", "btn danger", "Remove");
  remove.onclick = () => confirm(`Remove ${u.name || u.email}? Their ${u.students} student${u.students === 1 ? "" : "s"} stay in the same team, unassigned.`) &&
    personAction({ action: "remove", id: u.id }, "Removed", true);
  const lbl = (text, el) => { const l = h("label", "mini"); l.append(h("span", null, text), el); return l; };
  box.append(lbl("Name", name), lbl("Role", role), lbl("Team", team), save, h("span", "spacer"), reset, active, remove);
  return box;
}

async function personAction(body, msg, close) {
  try {
    const d = await api("/api/users", { method: "POST", body });
    if (close) state.editingPerson = null;
    applyPeople(d);
    await loadAccounts(); // counselor names / teams on students may have changed
    if (msg) toast(msg);
    return d;
  } catch (err) { toast(err.message); return null; }
}

function teamRow(t) {
  const r = h("div", "person");
  const main = h("div", "st-main");
  main.append(h("div", "st-name", t.name), h("div", "st-sub", `${t.people} ${t.people === 1 ? "person" : "people"} · ${t.students} student${t.students === 1 ? "" : "s"}`));
  const right = h("div", "st-right");
  if (isAdmin()) {
    const ren = h("button", "btn", "Rename");
    ren.onclick = async () => {
      const name = prompt("New name for this team", t.name);
      if (name && name.trim() !== t.name) await personAction({ action: "team-rename", id: t.id, name: name.trim() }, "Renamed");
    };
    const del = h("button", "btn danger", "Remove");
    del.onclick = () => confirm(`Remove the ${t.name} team? Its people and students stay; they just won’t have a team.`) &&
      personAction({ action: "team-remove", id: t.id }, "Team removed");
    right.append(ren, del);
  }
  r.append(main, right);
  return r;
}

async function addPerson(e) {
  e.preventDefault();
  const body = { action: "create", name: $("#pName").value.trim(), email: $("#pEmail").value.trim(), role: $("#pRole").value, teamId: $("#pTeam").value || null };
  if (!body.email) { hint("personHint", "Enter their email address.", true); return; }
  if (body.role !== "admin" && !body.teamId && state.teams.length) {
    if (!confirm("This person has no team. Counselors and heads usually belong to a team. Add them anyway?")) return;
  }
  try {
    const d = await api("/api/users", { method: "POST", body });
    applyPeople(d);
    $("#personBox").hidden = true;
    $("#pName").value = ""; $("#pEmail").value = "";
    hint("personHint", "");
    showSecret({ name: body.name, email: body.email }, d.password);
  } catch (err) { hint("personHint", err.message, true); }
}

function showSecret(u, password) {
  $("#secretTitle").textContent = `Password for ${u.name || u.email}`;
  $("#secretValue").value = password;
  $("#secretBox").hidden = false;
  $("#secretBox").scrollIntoView({ behavior: "smooth", block: "center" });
}

// ---------- connect + settings ----------
async function loadSettings() {
  const d = await api(isAdmin() ? "/api/settings?check=1" : "/api/settings");
  state.settings = d.settings;
  state.templateStatus = d.templateStatus;
  state.ingestToken = d.ingestToken;
  state.serverUrl = d.serverUrl;
  state.connectCode = d.connectCode || "";
  state.colleagues = d.colleagues || [];
  $("#connectCode").textContent = state.connectCode || "No code for the owner login";
  $("#codeBox").classList.toggle("none", !state.connectCode);
  $("#copyCode").hidden = !state.connectCode;
  $("#codeNote").textContent = state.connectCode
    ? "Type it when the connector asks. Students you connect are added to you. If a student already belongs to someone, you get shared access."
    : "Students connected without a code stay unassigned until someone assigns them. Add yourself under People to get your own login and code.";
  renderIngest(d.lastIngest);
  $("#serverUrl").textContent = d.serverUrl;
  $("#templateUrl").value = d.settings.templateUrl || "";
  $("#keepDays").value = d.settings.keepDays;
  $("#domains").value = (d.settings.trustedDomains || []).join("\n");
  $("#rules").value = (d.settings.customRules || []).map(r => [r.phrase, r.weight, r.reason, r.country || ""].join(" | ").replace(/ \| $/, "")).join("\n");
  renderSteps();
}

function renderIngest(li) {
  if (!isAdmin()) return;
  if (!li) {
    $("#ingestTitle").textContent = "No student has reached this server yet";
    $("#ingestDetail").textContent = "After you connect a student, click Refresh. If it still says this, open the student’s copy › Extensions › Apps Script and check it’s the latest connector script (see step 1).";
    return;
  }
  $("#ingestTitle").textContent = `${li.account}, ${ago(li.at)} ago`;
  const parts = [li.received ? `${li.received} mail${li.received === 1 ? "" : "s"} received` : "Check-in, no new mail"];
  if (li.stored) parts.push(`${li.stored} saved`);
  if (li.skipped) parts.push(`${li.skipped} older than ${state.settings?.keepDays || 10} days skipped`);
  $("#ingestDetail").textContent = parts.join(" · ");
}

function renderSteps() {
  const id = ((state.settings?.templateUrl || "").match(/\/d\/([\w-]+)/) || [])[1];
  const st = id ? state.templateStatus : "none";
  // "unknown" = Google couldn't be asked (or you're not an admin); don't block in that case.
  const usable = !!id && st !== "private" && st !== "missing";
  $("#step1").classList.toggle("done", usable && st === "shared");
  $("#step2").classList.toggle("locked", !usable);
  $("#copyUrl").value = usable ? `https://docs.google.com/spreadsheets/d/${id}/copy` : "";
  $("#copyUrl").placeholder = !id ? (isAdmin() ? "Finish step 1 to get the link" : "An admin needs to finish step 1 first") : "Share the sheet in step 1 to get the link";
  const warn = $("#shareWarn");
  warn.hidden = !isAdmin() || !(st === "private" || st === "missing");
  if (st === "missing") {
    $("#shareWarnTitle").textContent = "That sheet doesn’t exist";
    $("#shareWarnText").textContent = "Google can’t find a sheet at that link. It may have been deleted. Copy the link again from the sheet’s Share button and paste it above.";
  } else {
    $("#shareWarnTitle").textContent = "This sheet isn’t shared yet";
    $("#shareWarnText").textContent = "Students can’t copy it, so they’ll see “You need access”. In your own account, open the sheet and:";
  }
  warn.querySelector("ol").hidden = st === "missing";
}

async function copyConnector(e) {
  const btn = e.currentTarget;
  try {
    let text = await (await fetch("connector.gs", { cache: "no-store" })).text();
    text = text.split("__SERVER_URL__").join(state.serverUrl).split("__INGEST_TOKEN__").join(state.ingestToken);
    await copy(btn, text);
  } catch (err) { toast(err.message); }
}

async function saveTemplate() {
  try {
    await saveSettings({ templateUrl: $("#templateUrl").value.trim() });
    $("#templateUrl").value = state.settings.templateUrl;
    const st = state.templateStatus;
    if (st === "shared") hint("templateHint", "Saved and shared correctly. Use the link in step 2 for each student.");
    else if (st === "private" || st === "missing") hint("templateHint", "Saved, but students can’t use it yet. See below.", true);
    else hint("templateHint", "Saved. Couldn’t confirm the sharing setting with Google; make sure it’s “Anyone with the link”.");
  } catch (err) { hint("templateHint", err.message, true); }
}

async function saveSettings(patch) {
  const d = await api("/api/settings", { method: "POST", body: patch });
  state.settings = d.settings;
  if ("templateStatus" in d) state.templateStatus = d.templateStatus;
  $("#keepDays").value = d.settings.keepDays;
  renderSteps();
}

async function recheck(hintId) {
  let after = "", checked = 0;
  for (let i = 0; i < 200; i++) {
    const d = await api("/api/settings", { method: "POST", body: { reclassify: true, after } });
    checked += d.checked; after = d.after;
    if (d.done) break;
  }
  hint(hintId, `Saved. Re-checked ${checked} mail${checked === 1 ? "" : "s"}.`);
}

// ---------- helpers ----------
function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return "1 min";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}
async function copy(btn, text) {
  const label = btn.textContent;
  try { await navigator.clipboard.writeText(text); btn.textContent = "Copied"; }
  catch (_) { btn.textContent = "Couldn’t copy"; }
  setTimeout(() => { btn.textContent = label; }, 1600);
}
function hint(id, msg, isErr) {
  const e = $("#" + id);
  e.textContent = msg;
  e.classList.toggle("err", !!isErr);
  e.classList.toggle("ok", !isErr && !!msg);
}
let toastT;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2400);
}
