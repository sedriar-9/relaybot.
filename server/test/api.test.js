// End-to-end test of the relaybot. server against a real local Postgres.
// Runs the real connector.gs (with Google's services faked) posting over HTTP.
//   TEST_DATABASE_URL=postgres://relay:relay@localhost/relaybot node test/api.test.js
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DB = process.env.TEST_DATABASE_URL;
if (!DB || !/localhost|127\.0\.0\.1/.test(DB)) {
  console.error("Set TEST_DATABASE_URL to a LOCAL Postgres (it gets wiped).");
  process.exit(1);
}
process.env.DATABASE_URL = DB;
process.env.ADMIN_PASSWORD = "correct horse battery staple";

// fresh database
const admin = new pg.Client({ connectionString: DB });
await admin.connect();
await admin.query("DROP TABLE IF EXISTS account_shares, mail, accounts, users, teams, kv; DROP SEQUENCE IF EXISTS mail_seq;");
await admin.end();

// The server runs in its own process: the connector's HTTP calls are synchronous
// (like Apps Script's UrlFetchApp) and would otherwise block it.
const PORT = 3900 + Math.floor(Math.random() * 90);
const server = spawn(process.execPath, [path.join(root, "dev.js")], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve, reject) => {
  server.stdout.on("data", d => { if (/relaybot\. server on/.test(String(d))) resolve(); });
  server.on("exit", code => reject(new Error("server exited " + code)));
});
const BASE = `http://localhost:${PORT}`;
// Never leave the server running, even when a check fails.
process.on("exit", () => server.kill());
process.on("uncaughtException", err => { console.error(err); process.exit(1); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log("  ✓", name); };

async function api(p, { method = "GET", body, token } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, cookie: r.headers.get("set-cookie"), json: await r.json() };
}

// ---- auth ----
let r = await api("/api/login", { method: "POST", body: { password: "nope" } });
assert.equal(r.status, 401); assert.equal(r.json.ok, false);
ok("wrong password is refused");
r = await api("/api/login", { method: "POST", body: { password: "correct horse battery staple" } });
assert.equal(r.status, 200); assert.match(r.json.token, /^v2\.0\./); assert.match(r.cookie, /rb_session=.*HttpOnly/);
const T = r.json.token;
ok("right password signs in (token + HttpOnly cookie)");
assert.equal((await api("/api/sync")).status, 401);
assert.equal((await api("/api/sync", { token: T.slice(0, -2) + "xx" })).status, 401);
ok("API refuses missing or forged tokens");
assert.equal((await api("/api/login", { token: T })).json.signedIn, true);

// ---- settings / connect info ----
r = await api("/api/settings", { token: T });
const INGEST = r.json.ingestToken;
assert.ok(INGEST.length > 20); assert.equal(r.json.settings.keepDays, 10);
ok("settings: ingest token created, keep 10 days by default");

// ---- connector (real connector.gs, Google faked, HTTP via curl) ----
function student(email, mails, serverUrl = BASE) {
  const props = {}; const triggers = [];
  const sheet = { getRange: () => ({ setValues() {}, setValue() { return this; }, getValue: () => "x", setFontSize() { return this; }, setFontWeight() { return this; } }) };
  const ctx = {
    Date, JSON, Math, Number, String, Array,
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheets: () => [sheet] }), getActiveSheet: () => sheet,
      getUi: () => ({ alert() {}, ButtonSet: { OK: 1 }, createMenu: () => ({ addItem() { return this; }, addSeparator() { return this; }, addToUi() {} }) }) },
    LockService: { getUserLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    PropertiesService: { getUserProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; }, deleteAllProperties() {} }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => email }) },
    ScriptApp: { getProjectTriggers: () => triggers, deleteTrigger() {}, newTrigger: h => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => triggers.push(h) }) }) }) },
    GmailApp: { search: (query, start) => {
      if (start > 0) return [];
      const spam = query.startsWith("in:spam");
      return mails.filter(m => !!m.spam === spam).map(m => ({ getId: () => "t" + m.id, getMessages: () => [{
        getId: () => m.id, getDate: () => new Date(m.date), isDraft: () => false, getFrom: () => m.from,
        getTo: () => m.to || email, getSubject: () => m.subject, getPlainBody: () => m.body, isUnread: () => true }] }));
    } },
    UrlFetchApp: { fetch: (url, opt) => {
      const out = execFileSync("curl", ["-s", "-w", "\n%{http_code}", "-X", "POST", "-H", "Content-Type: application/json", "--data-binary", "@-", url], { input: opt.payload }).toString();
      const i = out.lastIndexOf("\n");
      return { getResponseCode: () => Number(out.slice(i + 1)), getContentText: () => out.slice(0, i) };
    } },
  };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(root, "public/connector.gs"), "utf8")
    .replace("__SERVER_URL__", serverUrl).replace("__INGEST_TOKEN__", INGEST);
  vm.runInContext(src, ctx);
  return { ctx, mails, triggers };
}

