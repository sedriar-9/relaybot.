// The extension asks for everything that changed since its cursor.
// GET ?cursor=<seq>&limit=<n>  →  { items, cursor, more, accounts, settings }
import { handle, allow, int } from "../lib/http.js";
import { q, getSettings } from "../lib/db.js";
import { requireUser, scopeSql } from "../lib/auth.js";
import { DAY } from "../lib/mail.js";

// Rows changed in the last few seconds are held back until the next sync, so a
// write that is still committing can't be skipped by the cursor.
const SETTLE_MS = 3000;

export default handle(async req => {
  allow(req, "GET");
  const me = await requireUser(req);
  const cursor = int(req.query.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = int(req.query.limit, 400, 1, 1000);
  const now = Date.now();
  const settings = await getSettings();

  const params = [cursor, now - settings.keepDays * DAY, now - SETTLE_MS, limit];
  const scope = scopeSql(me, params);
  const rows = await q(
    `SELECT m.id, m.account, m.msg_id, m.thread_id, m.ts, m.from_name, m.from_email, m.subject, m.snippet,
            m.spam, m.priority, m.reasons, m.country, m.finance, m.flagged, m.read, m.handled, m.seq,
            m.handled_by, m.handled_at,
            (m.body <> '') AS has_body
       FROM mail m JOIN accounts a ON a.email = m.account
      WHERE a.enabled AND m.seq > $1 AND m.ts >= $2 AND m.changed < $3 AND ${scope}
      ORDER BY m.seq
      LIMIT $4`,
    params
  );
  const aParams = [];
  const accounts = await q(
    `SELECT a.email, a.name, a.auto_name, a.country, a.enabled, a.last_sync, a.mail_count, a.owner_id, a.team_id,
            u.name AS owner_name, t.name AS team_name
       FROM accounts a LEFT JOIN users u ON u.id = a.owner_id LEFT JOIN teams t ON t.id = a.team_id
      WHERE ${scopeSql(me, aParams)} ORDER BY a.email`,
    aParams
  );

  return {
    items: rows.map(r => ({ ...r, ts: Number(r.ts), seq: Number(r.seq), handled_at: r.handled_at ? Number(r.handled_at) : null })),
    cursor: rows.length ? Number(rows[rows.length - 1].seq) : cursor,
    more: rows.length === limit,
    accounts: accounts.map(a => ({ ...a, last_sync: a.last_sync ? Number(a.last_sync) : null })),
    settings: { keepDays: settings.keepDays },
    me: { id: me.id, name: me.name, role: me.role, team_id: me.team_id, owner: !!me.owner },
    now,
  };
});
