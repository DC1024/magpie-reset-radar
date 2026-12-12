import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDirectory = fileURLToPath(new URL("../", import.meta.url));
const configured = process.env.XDG_CONFIG_HOME;
const configDirectory = /[/\\]local-plugins[/\\]$/.test(pluginDirectory)
  ? fileURLToPath(new URL("../../", import.meta.url))
  : join(configured && isAbsolute(configured) ? configured : join(homedir(), ".config"), "magpie");
const quotaPath = join(configDirectory, "quotas.json");
const loginsPath = join(configDirectory, "logins.json");
const quotaProviders = new Map([
  ["codex", "codex"], ["claude", "claude"],
  ["antigravity", "antigravity"], ["antigravity-bridge", "antigravity"]
]);
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const label = value => typeof value === "string" ? value.trim().slice(0, 100) : "";

// Magpie caches one quota reading per account and never drops the ones an
// account removal leaves behind, so a deleted account kept its last reading in
// the panel forever. logins.json is the live pool: an account missing from it
// is not shown. A pool we cannot read (<agent> only ever appears once one of
// its accounts is signed in) filters nothing, so an unknown provider is never
// emptied by a guess.
async function readLiveAccounts() {
  try {
    const rows = JSON.parse(await readFile(loginsPath, "utf8"));
    const live = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const agent = typeof row?.agent === "string" ? row.agent.replace(/^plugin:/i, "").trim().toLowerCase() : "";
      const user = typeof row?.user === "string" ? row.user.trim().toLowerCase() : "";
      if (!agent || !user) continue;
      if (!live.has(agent)) live.set(agent, new Set());
      live.get(agent).add(user);
    }
    return live;
  } catch (error) {
    if (error.code !== "ENOENT") console.error("[reset-radar] logins:", error.code || error.name);
    return null;
  }
}

function quotaWindow(window) {
  const { used, amount, limit, balance, heldBy } = window;
  const result = { name: label(window.name), resetsAt: timestamp(window.resetsAt) };
  if (window.unlimited) return { ...result, unlimited: true };
  const unit = label(window.unit);
  if (Number.isFinite(balance)) return { ...result, balance, unit };
  if (window.text) return result;
  if (Number.isFinite(limit) && limit > 0 && (heldBy || Number.isFinite(amount))) {
    return { ...result, remaining: heldBy ? 0 : Math.max(0, limit - amount), limit, unit, held: !!heldBy };
  }
  if (Number.isFinite(used)) {
    const remainingPercent = heldBy ? 0 : Math.max(0, Math.min(100, 100 - used));
    return { ...result, remainingPercent, held: !!heldBy };
  }
  return result;
}

export function summarizeQuotas(cache, live = null) {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) throw new Error("无效的额度缓存");
  const accounts = {};
  for (const key of Object.keys(cache).sort()) {
    const entry = cache[key];
    const quota = entry?.quota;
    // "provider/account": the provider is the agent the account is signed in
    // under, the rest is that account's user name.
    const separator = key.indexOf("/");
    const provider = separator > 0 ? key.slice(0, separator) : key;
    const account = separator > 0 ? label(key.slice(separator + 1)) : "";
    const id = quotaProviders.get(quota?.provider || provider);
    if (!id) continue;
    const known = separator > 0 ? live?.get(provider.trim().toLowerCase()) : null;
    if (known?.size && !known.has(account.toLowerCase())) continue;
    const readAt = timestamp(quota?.asOf) || timestamp(quota?.readAt) || timestamp(entry?.at);
    const cached = Boolean(quota?.asOf || quota?.readError || quota?.readDeferred || entry?.readError);
    const windows = !quota?.error && Array.isArray(quota?.windows)
      ? quota.windows.filter(window => window && typeof window === "object").map(quotaWindow) : [];
    (accounts[id] ??= []).push({ account, readAt, cached, windows });
  }
  return accounts;
}

export async function readQuotas() {
  try {
    const cache = JSON.parse(await readFile(quotaPath, "utf8"));
    return { state: "ready", accounts: summarizeQuotas(cache, await readLiveAccounts()) };
  } catch (error) {
    if (error.code !== "ENOENT") console.error("[reset-radar] quota cache:", error.code || error.name);
    return { state: error.code === "ENOENT" ? "missing" : "unavailable", accounts: {} };
  }
}