const now = Date.now(), H = 3600e3, D = 86400e3;
const rahul = student("rahul@gmail.com", [
  { id: "18fa01", date: now - 2 * H, from: "Università di Bologna <segreteria@unibo.it>", to: "Rahul Sharma <rahul@gmail.com>",
    subject: "Pre-enrolment confirmed", body: "Dear Rahul,\nyour pre-enrolment on Universitaly is confirmed. Download the summary." },
  { id: "18fa02", date: now - 3 * H, from: "Campus News <news@unibo.it>", subject: "In case you missed it", body: "Clubs, events and a principal's note." },
  { id: "18fa03", date: now - 20 * D, from: "Old <old@x.com>", subject: "Your offer letter", body: "Too old for a 10 day window" },
  { id: "18fa04", date: now - 1 * H, from: "Deals <promo@deals.example>", subject: "Refund available", body: "Claim your refund", spam: true },
]);
let res = rahul.ctx.sync();
assert.equal(res.ok, true, JSON.stringify(res));
const aditi = student("aditi@gmail.com", [
  { id: "18fb01", date: now - 5 * H, from: "University of Glasgow <admissions@gla.ac.uk>", subject: "Your CAS has been issued", body: "CAS number ABC123" },
]);
assert.equal(aditi.ctx.sync().ok, true);
ok("connector.gs posts mail to the server");
assert.equal(rahul.ctx.sync().sent, 0);
ok("re-running the connector sends no duplicates");
assert.equal((await api("/api/ingest", { method: "POST", body: { token: "wrong", account: "x@y.com", items: [] } })).status, 401);
ok("server refuses connectors with the wrong token");

// The connector reports what the server did, and names the server.
assert.equal(res.stored, 3); assert.equal(res.skipped, 1); assert.equal(res.keepDays, 10);
ok("connector learns 3 saved, 1 skipped as older than 10 days");

// A student whose mail is all older than the keep window still shows up.
const oldie = student("oldie@gmail.com", [
  { id: "18fc01", date: now - 15 * D, from: "x <x@uni.it>", subject: "Your offer letter", body: "offer letter" },
  { id: "18fc02", date: now - 25 * D, from: "y <y@uni.it>", subject: "Welcome", body: "hello" },
]);
res = oldie.ctx.sync();
assert.equal(res.ok, true); assert.equal(res.stored, 0); assert.equal(res.skipped, 2);
const li = (await api("/api/settings", { token: T })).json.lastIngest;
assert.equal(li.account, "oldie@gmail.com"); assert.equal(li.skipped, 2);
const oldAcc = (await api("/api/accounts", { token: T })).json.accounts.find(a => a.email === "oldie@gmail.com");
assert.ok(oldAcc && oldAcc.mail_count === 0 && oldAcc.last_sync);
ok("student with only old mail is listed (0 mails) and the dashboard sees the contact");
await api("/api/accounts", { method: "POST", token: T, body: { action: "remove", email: "oldie@gmail.com" } });

