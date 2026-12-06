// GET ?id=<mail id>: the full text of one mail (loaded when you open it).
// POST { id, read?, handled? }: save your read / handled ticks.
import { handle, allow, body, str, HttpError } from "../lib/http.js";
import { q } from "../lib/db.js";
import { requireUser, scopeSql } from "../lib/auth.js";

export default handle(async req => {
  allow(req, "GET", "POST");
  const me = await requireUser(req);

  if (req.method === "GET") {
    const params = [str(req.query.id, 400)];
    const rows = await q(
      `SELECT m.body, m.to_raw FROM mail m JOIN accounts a ON a.email = m.account WHERE m.id = $1 AND ${scopeSql(me, params)}`,
      params
    );
    if (!rows.length) throw new HttpError(404, "This mail is no longer on the server.");
    return { body: rows[0].body, to: rows[0].to_raw };
  }

  const b = body(req);
  const params = [str(b.id, 400), Date.now()];
  const sets = [];
  for (const k of ["read", "handled"]) {
    if (typeof b[k] === "boolean") { params.push(b[k]); sets.push(`${k} = $${params.length}`); }
  }
  if (!sets.length) throw new HttpError(400, "Nothing to change.");
  if (typeof b.handled === "boolean") {
    params.push(b.handled ? (me.name || me.email || "Owner") : "");
    sets.push(`handled_by = $${params.length}`, `handled_at = ${b.handled ? "$2" : "NULL"}`);
  }
  const scope = scopeSql(me, params);
  const rows = await q(
    `UPDATE mail m SET ${sets.join(", ")}, seq = nextval('mail_seq'), changed = $2
       FROM accounts a WHERE a.email = m.account AND m.id = $1 AND ${scope} RETURNING m.id`,
    params
  );
  if (!rows.length) throw new HttpError(404, "This mail is no longer on the server.");
  return {};
});
