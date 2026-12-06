// Logins.
//  • People sign in with their email and password (stored as scrypt hashes).
//  • The ADMIN_PASSWORD environment variable is the owner login: sign in with
//    the email left empty. It always works, so nobody can be locked out.
// A login returns a signed token, used as a cookie by the dashboard and as a
// Bearer token by the extension. Each person's token carries a version number;
// resetting their password or deactivating them bumps it and signs them out.
import crypto from "node:crypto";
import { promisify } from "node:util";
import { HttpError } from "./http.js";
import { q } from "./db.js";

const scrypt = promisify(crypto.scrypt);
const COOKIE = "rb_session";
const MAX_AGE_DAYS = 365;
export const ROLES = ["admin", "head", "counselor"];
export const OWNER = Object.freeze({ id: 0, email: "", name: "Owner", role: "admin", team_id: null, owner: true });

function secret() {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new HttpError(500, "No password is set. In Vercel, add an environment variable named ADMIN_PASSWORD, then redeploy.");
  return crypto.createHash("sha256").update(`relaybot.v1|${process.env.SESSION_SECRET || ""}|${pw}`).digest();
}

const sign = payload => crypto.createHmac("sha256", secret()).update(payload).digest("base64url");

export function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// ---------- passwords -------------------------------------------------------
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(String(pw).normalize("NFKC"), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(pw, stored) {
  const [kind, N, r, p, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64");
  const got = await scrypt(String(pw).normalize("NFKC"), Buffer.from(salt, "base64"), want.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(got, want);
}

export function passwordProblem(pw) {
  if (typeof pw !== "string" || pw.length < 10) return "Passwords need at least 10 characters.";
  if (pw.length > 200) return "That password is too long.";
  return "";
}

export function randomPassword() {
  // 4 groups of 4 from an unambiguous alphabet, e.g. "k7mq-2xwd-9fhr-t3pa".
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) out += abc[bytes[i] % abc.length] + (i % 4 === 3 && i < 15 ? "-" : "");
  return out;
}

// ---------- sign in ---------------------------------------------------------
export async function login(email, password) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) {
    secret(); // helpful error if ADMIN_PASSWORD is missing
    return typeof password === "string" && password && safeEqual(password, process.env.ADMIN_PASSWORD) ? { ...OWNER } : null;
  }
  const [u] = await q("SELECT * FROM users WHERE email = $1", [e]);
  // Always run one hash so a wrong email and a wrong password take the same time.
  const ok = await verifyPassword(password || "", u?.password_hash || "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  if (!u || !u.active || !ok) return null;
  await q("UPDATE users SET last_login = $2 WHERE id = $1", [u.id, Date.now()]);
  return publicUser(u);
}

export function makeToken(user) {
  const payload = `v2.${user.id}.${user.token_version || 0}.${Date.now()}`;
  return `${payload}.${sign(payload)}`;
}

export function publicUser(u) {
  if (!u) return null;
  if (u.owner) return { ...OWNER };
  return { id: u.id, email: u.email, name: u.name, role: u.role, team_id: u.team_id, token_version: u.token_version };
}

// Returns the signed-in person, or null.
export async function currentUser(req) {
  const token = tokenFrom(req);
  if (!token) return null;
  const parts = token.split(".");
  // v1 tokens came from the single-password version: they belong to the owner.
  if (parts[0] === "v1" && parts.length === 3) {
    if (Date.now() - Number(parts[1]) > MAX_AGE_DAYS * 86400_000) return null;
    return safeEqual(parts[2], sign(`v1.${parts[1]}`)) ? { ...OWNER } : null;
  }
  if (parts[0] !== "v2" || parts.length !== 5) return null;
  const [, uid, tv, ts, sig] = parts;
  if (!safeEqual(sig, sign(`v2.${uid}.${tv}.${ts}`))) return null;
  if (Date.now() - Number(ts) > MAX_AGE_DAYS * 86400_000) return null;
  if (uid === "0") return { ...OWNER };
  const [u] = await q("SELECT * FROM users WHERE id = $1", [Number(uid)]);
  if (!u || !u.active || String(u.token_version) !== tv) return null;
  return publicUser(u);
}

export async function requireUser(req) {
  const me = await currentUser(req);
  if (!me) throw new HttpError(401, "Please sign in again.");
  return me;
}

export function requireRole(me, ...roles) {
  if (!roles.includes(me.role)) throw new HttpError(403, "You don’t have permission to do that.");
}

function tokenFrom(req) {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const m = (req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : "";
}

export function sessionCookie(token, req) {
  const secure = !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || "");
  const base = `${COOKIE}=${token ? encodeURIComponent(token) : ""}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  return token ? `${base}; Max-Age=${MAX_AGE_DAYS * 86400}` : `${base}; Max-Age=0`;
}

// ---------- who can see which students -------------------------------------
// A WHERE condition on the accounts table (alias `a`) for this person:
//   admin      → every student
//   head       → students in their team, plus any assigned to them directly
//   counselor  → only students assigned to them
export function scopeSql(me, params, alias = "a") {
  if (me.role === "admin") return "TRUE";
  params.push(me.id);
  const n = params.length;
  const own = `${alias}.owner_id = $${n}`;
  const shared = `EXISTS (SELECT 1 FROM account_shares s WHERE s.account = ${alias}.email AND s.user_id = $${n})`;
  if (me.role === "head" && me.team_id) {
    params.push(me.team_id);
    return `(${own} OR ${shared} OR ${alias}.team_id = $${params.length})`;
  }
  return `(${own} OR ${shared})`;
}

// May this person change this student (on/off, remove, assign)?
export function canManage(me, account) {
  if (me.role === "admin") return true;
  return me.role === "head" && !!me.team_id && account.team_id === me.team_id;
}

// May this person rename this student and share them with colleagues?
// Managers, and the counselor the student is assigned to.
export function canEdit(me, account) {
  return canManage(me, account) || (me.id > 0 && account.owner_id === me.id);
}