// A connector pointed at something that isn't a relaybot. server (like the old
// Google Sheet hub, which also answers {"ok":true}) must not report success.
const FAKE_PORT = PORT + 50;
const fake = spawn(process.execPath, ["-e", `require("http").createServer((q,r)=>{r.setHeader("Content-Type","application/json");r.end('{"ok":true,"stored":9}')}).listen(${FAKE_PORT},()=>console.log("up"))`], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise(r => fake.stdout.once("data", r));
const lost = student("lost@gmail.com", [{ id: "18fd01", date: now - H, from: "a <a@b.it>", subject: "Hi", body: "hi" }], `http://localhost:${FAKE_PORT}`);
res = lost.ctx.sync();
fake.kill();
assert.equal(res.ok, false); assert.match(res.error, /not a relaybot\. server/);
ok("connector pointed at a non-relaybot. address reports an error, not ‘sent’");

// ---- sync ----
await sleep(3200);
r = await api("/api/sync", { token: T });
let items = Object.fromEntries(r.json.items.map(i => [i.id, i]));
assert.equal(r.json.items.length, 4, "old mail outside 10 days is dropped");
const pre = items["rahul@gmail.com:18fa01"];
assert.equal(pre.priority, "high"); assert.equal(pre.country, "italy"); assert.deepEqual(pre.reasons, ["Universitaly", "Pre-enrolment"]);
assert.equal(pre.has_body, true); assert.equal(pre.body, undefined, "bodies are not in sync payloads");
assert.equal(items["rahul@gmail.com:18fa02"].flagged, false, "'case'/'principal' no longer trigger CAS/PAL");
assert.equal(items["rahul@gmail.com:18fa04"].priority, "medium"); assert.equal(items["rahul@gmail.com:18fa04"].reasons[0], "In spam folder");
assert.equal(items["aditi@gmail.com:18fb01"].country, "uk");
ok("sync returns classified mail (High/Italy/UK, spam capped, no false CAS)");
const acc = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(acc["rahul@gmail.com"].auto_name, "Rahul Sharma");
assert.equal(acc["rahul@gmail.com"].mail_count, 3);
ok("student name learned automatically from the To: line");
let cursor = r.json.cursor;
r = await api(`/api/sync?cursor=${cursor}`, { token: T });
assert.equal(r.json.items.length, 0);
ok("incremental sync: nothing new → nothing sent");

r = await api("/api/mail?id=" + encodeURIComponent("rahul@gmail.com:18fa01"), { token: T });
assert.match(r.json.body, /Universitaly is confirmed/);
ok("full body loads on demand");

// ---- flags ----
await api("/api/mail", { method: "POST", token: T, body: { id: "rahul@gmail.com:18fa01", handled: true } });
await sleep(3200);
r = await api(`/api/sync?cursor=${cursor}`, { token: T });
assert.equal(r.json.items.length, 1); assert.equal(r.json.items[0].handled, true);
cursor = r.json.cursor;
ok("handled tick is saved on the server and synced back");

// ---- students: import names, off/on, remove ----
r = await api("/api/accounts", { method: "POST", token: T, body: { action: "import", students: [
  { email: "aditi@gmail.com", name: "Aditi Rao", country: "United Kingdom" },
  { email: "kenji@gmail.com", name: "Kenji Watanabe", country: "japan" },
  { email: "not-an-email", name: "x" } ] } });
assert.equal(r.json.saved, 2);
const names = Object.fromEntries(r.json.accounts.map(a => [a.email, a]));
assert.equal(names["aditi@gmail.com"].name, "Aditi Rao"); assert.equal(names["aditi@gmail.com"].country, "uk");
assert.equal(names["kenji@gmail.com"].last_sync, null);
ok("import students: names + countries, waiting students listed, bad lines skipped");

await api("/api/accounts", { method: "POST", token: T, body: { action: "update", email: "aditi@gmail.com", enabled: false } });
aditi.mails.push({ id: "18fb02", date: Date.now(), from: "UKVI <noreply@ukvi.gov.uk>", subject: "Visa granted", body: "Your visa has been granted." });
assert.equal(aditi.ctx.sync().ok, true);
await sleep(3200);
r = await api(`/api/sync?cursor=${cursor}`, { token: T });
assert.equal(r.json.items.length, 0, "turned-off student's mail is not sent");
assert.equal(r.json.accounts.find(a => a.email === "aditi@gmail.com").enabled, false);
ok("turning a student off hides their mail");
await api("/api/accounts", { method: "POST", token: T, body: { action: "update", email: "aditi@gmail.com", enabled: true } });
await sleep(3200);
r = await api(`/api/sync?cursor=${cursor}`, { token: T });
assert.deepEqual(r.json.items.map(i => i.subject).sort(), ["Visa granted", "Your CAS has been issued"]);
cursor = r.json.cursor;
ok("turning them back on brings everything back, including mail that arrived while off");

await api("/api/accounts", { method: "POST", token: T, body: { action: "remove", email: "kenji@gmail.com" } });
r = await api("/api/accounts", { token: T });
assert.ok(!r.json.accounts.some(a => a.email === "kenji@gmail.com"));
ok("remove deletes a student");

// ---- settings: keep days, keywords, reclassify ----
r = await api("/api/settings", { method: "POST", token: T, body: { keepDays: 30, customRules: [{ phrase: "clubs", weight: 8, reason: "Clubs" }], templateUrl: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0" } });
assert.equal(r.json.settings.keepDays, 30);
assert.equal(r.json.settings.templateUrl, "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit");
let after = "", checked = 0;
for (;;) { const x = await api("/api/settings", { method: "POST", token: T, body: { reclassify: true, after } }); checked += x.json.checked; after = x.json.after; if (x.json.done) break; }
await sleep(3200);
r = await api(`/api/sync?cursor=${cursor}`, { token: T });
const news = r.json.items.find(i => i.id === "rahul@gmail.com:18fa02");
assert.equal(news.priority, "high"); assert.deepEqual(news.reasons, ["Clubs"]);
ok(`new keyword + re-check (${checked} mails) updates priorities`);
assert.equal((await api("/api/settings", { method: "POST", token: T, body: { templateUrl: "https://example.com" } })).status, 400);
ok("bad connector-sheet link is rejected");

// ---- sign out ----
r = await api("/api/login", { method: "DELETE", token: T });
assert.match(r.cookie, /Max-Age=0/);
ok("sign out clears the cookie");

server.kill();
console.log(`\n${passed} checks passed`);
