// Postgres access. Works with any Postgres: Neon or Supabase from the Vercel
// Marketplace set DATABASE_URL / POSTGRES_URL automatically.
import pg from "pg";
import crypto from "node:crypto";
import { HttpError } from "./http.js";
import { DEFAULT_TRUSTED_DOMAINS } from "./engine.js";

let pool;
let ready;

function connectionString() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || "";
}

function getPool() {
  if (pool) return pool;
  const url = connectionString();
  if (!url) throw new HttpError(500, "No database is connected. In Vercel, open Storage, create a Postgres database (Neon) and connect it to this project, then redeploy.");
  const local = /@(localhost|127\.0\.0\.1)[:/]|host=\/|sslmode=disable/.test(url);
  pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000, ssl: local ? false : { rejectUnauthorized: false } });
  return pool;
}

export const DEFAULT_SETTINGS = {
  keepDays: 10,
  trustedDomains: DEFAULT_TRUSTED_DOMAINS,
  customRules: [],
  templateUrl: "",
};

const SCHEMA = `
CREATE SEQUENCE IF NOT EXISTS mail_seq;
CREATE TABLE IF NOT EXISTS accounts (
  email      text PRIMARY KEY,
  name       text NOT NULL DEFAULT '',
  auto_name  text NOT NULL DEFAULT '',
  country    text NOT NULL DEFAULT '',
  enabled    boolean NOT NULL DEFAULT true,
  last_sync  bigint,
  mail_count integer NOT NULL DEFAULT 0,
  created    bigint NOT NULL,
  updated    bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS mail (
  id         text PRIMARY KEY,
  account    text NOT NULL REFERENCES accounts(email) ON DELETE CASCADE,
  msg_id     text NOT NULL,
  thread_id  text NOT NULL DEFAULT '',
  ts         bigint NOT NULL,
  from_name  text NOT NULL DEFAULT '',
  from_email text NOT NULL DEFAULT '',
  to_raw     text NOT NULL DEFAULT '',
  subject    text NOT NULL DEFAULT '',
  snippet    text NOT NULL DEFAULT '',
  body       text NOT NULL DEFAULT '',
  unread     boolean NOT NULL DEFAULT true,
  spam       boolean NOT NULL DEFAULT false,
  priority   text NOT NULL DEFAULT 'normal',
  reasons    jsonb NOT NULL DEFAULT '[]',
  country    text NOT NULL DEFAULT 'other',
  finance    boolean NOT NULL DEFAULT false,
  flagged    boolean NOT NULL DEFAULT false,
  read       boolean NOT NULL DEFAULT false,
  handled    boolean NOT NULL DEFAULT false,
  received   bigint NOT NULL,
  seq        bigint NOT NULL DEFAULT nextval('mail_seq'),
  changed    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_seq_idx ON mail (seq);
CREATE INDEX IF NOT EXISTS mail_account_idx ON mail (account);
CREATE INDEX IF NOT EXISTS mail_ts_idx ON mail (ts);
CREATE TABLE IF NOT EXISTS teams (
  id      serial PRIMARY KEY,
  name    text NOT NULL UNIQUE,
  created bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id            serial PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  name          text NOT NULL DEFAULT '',
  role          text NOT NULL DEFAULT 'counselor',
  team_id       integer REFERENCES teams(id) ON DELETE SET NULL,
  password_hash text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  token_version integer NOT NULL DEFAULT 1,
  last_login    bigint,
  created       bigint NOT NULL,
  updated       bigint NOT NULL
);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS owner_id integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS team_id integer REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS accounts_owner_idx ON accounts (owner_id);
CREATE INDEX IF NOT EXISTS accounts_team_idx ON accounts (team_id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS connect_code text UNIQUE;
CREATE TABLE IF NOT EXISTS account_shares (
  account text NOT NULL REFERENCES accounts(email) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created bigint NOT NULL,
  PRIMARY KEY (account, user_id)
);
CREATE INDEX IF NOT EXISTS account_shares_user_idx ON account_shares (user_id);
ALTER TABLE mail ADD COLUMN IF NOT EXISTS handled_by text NOT NULL DEFAULT '';
ALTER TABLE mail ADD COLUMN IF NOT EXISTS handled_at bigint;
CREATE TABLE IF NOT EXISTS kv (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);
`;

async function migrate() {
  const p = getPool();
  await p.query(SCHEMA);
  // The connector token is created once and never changes, so connected students keep working.
  await p.query(
    "INSERT INTO kv (key, value) VALUES ('ingestToken', $1) ON CONFLICT (key) DO NOTHING",
    [JSON.stringify(crypto.randomBytes(24).toString("base64url"))]
  );
  await p.query(
    "INSERT INTO kv (key, value) VALUES ('settings', $1) ON CONFLICT (key) DO NOTHING",
    [JSON.stringify(DEFAULT_SETTINGS)]
  );
  // Everyone gets a personal connect code (people added before codes existed too).
  const { rows } = await p.query("SELECT id FROM users WHERE connect_code IS NULL");
  for (const r of rows) await p.query("UPDATE users SET connect_code = $2 WHERE id = $1 AND connect_code IS NULL", [r.id, newConnectCode()]);
}

// Short code a person types into the connector so new students are added to them,
// e.g. "K7MQ-2XWD". Unambiguous letters and digits only.
export function newConnectCode() {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const b = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += abc[b[i] % abc.length] + (i === 3 ? "-" : "");
  return s;
}

export async function q(text, params = []) {
  if (!ready) ready = migrate().catch(err => { ready = null; throw err; });
  await ready;
  const res = await getPool().query(text, params);
  return res.rows;
}

export async function getKv(key) {
  const rows = await q("SELECT value FROM kv WHERE key = $1", [key]);
  return rows[0]?.value;
}

export async function setKv(key, value) {
  await q("INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [key, JSON.stringify(value)]);
}

export async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...((await getKv("settings")) || {}) };
}

// For tests and the local dev server.
export async function closeDb() {
  if (pool) await pool.end();
  pool = null;
  ready = null;
}
