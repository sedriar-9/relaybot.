// Students.  GET: the students you can see.   POST { action, ... }:
//   update   { email, name?, country?, enabled? }     rename, set country, turn on/off
//   assign   { emails: [...], ownerId?, teamId? }     give students to a counselor or team
//   share    { email, userId }   unshare { email, userId }   let a colleague see a student
//   remove   { email }                                 delete the student and their mail
//   import   { students: [{ email, name, country, counselor }] }  add or update many at once
// Admins can do everything; team heads within their team. Counselors can add
// students (they're assigned to them), rename their own students and share them.
import { handle, allow, body, str, isEmail, HttpError } from "../lib/http.js";
import { q } from "../lib/db.js";
import { requireUser, requireRole, scopeSql, canManage, canEdit } from "../lib/auth.js";
import { normaliseCountry, resend } from "../lib/mail.js";

export default handle(async req => {
  allow(req, "GET", "POST");
  const me = await requireUser(req);
  if (req.method === "GET") return { accounts: await list(me) };

  const b = body(req);
  const now = Date.now();

  if (b.action === "update") {
    const acc = await find(b.email);
    if (!canEdit(me, acc)) throw new HttpError(404, "That student isn’t in your list.");
    const sets = [];
    const params = [acc.email];
    if (typeof b.name === "string") { params.push(str(b.name, 80).trim()); sets.push(`name = $${params.length}`); }
    if (typeof b.country === "string") { params.push(b.country ? normaliseCountry(b.country) : ""); sets.push(`country = $${params.length}`); }
    if (typeof b.enabled === "boolean") {
      if (!canManage(me, acc)) throw new HttpError(403, "Only your team head or an admin can turn students on or off.");
      params.push(b.enabled); sets.push(`enabled = $${params.length}`);
    }
    if (!sets.length) throw new HttpError(400, "Nothing to change.");
    params.push(now);
    await q(`UPDATE accounts SET ${sets.join(", ")}, updated = $${params.length} WHERE email = $1`, params);
    // Turning a student back on: resend their mail to everyone who can see it.
    if (b.enabled === true && !acc.enabled) await resend([acc.email], now);
    return { accounts: await list(me) };
  }

  if (b.action === "share" || b.action === "unshare") {
    const acc = await find(b.email);
    if (!canEdit(me, acc)) throw new HttpError(404, "That student isn’t in your list.");
    const [u] = await q("SELECT id, active FROM users WHERE id = $1", [Number(b.userId)]);
    if (!u) throw new HttpError(404, "That person doesn’t exist.");
    if (b.action === "share") {
      if (!u.active) throw new HttpError(400, "That person’s login is deactivated.");
      if (u.id === acc.owner_id) throw new HttpError(400, "They already look after this student.");
      await q("INSERT INTO account_shares (account, user_id, created) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [acc.email, u.id, now]);
      await resend([acc.email], now); // so their inbox receives the student's mail
    } else {
      await q("DELETE FROM account_shares WHERE account = $1 AND user_id = $2", [acc.email, u.id]);
    }
    return { accounts: await list(me) };
  }

  if (b.action === "import") return importStudents(me, b, now);

  // The rest is for admins and team heads.
  requireRole(me, "admin", "head");

  if (b.action === "assign") {
    const emails = (Array.isArray(b.emails) ? b.emails : [b.email]).map(e => String(e || "").toLowerCase()).filter(Boolean).slice(0, 2000);
    if (!emails.length) throw new HttpError(400, "Choose at least one student.");
    for (const e of emails) {
      const acc = await find(e);
      if (!canManage(me, acc)) throw new HttpError(404, "That student isn’t in your list.");
    }
    const { ownerId, teamId } = await target(me, b.ownerId, b.teamId);
    await q("UPDATE accounts SET owner_id = $2, team_id = $3, updated = $4 WHERE email = ANY($1)", [emails, ownerId, teamId, now]);
    // The new counselor no longer needs a separate share.
    if (ownerId) await q("DELETE FROM account_shares WHERE account = ANY($1) AND user_id = $2", [emails, ownerId]);
    await resend(emails, now);
    return { assigned: emails.length, accounts: await list(me) };
  }

  if (b.action === "remove") {
    const acc = await find(b.email);
    if (!canManage(me, acc)) throw new HttpError(404, "That student isn’t in your list.");
    await q("DELETE FROM accounts WHERE email = $1", [acc.email]);
    return { accounts: await list(me) };
  }

  throw new HttpError(400, "Unknown action.");
});

// Add or update many students. Admins and heads may name a counselor per line;
// counselors' students are assigned to themselves.
async function importStudents(me, b, now) {
  const students = (Array.isArray(b.students) ? b.students : []).slice(0, 2000);
  const people = await q("SELECT id, email, lower(name) AS lname, team_id, active FROM users");
  let saved = 0;
  const unknown = new Set();
  const taken = [];
  for (const s of students) {
    const email = String(s.email || "").trim().toLowerCase();
    if (!isEmail(email)) continue;
    const name = str(s.name, 80).trim();
    const country = s.country ? normaliseCountry(s.country) : "";
    let ownerId = null, teamId = me.role === "head" ? me.team_id : null;
    if (me.role === "counselor") { ownerId = me.id; teamId = me.team_id; }
    const c = String(s.counselor || "").trim().toLowerCase();
    if (c && me.role !== "counselor") {
      const u = people.find(p => p.active && (p.email === c || p.lname === c));
      if (!u) unknown.add(s.counselor);
      else if (me.role === "head" && u.team_id !== me.team_id && u.id !== me.id) unknown.add(s.counselor);
      else { ownerId = u.id; teamId = u.team_id ?? teamId; }
    }
    const existing = await find(email, true);
    if (existing && !canEdit(me, existing)) {
      if (me.role === "counselor") {
        // Already someone else's student: a counselor can't take it over.
        // A student nobody looks after yet can be claimed.
        if (existing.owner_id != null) { taken.push(email); continue; }
      } else if (!canManage(me, existing)) continue; // a head can't take another team's student
    }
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
  return { saved, unknownCounselors: [...unknown], alreadyTaken: taken, accounts: await list(me) };
}

async function find(email, optional) {
  const [acc] = await q("SELECT email, enabled, team_id, owner_id FROM accounts WHERE email = $1", [String(email || "").toLowerCase()]);
  if (!acc && !optional) throw new HttpError(404, "That student isn’t in your list.");
  return acc || null;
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
            a.owner_id, a.team_id, u.name AS owner_name, t.name AS team_name,
            COALESCE((SELECT json_agg(json_build_object('id', su.id, 'name', COALESCE(NULLIF(su.name, ''), su.email)) ORDER BY su.name)
                        FROM account_shares s JOIN users su ON su.id = s.user_id WHERE s.account = a.email), '[]') AS shared_with
       FROM accounts a LEFT JOIN users u ON u.id = a.owner_id LEFT JOIN teams t ON t.id = a.team_id
      WHERE ${scopeSql(me, params)}
      ORDER BY lower(COALESCE(NULLIF(a.name, ''), NULLIF(a.auto_name, ''), a.email))`,
    params
  );
  return rows.map(r => ({ ...r, last_sync: r.last_sync ? Number(r.last_sync) : null, created: Number(r.created) }));
}
