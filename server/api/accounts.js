// Students.  GET: the students you can see.   POST { action, ... }:
//   update  { email, name?, country?, enabled? }        rename, set country, turn on/off
//   assign  { emails: [...], ownerId?, teamId? }        give students to a counselor or team
//   remove  { email }                                    delete the student and their mail
//   import  { students: [{ email, name, country, counselor }] }  add or update many at once
// Admins can do everything. Team heads can do it for their own team.
// Counselors only see their own students and can't change them.
import { handle, allow, body, str, isEmail, HttpError } from "../lib/http.js";
import { q } from "../lib/db.js";
import { requireUser, requireRole, scopeSql, canManage } from "../lib/auth.js";
import { normaliseCountry, resend } from "../lib/mail.js";

export default handle(async req => {
  allow(req, "GET", "POST");
  const me = await requireUser(req);
  if (req.method === "GET") return { accounts: await list(me) };

  requireRole(me, "admin", "head");
  const b = body(req);
  const now = Date.now();

  if (b.action === "update") {
    const acc = await one(me, b.email);
    const sets = [];
    const params = [acc.email];
    if (typeof b.name === "string") { params.push(str(b.name, 80).trim()); sets.push(`name = $${params.length}`); }
    if (typeof b.country === "string") { params.push(b.country ? normaliseCountry(b.country) : ""); sets.push(`country = $${params.length}`); }
    if (typeof b.enabled === "boolean") { params.push(b.enabled); sets.push(`enabled = $${params.length}`); }
    if (!sets.length) throw new HttpError(400, "Nothing to change.");
    params.push(now);
    await q(`UPDATE accounts SET ${sets.join(", ")}, updated = $${params.length} WHERE email = $1`, params);
    // Turning a student back on: resend their mail to everyone who can see it.
    if (b.enabled === true && !acc.enabled) await resend([acc.email], now);
    return { accounts: await list(me) };
  }

  if (b.action === "assign") {
    const emails = (Array.isArray(b.emails) ? b.emails : [b.email]).map(e => String(e || "").toLowerCase()).filter(Boolean).slice(0, 2000);
    if (!emails.length) throw new HttpError(400, "Choose at least one student.");
    for (const e of emails) await one(me, e); // every student must be yours to manage
    const { ownerId, teamId } = await target(me, b.ownerId, b.teamId);
    await q("UPDATE accounts SET owner_id = $2, team_id = $3, updated = $4 WHERE email = ANY($1)", [emails, ownerId, teamId, now]);
    await resend(emails, now);
    return { assigned: emails.length, accounts: await list(me) };
  }

  if (b.action === "remove") {
    const acc = await one(me, b.email);
    await q("DELETE FROM accounts WHERE email = $1", [acc.email]);
    return { accounts: await list(me) };
  }

  if (b.action === "import") {
    const students = (Array.isArray(b.students) ? b.students : []).slice(0, 2000);
    const people = await q("SELECT id, email, lower(name) AS lname, team_id, active FROM users");
    let saved = 0;
    const unknown = new Set();
    for (const s of students) {
      const email = String(s.email || "").trim().toLowerCase();
      if (!isEmail(email)) continue;
      const name = str(s.name, 80).trim();
      const country = s.country ? normaliseCountry(s.country) : "";
      // Counselor column: their email or their name.
      let ownerId = null, teamId = me.role === "head" ? me.team_id : null;
      const c = String(s.counselor || "").trim().toLowerCase();
      if (c) {
        const u = people.find(p => p.active && (p.email === c || p.lname === c));
        if (!u) unknown.add(s.counselor);
        else if (me.role === "head" && u.team_id !== me.team_id && u.id !== me.id) unknown.add(s.counselor);
        else { ownerId = u.id; teamId = u.team_id ?? teamId; }
      }
      const [existing] = await q("SELECT email, team_id FROM accounts WHERE email = $1", [email]);
      if (existing && !canManage(me, existing)) continue; // a head can't take another team's student
      await q(
        `INSERT INTO accounts (email, name, country, owner_id, team_id, created, updated) VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (email) DO UPDATE SET
           name = CASE WHEN $2 <> '' THEN $2 ELSE accounts.name END,
           country = CASE WHEN $3 <> '' THEN $3 ELSE accounts.country END,
           owner_id = CASE WHEN $4::int IS NOT NULL THEN $4 ELSE accounts.owner_id END,
           team_id = CASE WHEN $4::int IS NOT NULL OR accounts.team_id IS NULL THEN COALESCE($5, accounts.team_id) ELSE accounts.team_id END,
           updated = $6`,
        [email, name, country, ownerId, teamId, now]
      );
      if (existing) await resend([email], now);
      saved++;
    }
    return { saved, unknownCounselors: [...unknown], accounts: await list(me) };
  }

  throw new HttpError(400, "Unknown action.");
});

// One student, checked against what this person may manage.
async function one(me, email) {
  const [acc] = await q("SELECT email, enabled, team_id, owner_id FROM accounts WHERE email = $1", [String(email || "").toLowerCase()]);
  if (!acc || !canManage(me, acc)) throw new HttpError(404, "That student isn’t in your list.");
  return acc;
}

// Who students are being assigned to. A counselor brings their team with them.
async function target(me, ownerId, teamId) {
  let owner = null;
  if (ownerId != null && ownerId !== "") {
    [owner] = await q("SELECT id, team_id, active FROM users WHERE id = $1", [Number(ownerId)]);
    if (!owner || !owner.active) throw new HttpError(400, "That person isn’t active.");
  }
  let team = owner ? owner.team_id : teamId != null && teamId !== "" ? Number(teamId) : null;
  if (me.role === "head") {
    // Heads assign within their own team only.
    if (owner && owner.team_id !== me.team_id && owner.id !== me.id) throw new HttpError(403, "You can only assign students to people in your team.");
    team = me.team_id;
  } else if (team != null) {
    const [t] = await q("SELECT id FROM teams WHERE id = $1", [team]);
    if (!t) throw new HttpError(400, "That team doesn’t exist.");
  }
  return { ownerId: owner ? owner.id : null, teamId: team };
}

async function list(me) {
  const params = [];
  const rows = await q(
    `SELECT a.email, a.name, a.auto_name, a.country, a.enabled, a.last_sync, a.mail_count, a.created,
            a.owner_id, a.team_id, u.name AS owner_name, t.name AS team_name
       FROM accounts a LEFT JOIN users u ON u.id = a.owner_id LEFT JOIN teams t ON t.id = a.team_id
      WHERE ${scopeSql(me, params)}
      ORDER BY lower(COALESCE(NULLIF(a.name, ''), NULLIF(a.auto_name, ''), a.email))`,
    params
  );
  return rows.map(r => ({ ...r, last_sync: r.last_sync ? Number(r.last_sync) : null, created: Number(r.created) }));
}
