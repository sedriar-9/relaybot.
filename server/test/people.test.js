// People, teams and who-sees-what, against a real local Postgres.
//   TEST_DATABASE_URL=postgres://relay:relay@localhost/relaybot node test/people.test.js
import assert from "node:assert/strict";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DB = process.env.TEST_DATABASE_URL;
if (!DB || !/localhost|127\.0\.0\.1/.test(DB)) { console.error("Set TEST_DATABASE_URL to a LOCAL Postgres (it gets wiped)."); process.exit(1); }
const OWNER_PW = "owner-password-123";

const admin = new pg.Client({ connectionString: DB });
await admin.connect();
await admin.query("DROP TABLE IF EXISTS account_shares, mail, accounts, users, teams, kv; DROP SEQUENCE IF EXISTS mail_seq;");

const PORT = 4000 + Math.floor(Math.random() * 90);
const server = spawn(process.execPath, [path.join(root, "dev.js")], { env: { ...process.env, DATABASE_URL: DB, ADMIN_PASSWORD: OWNER_PW, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
process.on("exit", () => server.kill());
process.on("uncaughtException", err => { console.error(err); process.exit(1); });
await new Promise((resolve, reject) => {
  server.stdout.on("data", d => { if (/server on/.test(String(d))) resolve(); });
  server.on("exit", c => reject(new Error("server exited " + c)));
});
const BASE = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = name => { passed++; console.log("  ✓", name); };

async function api(p, { method = "GET", body, token } = {}) {
  const r = await fetch(BASE + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}
const post = (p, token, body) => api(p, { method: "POST", token, body });
async function signIn(email, password) {
  const r = await post("/api/login", null, { email, password });
  assert.equal(r.status, 200, `${email}: ${JSON.stringify(r.json)}`);
  return r.json.token;
}
async function sees(token) {
  await sleep(3100); // the server holds back changes for 3 s
  const r = await api("/api/sync", { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { students: r.json.accounts.map(a => a.email).sort(), mail: r.json.items.map(i => i.account).sort(), cursor: r.json.cursor, raw: r.json };
}

// ---- owner sets up teams and people ----
const OWN = await signIn("", OWNER_PW);
let r = await post("/api/users", OWN, { action: "team-create", name: "Italy" });
await post("/api/users", OWN, { action: "team-create", name: "UK" });
assert.equal((await post("/api/users", OWN, { action: "team-create", name: "Italy" })).status, 400);
r = await api("/api/users", { token: OWN });
const team = Object.fromEntries(r.json.teams.map(t => [t.name, t.id]));
ok("owner (ADMIN_PASSWORD, no email) creates teams; duplicate names refused");

const people = {};
for (const [key, email, name, role, t] of [
  ["ceo", "ceo@agency.com", "Sadia (CEO)", "admin", null],
  ["head", "head.it@agency.com", "Marco (Italy head)", "head", "Italy"],
  ["a", "a@agency.com", "Counselor A", "counselor", "Italy"],
  ["b", "b@agency.com", "Counselor B", "counselor", "Italy"],
  ["c", "c@agency.com", "Counselor C", "counselor", "UK"],
]) {
  r = await post("/api/users", OWN, { action: "create", email, name, role, teamId: t ? team[t] : null });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.match(r.json.password, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
  const u = r.json.users.find(x => x.email === email);
  people[key] = { ...u, password: r.json.password };
}
assert.equal((await post("/api/users", OWN, { action: "create", email: "a@agency.com", name: "dup" })).status, 400);
ok("owner adds a CEO, an Italy head, counselors A+B (Italy) and C (UK), each with a one-time password");

const T = {};
for (const k of Object.keys(people)) T[k] = await signIn(people[k].email, people[k].password);
assert.equal((await post("/api/login", null, { email: "a@agency.com", password: "wrong-password" })).status, 401);
assert.equal((await post("/api/login", null, { email: "nobody@agency.com", password: "x" })).status, 401);
r = await api("/api/login", { token: T.head });
assert.equal(r.json.user.role, "head"); assert.equal(r.json.user.team.name, "Italy");
ok("everyone signs in with email + password; wrong ones refused; head knows their team");

// ---- students arrive from connectors ----
const ingest = (await api("/api/settings", { token: OWN })).json.ingestToken;
const now = Date.now();
const students = ["s1@gmail.com", "s2@gmail.com", "s3@gmail.com", "s4@gmail.com", "s5@gmail.com"];
for (const [i, s] of students.entries()) {
  r = await post("/api/ingest", null, { token: ingest, account: s, items: [{ id: `m${i}`, date: now - i * 60000, from: "Uni <x@uni.it>", subject: `Offer letter ${i}`, body: "Your offer letter", unread: true }] });
  assert.equal(r.status, 200);
}
assert.equal((await api("/api/settings", { token: T.a })).json.ingestToken, undefined);
ok("connector secret is only shown to admins");

// ---- assign: s1,s2 → A; s3 → B; s4 → C; s5 unassigned ----
await post("/api/accounts", OWN, { action: "assign", emails: ["s1@gmail.com", "s2@gmail.com"], ownerId: people.a.id });
await post("/api/accounts", OWN, { action: "assign", emails: ["s3@gmail.com"], ownerId: people.b.id });
r = await post("/api/accounts", T.ceo, { action: "assign", emails: ["s4@gmail.com"], ownerId: people.c.id });
assert.equal(r.status, 200);
const acc = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(acc["s1@gmail.com"].team_name, "Italy"); assert.equal(acc["s1@gmail.com"].owner_name, "Counselor A");
assert.equal(acc["s4@gmail.com"].team_name, "UK"); assert.equal(acc["s5@gmail.com"].owner_id, null);
ok("admins assign students; a student joins their counselor’s team");

// ---- who sees what ----
let v = await sees(T.a);
assert.deepEqual(v.students, ["s1@gmail.com", "s2@gmail.com"]); assert.deepEqual(v.mail, ["s1@gmail.com", "s2@gmail.com"]);
const aCursor = v.cursor;
assert.deepEqual((await sees(T.b)).students, ["s3@gmail.com"]);
assert.deepEqual((await sees(T.c)).students, ["s4@gmail.com"]);
v = await sees(T.head);
assert.deepEqual(v.students, ["s1@gmail.com", "s2@gmail.com", "s3@gmail.com"]);
assert.deepEqual((await sees(T.ceo)).students, students);
assert.deepEqual((await sees(OWN)).students, students);
ok("counselor A sees only A’s 2 · B sees 1 · C sees 1 · Italy head sees Italy’s 3 · CEO and owner see all 5");

// ---- counselors can't reach other students ----
assert.equal((await api("/api/mail?id=" + encodeURIComponent("s3@gmail.com:m2"), { token: T.a })).status, 404);
assert.equal((await post("/api/mail", T.a, { id: "s3@gmail.com:m2", handled: true })).status, 404);
assert.equal((await api("/api/mail?id=" + encodeURIComponent("s1@gmail.com:m0"), { token: T.a })).status, 200);
assert.equal((await post("/api/mail", T.a, { id: "s1@gmail.com:m0", handled: true })).status, 200);
assert.equal((await post("/api/accounts", T.a, { action: "update", email: "s1@gmail.com", enabled: false })).status, 403);
assert.equal((await api("/api/users", { token: T.a })).status, 403);
assert.equal((await post("/api/settings", T.a, { keepDays: 3 })).status, 403);
ok("counselor can read + tick own mail only; can’t open others’ mail, change students, see people or settings");

v = await sees(T.head);
assert.equal(v.raw.items.find(i => i.id === "s1@gmail.com:m0").handled, true);
ok("ticks are shared: the head sees A’s ‘handled’ tick");

// ---- head manages their own team only ----
assert.equal((await post("/api/accounts", T.head, { action: "update", email: "s4@gmail.com", enabled: false })).status, 404);
assert.equal((await post("/api/accounts", T.head, { action: "assign", emails: ["s1@gmail.com"], ownerId: people.c.id })).status, 403);
assert.equal((await post("/api/users", T.head, { action: "create", email: "x@agency.com", role: "admin" })).status, 403);
r = await api("/api/users", { token: T.head });
assert.deepEqual(r.json.users.map(u => u.email).sort(), ["a@agency.com", "b@agency.com", "head.it@agency.com"]);
assert.deepEqual(r.json.teams.map(t => t.name), ["Italy"]);
ok("head can’t touch UK students, can’t hand Italy students to UK, can’t create logins; sees only their team");

r = await post("/api/accounts", T.head, { action: "assign", emails: ["s1@gmail.com"], ownerId: people.b.id });
assert.equal(r.status, 200);
v = await sees(T.a);
assert.deepEqual(v.students, ["s2@gmail.com"]);
const bView = await api(`/api/sync?cursor=0`, { token: T.b });
assert.ok(bView.json.accounts.some(a => a.email === "s1@gmail.com"));
r = await api(`/api/sync?cursor=${aCursor}`, { token: T.b });
assert.ok(r.json.items.some(i => i.account === "s1@gmail.com"), "B receives s1’s older mail after the handover");
ok("head moves s1 from A to B: A stops seeing it, B receives its existing mail");

r = await post("/api/accounts", T.head, { action: "update", email: "s3@gmail.com", enabled: false });
assert.equal(r.status, 200);
assert.deepEqual((await sees(T.b)).mail, ["s1@gmail.com"]);
ok("head turns a student off for the team");

// ---- connect codes: whoever connects a student gets them ----
const codeA = (await api("/api/settings", { token: T.a })).json.connectCode;
const codeC = (await api("/api/settings", { token: T.c })).json.connectCode;
assert.match(codeA, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.notEqual(codeA, codeC);
assert.equal((await api("/api/settings", { token: OWN })).json.connectCode, "");
r = await post("/api/ingest", null, { token: ingest, account: "new1@gmail.com", ref: codeA.toLowerCase().replace("-", " "), items: [{ id: "x1", date: now, from: "Uni <a@b.it>", subject: "Offer letter", body: "offer letter" }] });
assert.equal(r.json.connectedBy, "Counselor A"); assert.equal(r.json.badCode, false);
let all = Object.fromEntries((await api("/api/accounts", { token: OWN })).json.accounts.map(a => [a.email, a]));
assert.equal(all["new1@gmail.com"].owner_id, people.a.id); assert.equal(all["new1@gmail.com"].team_name, "Italy");
ok("a counselor connects a new student with their code (any spacing/case): it’s added to them and their team");

r = await post("/api/ingest", null, { token: ingest, account: "s3@gmail.com", ref: codeA, items: [] });
assert.equal(r.json.connectedBy, "Counselor A");
all = Object.fromEntries((await api("/api/accounts", { token: OWN })).json.accounts.map(a => [a.email, a]));
assert.equal(all["s3@gmail.com"].owner_id, people.b.id, "B keeps the student");
assert.deepEqual(all["s3@gmail.com"].shared_with.map(x => x.name), ["Counselor A"]);
assert.ok((await api("/api/accounts", { token: T.a })).json.accounts.some(a => a.email === "s3@gmail.com"));
ok("connecting a student who already belongs to B gives A shared access (B keeps them)");

r = await post("/api/ingest", null, { token: ingest, account: "new2@gmail.com", ref: "ZZZZ-ZZZZ", items: [] });
assert.equal(r.json.badCode, true); assert.equal(r.json.connectedBy, null);
ok("an unknown connect code is reported back to the connector, student stays unassigned");

// ---- sharing between colleagues ----
assert.equal((await post("/api/accounts", T.c, { action: "share", email: "s1@gmail.com", userId: people.c.id })).status, 404);
r = await post("/api/accounts", T.b, { action: "share", email: "s1@gmail.com", userId: people.c.id });
assert.equal(r.status, 200, JSON.stringify(r.json));
let cView = await sees(T.c);
assert.ok(cView.students.includes("s1@gmail.com")); assert.ok(cView.mail.includes("s1@gmail.com"), "C receives s1’s existing mail");
assert.equal((await post("/api/accounts", T.c, { action: "update", email: "s1@gmail.com", name: "hijack" })).status, 404);
assert.equal((await post("/api/mail", T.c, { id: "s1@gmail.com:m0", read: true })).status, 200);
ok("B shares their student with C (another team): C sees the student and their mail, can read + tick, can’t rename");
await post("/api/accounts", T.b, { action: "unshare", email: "s1@gmail.com", userId: people.c.id });
assert.ok(!(await sees(T.c)).students.includes("s1@gmail.com"));
ok("B stops sharing: C loses access");

// ---- counselors add and rename their own students ----
r = await post("/api/accounts", T.b, { action: "import", students: [{ email: "b1@gmail.com", name: "Bee One", country: "Italy", counselor: "c@agency.com" }, { email: "s2@gmail.com", name: "Steal" }, { email: "new2@gmail.com", name: "Claimed" }] });
const bi = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(bi["b1@gmail.com"].owner_id, people.b.id, "the counselor column is ignored for counselors");
assert.equal(bi["new2@gmail.com"].owner_id, people.b.id, "an unassigned student can be claimed");
assert.deepEqual(r.json.alreadyTaken, ["s2@gmail.com"]);
assert.equal((await post("/api/accounts", T.b, { action: "update", email: "b1@gmail.com", name: "Bee 1" })).status, 200);
assert.equal((await post("/api/accounts", T.b, { action: "update", email: "b1@gmail.com", enabled: false })).status, 403);
ok("counselors add students (assigned to themselves), claim unassigned ones, rename their own; can’t take others’ or switch students off");

// ---- who handled it ----
await post("/api/mail", T.b, { id: "s1@gmail.com:m0", handled: false });
await post("/api/mail", T.b, { id: "s1@gmail.com:m0", handled: true });
let hv = (await sees(T.head)).raw.items.find(i => i.id === "s1@gmail.com:m0");
assert.equal(hv.handled_by, "Counselor B"); assert.ok(hv.handled_at > now);
await post("/api/mail", T.head, { id: "s1@gmail.com:m0", handled: false });
hv = (await sees(T.head)).raw.items.find(i => i.id === "s1@gmail.com:m0");
assert.equal(hv.handled_by, ""); assert.equal(hv.handled_at, null);
ok("the inbox shows who marked a mail handled and when; un-ticking clears it");

// ---- import with a counselor column ----
r = await post("/api/accounts", OWN, { action: "import", students: [
  { email: "s6@gmail.com", name: "Six", country: "Italy", counselor: "a@agency.com" },
  { email: "s7@gmail.com", name: "Seven", country: "UK", counselor: "Counselor C" },
  { email: "s8@gmail.com", name: "Eight", country: "", counselor: "ghost@agency.com" },
] });
const imp = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(imp["s6@gmail.com"].owner_id, people.a.id); assert.equal(imp["s6@gmail.com"].team_name, "Italy");
assert.equal(imp["s7@gmail.com"].owner_id, people.c.id);
assert.equal(imp["s8@gmail.com"].owner_id, null); assert.deepEqual(r.json.unknownCounselors, ["ghost@agency.com"]);
r = await post("/api/accounts", T.head, { action: "import", students: [{ email: "s9@gmail.com", name: "Nine" }, { email: "s4@gmail.com", name: "Hijack" }] });
const hi = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(hi["s9@gmail.com"].team_name, "Italy");
assert.ok(!hi["s4@gmail.com"]);
assert.equal((await api("/api/accounts", { token: OWN })).json.accounts.find(a => a.email === "s4@gmail.com").name, "");
ok("import with counselor (email or name) assigns + sets team; unknown counselors reported; head imports land in their team and can’t rename UK students");

// ---- counselor moves team: their students follow ----
await post("/api/users", OWN, { action: "update", id: people.a.id, teamId: team.UK });
r = await api("/api/accounts", { token: T.head });
assert.ok(!r.json.accounts.some(a => a.email === "s2@gmail.com" || a.email === "s6@gmail.com" || a.email === "new1@gmail.com"));
r = await api("/api/accounts", { token: OWN });
assert.equal(r.json.accounts.find(a => a.email === "s2@gmail.com").team_name, "UK");
ok("moving counselor A to UK takes their students with them (Italy head no longer sees them)");

// ---- passwords + deactivation ----
r = await post("/api/users", T.c, { action: "my-password", current: people.c.password, next: "short" });
assert.equal(r.status, 400);
r = await post("/api/users", T.c, { action: "my-password", current: people.c.password, next: "a-much-longer-password" });
assert.equal(r.status, 200);
await signIn("c@agency.com", "a-much-longer-password");
ok("anyone can change their own password (10+ characters)");

r = await post("/api/users", OWN, { action: "reset", id: people.b.id });
assert.equal((await api("/api/sync", { token: T.b })).status, 401);
await signIn("b@agency.com", r.json.password);
ok("admin resets B’s password: B’s old sessions stop working, the new password works");

await post("/api/users", OWN, { action: "update", id: people.a.id, active: false });
assert.equal((await api("/api/sync", { token: T.a })).status, 401);
assert.equal((await post("/api/login", null, { email: "a@agency.com", password: people.a.password })).status, 401);
ok("deactivating A signs them out everywhere and blocks sign-in");

assert.equal((await post("/api/users", T.ceo, { action: "update", id: people.ceo.id, role: "counselor" })).status, 400);
assert.equal((await post("/api/users", T.ceo, { action: "update", id: people.ceo.id, active: false })).status, 400);
ok("admins can’t demote or deactivate themselves");

await post("/api/users", OWN, { action: "remove", id: people.c.id });
r = await api("/api/accounts", { token: OWN });
const s4 = r.json.accounts.find(a => a.email === "s4@gmail.com");
assert.equal(s4.owner_id, null); assert.equal(s4.team_name, "UK");
ok("removing C keeps their students, unassigned, in the UK team");

await post("/api/users", OWN, { action: "team-remove", id: team.UK });
r = await api("/api/accounts", { token: OWN });
assert.equal(r.json.accounts.find(a => a.email === "s4@gmail.com").team_id, null);
ok("removing a team keeps its students (no team)");

// ---- old single-password sessions keep working ----
const secret = crypto.createHash("sha256").update(`relaybot.v1||${OWNER_PW}`).digest();
const payload = `v1.${Date.now()}`;
const v1 = `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("base64url")}`;
assert.equal((await api("/api/sync", { token: v1 })).status, 200);
ok("extensions signed in before this update keep working as the owner");

await admin.end();
console.log(`\n${passed} checks passed`);
process.exit(0);
