// GET: settings + what the Connect page needs.   POST: save settings.
// POST { reclassify: true, after } re-checks stored mail against the current
// keywords in batches (the dashboard calls it until done).
import { handle, allow, body, int, str, HttpError } from "../lib/http.js";
import { q, getKv, setKv, getSettings } from "../lib/db.js";
import { requireUser, requireRole } from "../lib/auth.js";
import { classifyMail, rulesFrom, normaliseCountry } from "../lib/mail.js";

export default handle(async req => {
  allow(req, "GET", "POST");
  const me = await requireUser(req);

  if (req.method === "GET") {
    const settings = await getSettings();
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
    const proto = String(req.headers["x-forwarded-proto"] || (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? "http" : "https")).split(",")[0];
    return {
      settings,
      // The connector secret is only shown to admins (they set up the connector sheet).
      ingestToken: me.role === "admin" ? await getKv("ingestToken") : undefined,
      serverUrl: `${proto}://${host}`,
      lastIngest: me.role === "admin" ? (await getKv("lastIngest")) || null : undefined,
      connectCode: me.id > 0 ? (await q("SELECT connect_code FROM users WHERE id = $1", [me.id]))[0]?.connect_code || "" : "",
      colleagues: await q("SELECT id, COALESCE(NULLIF(name, ''), email) AS name, team_id FROM users WHERE active AND id <> $1 ORDER BY lower(COALESCE(NULLIF(name, ''), email))", [me.id]),
      ...(req.query.check ? { templateStatus: await templateStatus(settings.templateUrl) } : {}),
    };
  }

  requireRole(me, "admin");
  const b = body(req);
  if (b.reclassify) return reclassify(String(b.after || ""));

  const cur = await getSettings();
  const next = { ...cur };
  if (b.keepDays != null) next.keepDays = int(b.keepDays, cur.keepDays, 1, 90);
  if (Array.isArray(b.trustedDomains)) {
    next.trustedDomains = b.trustedDomains.map(d => str(d, 200).trim().toLowerCase().replace(/^@/, "")).filter(Boolean).slice(0, 500);
  }
  if (Array.isArray(b.customRules)) {
    next.customRules = b.customRules.slice(0, 500).filter(r => r && r.phrase).map(r => ({
      phrase: str(r.phrase, 120).trim().toLowerCase(),
      weight: int(r.weight, 5, 1, 10),
      reason: str(r.reason || r.phrase, 80).trim(),
      country: r.country ? normaliseCountry(r.country) : null,
    }));
  }
  if (typeof b.templateUrl === "string") {
    const id = (b.templateUrl.match(/\/spreadsheets\/d\/([\w-]{20,})/) || [])[1];
    if (b.templateUrl && !id) throw new HttpError(400, "Paste the Google Sheets link of your connector sheet.");
    next.templateUrl = id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : "";
  }
  await setKv("settings", next);
  return { settings: next, ...(typeof b.templateUrl === "string" ? { templateStatus: await templateStatus(next.templateUrl) } : {}) };
});

async function reclassify(after) {
  const settings = await getSettings();
  const rules = rulesFrom(settings);
  const rows = await q(
    "SELECT id, subject, snippet, body, from_email, spam FROM mail WHERE id > $1 ORDER BY id LIMIT 300",
    [after]
  );
  const now = Date.now();
  for (const r of rows) {
    const c = classifyMail(r, rules, settings);
    await q(
      `UPDATE mail SET priority = $2, reasons = $3, country = $4, finance = $5, flagged = $6,
              seq = nextval('mail_seq'), changed = $7 WHERE id = $1`,
      [r.id, c.priority, JSON.stringify(c.reasons), c.country, c.finance, c.flagged, now]
    );
  }
  return { done: rows.length < 300, after: rows.length ? rows[rows.length - 1].id : after, checked: rows.length };
}

// Is the connector sheet shared as "Anyone with the link"? Students can only copy
// it if it is. Google answers an anonymous request with 200 when the sheet is
// public, 401/403 or a sign-in redirect when it's restricted, 404 when it's gone.
async function templateStatus(url) {
  const id = ((url || "").match(/\/d\/([\w-]+)/) || [])[1];
  if (!id) return "none";
  try {
    const r = await fetch(`https://docs.google.com/spreadsheets/d/${id}/edit`, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    if (r.status === 200) return "shared";
    if (r.status === 404) return "missing";
    if ([401, 403].includes(r.status) || (r.status >= 300 && r.status < 400 && /accounts\.google\.com/.test(r.headers.get("location") || ""))) return "private";
    return "unknown";
  } catch (_) {
    return "unknown";
  }
}
