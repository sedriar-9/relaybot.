// relaybot. — local cache. Everything that matters lives on your server;
// this is only a copy for speed, rebuilt automatically after an update.
export const DEFAULTS = {
  settings: {
    serverUrl: "",    // e.g. https://relaybot-yourname.vercel.app
    token: "",        // given by the server when you sign in
    pullMinutes: 3,   // how often to fetch new mail from the server
    notify: true,     // desktop notifications for new high-priority mail
    notifyScope: "all", // whose mail to notify about: "all" I can see, "team", or "mine"
    view: "all",      // inbox view for heads/admins: "all", "team" or "mine"
    user: null,       // who is signed in (name, role, team), from the server
  },
  items: {},          // mail id -> mail (without the full body until opened)
  accounts: [],       // students, from the server
  meta: { cursor: 0, lastSync: 0, syncing: false, error: "", keepDays: 10, me: null },
};

export async function getAll() {
  const got = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = got[k] === undefined ? structuredClone(DEFAULTS[k]) : got[k];
  out.settings = { ...DEFAULTS.settings, ...out.settings };
  out.meta = { ...DEFAULTS.meta, ...out.meta };
  return out;
}

export async function get(key) {
  const got = await chrome.storage.local.get(key);
  if (got[key] === undefined) return structuredClone(DEFAULTS[key]);
  if (key === "settings" || key === "meta") return { ...DEFAULTS[key], ...got[key] };
  return got[key];
}

export async function set(obj) {
  await chrome.storage.local.set(obj);
}
