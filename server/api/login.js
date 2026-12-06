// GET: who am I?   POST {email, password}: sign in.   DELETE: sign out.
// The owner signs in with the email left empty and the ADMIN_PASSWORD.
import { handle, allow, body, HttpError } from "../lib/http.js";
import { login, makeToken, sessionCookie, currentUser } from "../lib/auth.js";
import { q } from "../lib/db.js";

export default handle(async (req, res) => {
  allow(req, "GET", "POST", "DELETE");
  if (req.method === "GET") {
    const me = await currentUser(req);
    return { signedIn: !!me, user: me ? await describe(me) : null };
  }
  if (req.method === "DELETE") {
    res.setHeader("Set-Cookie", sessionCookie("", req));
    return {};
  }
  const { email, password } = body(req);
  const me = await login(email, password);
  if (!me) {
    await new Promise(r => setTimeout(r, 600)); // slow down guessing
    throw new HttpError(401, email ? "That email and password don’t match." : "That password isn’t right.");
  }
  const token = makeToken(me);
  res.setHeader("Set-Cookie", sessionCookie(token, req));
  return { token, user: await describe(me) };
});

async function describe(me) {
  let team = null;
  if (me.team_id) [team] = await q("SELECT id, name FROM teams WHERE id = $1", [me.team_id]);
  return { id: me.id, email: me.email, name: me.name, role: me.role, owner: !!me.owner, team: team || null };
}
