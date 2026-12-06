// Student connectors (Google Apps Script) send new mail here every 15 minutes.
// POST { token, account, items: [{ id, threadId, date, from, to, subject, snippet, body, unread, spam }] }
import { handle, allow, body, str, isEmail, HttpError } from "../lib/http.js";
import { q, getKv, setKv, getSettings } from "../lib/db.js";
import { safeEqual } from "../lib/auth.js";
import { classifyMail, rulesFrom, splitAddress, nameFromTo, DAY } from "../lib/mail.js";

const COLS = ["id", "account", "msg_id", "thread_id", "ts", "from_name", "from_email", "to_raw", "subject", "snippet",
  "body", "unread", "spam", "priority", "reasons", "country", "finance", "flagged", "read", "received", "changed"];

export default handle(async req => {
  allow(req, "POST", "GET");
  if (req.method === "GET") return { service: "relaybot." };

  const b = body(req);
  if (!safeEqual(b.token || "", (await getKv("ingestToken")) || "")) throw new HttpError(401, "bad token");
  const account = str(b.account, 254).trim().toLowerCase();
  if (!isEmail(account)) throw new HttpError(400, "missing account");

  const now = Date.now();
  const settings = await getSettings();
  const cutoff = now - settings.keepDays * DAY;
  const sent = (Array.isArray(b.items) ? b.items : []).slice(0, 100).filter(m => m && m.id);
  const items = sent.filter(m => Number(m.date) >= cutoff);
  const skipped = sent.length - items.length; // older than the keep window

  const [acc] = await q(
    `INSERT INTO accounts (email, created, updated, last_sync) VALUES ($1, $2, $2, $2)
     ON CONFLICT (email) DO UPDATE SET last_sync = $2
     RETURNING email, name, auto_name, enabled, owner_id, team_id`,
    [account, now]
  );

  // The connect code typed in the connector says who connected this student.
  // Nobody looks after them yet: they become that person's student.
  // Someone else already does: the person who connected them gets shared access.
  let connectedBy = null;
  const code = String(b.ref || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code) {
    const [u] = await q("SELECT id, name, team_id FROM users WHERE replace(connect_code, '-', '') = $1 AND active", [code]);
    if (u) {
      connectedBy = u.name || "you";
      if (acc.owner_id == null) {
        await q("UPDATE accounts SET owner_id = $2, team_id = COALESCE($3, team_id), updated = $4 WHERE email = $1 AND owner_id IS NULL", [account, u.id, u.team_id, now]);
      } else if (acc.owner_id !== u.id) {
        await q("INSERT INTO account_shares (account, user_id, created) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [account, u.id, now]);
      }
    }
  }

  // Learn the student's name from how mail is addressed to them.
  if (!acc.name && !acc.auto_name) {
    const found = items.map(m => nameFromTo(m.to, account)).find(Boolean);
    if (found) await q("UPDATE accounts SET auto_name = $2, updated = $3 WHERE email = $1", [account, str(found, 80), now]);
  }

  let stored = 0;
  if (items.length) {
    const rules = rulesFrom(settings);
    const params = [];
    const rows = items.map(m => {
      const from = splitAddress(m.from);
      const row = {
        id: `${account}:${str(m.id, 64)}`, account, msg_id: str(m.id, 64), thread_id: str(m.threadId, 64),
        ts: Number(m.date), from_name: str(from.name, 200), from_email: str(from.email, 254), to_raw: str(m.to, 1000),
        subject: str(m.subject, 1000) || "(no subject)", snippet: str(m.snippet, 500), body: str(m.body, 20000),
        unread: !!m.unread, spam: !!m.spam,
      };
      const cls = classifyMail(row, rules, settings);
      Object.assign(row, cls, { reasons: JSON.stringify(cls.reasons), read: !row.unread, received: now, changed: now });
      return `(${COLS.map(c => { params.push(row[c]); return `$${params.length}`; }).join(", ")})`;
    });
    const inserted = await q(
      `INSERT INTO mail (${COLS.join(", ")}) VALUES ${rows.join(", ")} ON CONFLICT (id) DO NOTHING RETURNING id`,
      params
    );
    stored = inserted.length;
    if (stored) await q("UPDATE accounts SET mail_count = mail_count + $2 WHERE email = $1", [account, stored]);
  }

  // Now and then, drop mail older than the keep window.
  if (Math.random() < 0.05) await q("DELETE FROM mail WHERE ts < $1", [cutoff]);

  // Shown on the dashboard's Connect page, so you can see connectors reaching this server.
  await setKv("lastIngest", { account, at: now, received: sent.length, stored, skipped });

  return { service: "relaybot.", stored, skipped, keepDays: settings.keepDays, enabled: acc.enabled, connectedBy, badCode: !!code && !connectedBy };
});
