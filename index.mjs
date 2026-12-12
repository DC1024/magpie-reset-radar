import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { providers, readSubject } from "./radar.mjs";
import { readQuotas } from "./quotas.mjs";
import { claimTestPing, maskRecipients, notifyChanges, sendTestMail } from "./notify.mjs";

const snapshot = fileURLToPath(new URL("./page/data.js", import.meta.url));
const quotaSnapshot = fileURLToPath(new URL("./page/quotas-data.js", import.meta.url));
const prefix = "globalThis.resetRadar = ";
let latestQuotas = null;

// Saving the recipients on the page writes them into plugins.json, and magpie
// reloads the middleware when that file changes. A reload can hand us a fresh
// module instance while the previous instance's timers are still alive, so the
// runtime sits on globalThis: one set of timers, one copy of the options, no
// matter how many times the host re-imports this file.
const runtimeKey = Symbol.for("magpie-reset-radar.runtime");
const runtime = () => (globalThis[runtimeKey] ??=
  { started: false, options: {}, signature: "", version: 0, refreshing: null });

async function writeSnapshot(path, assignment, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${assignment}${JSON.stringify(value)};\n`);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function refreshQuotas() {
  const data = await readQuotas();
  latestQuotas = data;
  await writeSnapshot(quotaSnapshot, "globalThis.resetRadarQuotas = ", {
    ...data, checkedAt: new Date().toISOString()
  });
}

async function previousSnapshot() {
  try {
    const file = await readFile(snapshot, "utf8");
    if (file.startsWith(prefix) && file.endsWith(";\n")) {
      return JSON.parse(file.slice(prefix.length, -2)).subjects;
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.error("[reset-radar] cache:", error.message);
  }
  return {};
}

// What the page saved wins over notify.json: the server account, the
// recipients, and the two switches that decide which events are worth a mail.
// Only the keys the page actually filled in are forwarded, so a panel that
// changed one field never blanks out the rest of the file.
const smtpKeys = ["host", "port", "secure", "user", "pass", "from", "starttls"];

function notifyOverride() {
  const { options } = runtime();
  const override = {};
  if (Array.isArray(options.notifyTo)) override.to = options.notifyTo;
  const events = options.notifyEvents;
  if (events && typeof events === "object") {
    const picked = {};
    if (typeof events.preview === "boolean") picked.preview = events.preview;
    if (typeof events.reset === "boolean") picked.reset = events.reset;
    if (Object.keys(picked).length) override.events = picked;
  }
  const smtp = options.smtp;
  if (smtp && typeof smtp === "object") {
    const picked = {};
    for (const key of smtpKeys) {
      if (smtp[key] !== undefined && smtp[key] !== "") picked[key] = smtp[key];
    }
    if (Object.keys(picked).length) override.smtp = picked;
  }
  return override;
}

async function doRefresh(version) {
  const results = await Promise.allSettled(providers.map(readSubject));
  const previous = await previousSnapshot();
  const subjects = {};
  for (const [index, id] of providers.entries()) {
    const result = results[index];
    if (result.status === "fulfilled") {
      subjects[id] = result.value;
    } else {
      console.error(`[reset-radar] ${id}:`, result.reason.message);
      subjects[id] = { ...previous[id], stale: true };
    }
  }
  // Mail goes out after the snapshot is computed but before it is written, so the
  // page's status line already knows whether the last send worked.
  let notify = null;
  try {
    notify = await notifyChanges({ subjects, quotas: latestQuotas, override: notifyOverride() });
  } catch (error) {
    console.error("[reset-radar] notify:", error.message);
    notify = { configured: true, problem: error.message };
  }
  // A reload can hand us a different set of options while the sources were
  // being fetched. This pass then knows less than the next one will — writing
  // it would replace "configured" with "not configured yet", so it is dropped.
  if (runtime().version !== version) return 0;
  await writeSnapshot(snapshot, prefix, { checkedAt: new Date().toISOString(), subjects, notify });
  return results.filter(result => result.status === "fulfilled").length;
}

// A save from the page and the five-minute timer can land together; both would
// fetch every source and possibly mail the same event twice.
async function refresh(version = runtime().version) {
  const state = runtime();
  if (state.refreshing) return state.refreshing;
  const task = doRefresh(version).finally(() => { state.refreshing = null; });
  state.refreshing = task;
  return task;
}

// A pass already in flight started with older options, so `refresh()` would
// just hand that same promise back. Wait it out, then run one that knows the
// current settings.
async function refreshNow() {
  const state = runtime();
  if (state.refreshing) await state.refreshing.catch(() => {});
  return refresh();
}

async function refreshAndSchedule(task, interval) {
  try {
    await task();
  } catch (error) {
    console.error("[reset-radar] snapshot:", error.code || error.name);
  } finally {
    setTimeout(refreshAndSchedule, interval, task, interval).unref();
  }
}

async function applyOptions(options) {
  const state = runtime();
  state.options = options && typeof options === "object" ? options : {};
  // Each applied set of options is a new generation: a pass that started under
  // an older one must not publish its verdict over this one's.
  state.version += 1;
  const signature = JSON.stringify([
    state.options.notifyTo ?? null, state.options.notifyEvents ?? null, state.options.notifyPingAt ?? null
  ]);
  const changed = signature !== state.signature;
  state.signature = signature;
  // A test press is claimed against the state file rather than this process:
  // magpie reloads the plugin on every options change, so a marker kept in
  // memory would forget the very press it was asked to serve. The first load
  // still serves an unclaimed press, which is what a restart mid-request needs.
  if (await claimTestPing(state.options.notifyPingAt)) {
    const result = await sendTestMail({ override: notifyOverride() });
    const outcome = result.ok ? `已发往 ${maskRecipients(result.to).join("、")}` : `失败：${result.problem}`;
    console.log("[reset-radar] notify: 测试邮件", outcome);
    await refreshNow();
    return;
  }
  // Refreshing on the first load too: the pass started by the import runs
  // before these options exist, so skipping here would leave the snapshot
  // saying "not configured" until the five-minute beat.
  if (changed) await refreshNow();
}

export default {
  id: "magpie-reset-radar",
  async server(input, options) {
    const state = runtime();
    const first = !state.started;
    state.started = true;
    if (first) {
      void refreshAndSchedule(refreshQuotas, 30_000);
      void refreshAndSchedule(refresh, 5 * 60_000);
    }
    void applyOptions(options).catch(error => console.error("[reset-radar] options:", error.message));
    return {};
  }
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, count] = await Promise.all([refreshQuotas(), refresh()]);
  console.log(`[reset-radar] ${count}/${providers.length} sources refreshed`);
  if (count !== providers.length) process.exitCode = 1;
}