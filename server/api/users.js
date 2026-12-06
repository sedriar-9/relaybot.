// People and teams.
// GET: people + teams (admins see everyone; heads see their own team).
// POST { action, ... }:
//   create        { email, name, role, teamId }  → returns a one-time password   (admin)
//   update        { id, name?, role?, teamId?, active? }                          (admin)
//   reset         { id }                          → returns a new one-time password (admin)
//   remove        { id }  their students stay, unassigned, in the same team       (admin)
//   team-create   { name }   team-rename { id, name }   team-remove { id }        (admin)
//   my-password   { current, next }               anyone, for their own login
import { handle, allow, body, str, isEmail, HttpError } from "../lib/http.js";
import { q, newConnectCode } from "../lib/db.js";
import { requireUser, requireRole, ROLES, hashPassword, verifyPassword, randomPassword, passwordProblem } from "../lib/auth.js";
import { resend } from "../lib/mail.js";

export default handle(async req => {
  allow(req, "GET", "POST");
  const me = await requireUser(req);
  if (req.method === "GET") {
    requireRole(me, "admin", "head");
    return lists(me);
  }

  const b = body(req);
  const now = Date.now();

  if (b.action === "my-password") {
    if (me.owner) throw new HttpError(400, "The owner password is ADMIN_PASSWORD in Vercel. Change it there.");
    const [u] = await q("SELECT password_hash FROM users WHERE id = $1", [me.id]);
    if (!u || !(await verifyPassword(b.current || "", u.password_hash))) throw new HttpError(400, "Your current password isn’t right.");
    const problem = passwordProblem(b.next);
    if (problem) throw new HttpError(400, problem);
    // Keep this session; sign out everywhere else is not needed for a self-change.
    await q("UPDATE users SET password_hash = $2, updated = $3 WHERE id = $1", [me.id, await hashPassword(b.next), now]);
    return {};
  }

  requireRole(me, "admin");

  if (b.action === "team-create" || b.action === "team-rename") {
    const name = str(b.name, 60).trim();
    if (!name) throw new HttpError(400, "Give the team a name.");
    try {
      if (b.action === "team-create") await q("INSERT INTO teams (name, created) VALUES ($1, $2)", [name, now]);
      else await q("UPDATE teams SET name = $2 WHERE id = $1", [Number(b.id), name]);
    } catch (err) {
      if (err.code === "23505") throw new HttpError(400, "There’s already a team with that name.");
      throw err;
    }
    return lists(me);
  }

  if (b.action === "team-remove") {
    // People and students in the team stay; they just have no team.
    const ids = (await q("SELECT email FROM accounts WHERE team_id = $1", [Number(b.id)])).map(r => r.email);
    await q("DELETE FROM teams WHERE id = $1", [Number(b.id)]);
    if (ids.length) await resend(ids, now);
    return lists(me);
  }

  if (b.action === "create") {
    const email = String(b.email || "").trim().toLowerCase();
    if (!isEmail(email)) throw new HttpError(400, "Enter a valid email address.");
    const role = ROLES.includes(b.role) ? b.role : "counselor";
    const teamId = await teamOrNull(b.teamId);
    const password = randomPassword();
    try {
      await q(
        `INSERT INTO users (email, name, role, team_id, password_hash, connect_code, created, updated) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
        [email, str(b.name, 80).trim(), role, teamId, await hashPassword(password), newConnectCode(), now]
      );
    } catch (err) {
      if (err.code === "23505") throw new HttpError(400, "Someone with that email already has a login.");
      throw err;
    }
    return { password, ...(await lists(me)) };
  }

  const [u] = await q("SELECT * FROM users WHERE id = $1", [Number(b.id)]);
  if (!u) throw new HttpError(404, "That person doesn’t exist.");

  if (b.action === "update") {
    const sets = [];
    const params = [u.id];
    let signOut = false;
    if (typeof b.name === "string") { params.push(str(b.name, 80).trim()); sets.push(`name = $${params.length}`); }
    if (b.role !== undefined) {
      if (!ROLES.includes(b.role)) throw new HttpError(400, "Unknown role.");
      if (u.id === me.id && b.role !== "admin") throw new HttpError(400, "You can’t remove your own admin role.");
      params.push(b.role); sets.push(`role = $${params.length}`);
    }
    let newTeam;
    if (b.teamId !== undefined) { newTeam = await teamOrNull(b.teamId); params.push(newTeam); sets.push(`team_id = $${params.length}`); }
    if (typeof b.active === "boolean") {
      if (u.id === me.id && !b.active) throw new HttpError(400, "You can’t deactivate yourself.");
      params.push(b.active); sets.push(`active = $${params.length}`);
      if (!b.active) signOut = true;
    }
    if (!sets.length) throw new HttpError(400, "Nothing to change.");
    if (signOut) sets.push("token_version = token_version + 1");
    params.push(now);
    await q(`UPDATE users SET ${sets.join(", ")}, updated = $${params.length} WHERE id = $1`, params);
    // A counselor moving team takes their students with them.
    if (newTeam !== undefined && newTeam !== u.team_id) {
      const moved = await q("UPDATE accounts SET team_id = $2, updated = $3 WHERE owner_id = $1 RETURNING email", [u.id, newTeam, now]);
      // Everyone whose view changed gets the mail again (cheap: only these students + old/new team).
      const affected = (await q("SELECT email FROM accounts WHERE team_id = ANY($1)", [[u.team_id, newTeam].filter(x => x != null)])).map(r => r.email);
      await resend([...new Set([...moved.map(r => r.email), ...affected])], now);
    } else if (b.role !== undefined && b.role !== u.role && u.team_id) {
      await resend((await q("SELECT email FROM accounts WHERE team_id = $1", [u.team_id])).map(r => r.email), now);
    }
    return lists(me);
  }

  if (b.action === "reset") {
    const password = randomPassword();
    await q("UPDATE users SET password_hash = $2, token_version = token_version + 1, updated = $3 WHERE id = $1", [u.id, await hashPassword(password), now]);
    return { password, ...(await lists(me)) };
  }

  if (b.action === "remove") {
    if (u.id === me.id) throw new HttpError(400, "You can’t remove yourself.");
    await q("DELETE FROM users WHERE id = $1", [u.id]); // their students become unassigned (same team)
    return lists(me);
  }

  throw new HttpError(400, "Unknown action.");
});

async function teamOrNull(v) {
  if (v == null || v === "") return null;
  const [t] = await q("SELECT id FROM teams WHERE id = $1", [Number(v)]);
  if (!t) throw new HttpError(400, "That team doesn’t exist.");
  return t.id;
}

async function lists(me) {
  const params = [];
  let where = "TRUE";
  if (me.role === "head") { params.push(me.team_id ?? -1, me.id); where = "(u.team_id = $1 OR u.id = $2)"; }
  const users = await q(
    `SELECT u.id, u.email, u.name, u.role, u.team_id, u.active, u.last_login, u.created,
            (SELECT count(*)::int FROM accounts a WHERE a.owner_id = u.id) AS students
       FROM users u WHERE ${where} ORDER BY lower(COALESCE(NULLIF(u.name, ''), u.email))`,
    params
  );
  const tParams = [];
  let tWhere = "TRUE";
  if (me.role === "head") { tParams.push(me.team_id ?? -1); tWhere = "t.id = $1"; }
  const teams = await q(
    `SELECT t.id, t.name,
            (SELECT count(*)::int FROM users u WHERE u.team_id = t.id) AS people,
            (SELECT count(*)::int FROM accounts a WHERE a.team_id = t.id) AS students
       FROM teams t WHERE ${tWhere} ORDER BY lower(t.name)`,
    tParams
  );
  return {
    users: users.map(u => ({ ...u, last_login: u.last_login ? Number(u.last_login) : null, created: Number(u.created) })),
    teams,
  };
}
