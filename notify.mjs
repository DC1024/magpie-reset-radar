// Mail notifications for the reset radar.
//
// The plugin page runs in a sandbox whose CSP is `connect-src 'none'`, so the
// page cannot send anything. This module runs on the plugin host instead,
// right after a snapshot refresh, and speaks SMTP itself: node:tls is enough,
// and a dependency would have to be installed inside the host's Bun project.
// Only events that were not there last time are mailed, so a five-minute
// refresh does not turn into a mailbox full of the same reset.

import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { hostname } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

// Overridable so the module can be exercised against a throwaway config and a
// local SMTP sink without touching the live ones.
const configPath = process.env.RADAR_NOTIFY_CONFIG || fileURLToPath(new URL("./notify.json", import.meta.url));
const statePath = process.env.RADAR_NOTIFY_STATE || fileURLToPath(new URL("./notify-state.json", import.meta.url));
const examplePath = fileURLToPath(new URL("./notify.example.json", import.meta.url));

const labels = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };
const effects = { hard_reset: "硬重置", banked_reset: "重置卡", unknown: "未标明类型" };
const seenLimit = 500;
const retryAfterMs = 15 * 60_000;
const lastAttempts = new Map();

const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

const stamp = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? formatter.format(new Date(parsed)) : "时间未定";
};

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

// ---------------------------------------------------------------- configuration

const mailbox = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

// Accepts either a list or one string, strips any `Name <a@b>` wrapper, drops
// what is not an address, and keeps the first spelling of each duplicate.
export function recipients(value) {
  const list = Array.isArray(value) ? value : [value];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    for (const part of String(entry ?? "").split(/[\s,;、，；]+/)) {
      const wrapped = /<([^>]+)>/.exec(part);
      const address = (wrapped ? wrapped[1] : part).trim();
      if (!mailbox.test(address)) continue;
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(address);
    }
  }
  return result;
}

// Logs are the one place an address outlives the config: they get pasted into
// issues and container output, where a full recipient list is more than anyone
// needs to debug a delivery. The domain stays — a typo there is the usual cause
// — and the local part keeps only its first character.
export function maskAddress(value) {
  const [local, domain] = String(value ?? "").split("@");
  if (!domain) return "***";
  return `${local.slice(0, 1)}${local.length > 1 ? "***" : "*"}@${domain}`;
}

export const maskRecipients = list => (Array.isArray(list) ? list : []).map(maskAddress);

// `override` is what the page saved into the plugin options store: the server
// account, the recipients and the two event switches. Field by field it wins
// over notify.json, so a panel that only changed one field leaves the rest of
// the file intact — and a page that filled in everything makes the file
// unnecessary. An empty recipient list stays a deliberate "nobody" rather than
// falling back to whatever the file said.
function normalize(raw, override = null) {
  const fileSmtp = raw?.smtp && typeof raw.smtp === "object" ? raw.smtp : {};
  const savedSmtp = override?.smtp && typeof override.smtp === "object" ? override.smtp : null;
  const smtp = savedSmtp ? { ...fileSmtp, ...savedSmtp } : fileSmtp;
  if (!savedSmtp && !raw) return { problem: "还没有配置发信服务器", missing: true };
  if (!savedSmtp && raw.enabled === false) return { problem: "notify.json 里关掉了 enabled" };
  const host = String(smtp.host ?? "").trim();
  const user = String(smtp.user ?? "").trim();
  const pass = String(smtp.pass ?? "");
  const port = Number(smtp.port) || (smtp.secure === false ? 587 : 465);
  const secure = smtp.secure !== false && port !== 587;
  const from = String(smtp.from ?? "").trim() || user;
  const events = raw?.events ?? {};
  const to = Array.isArray(override?.to) ? recipients(override.to) : recipients(raw?.to);
  // "required" refuses to hand credentials to a server that offers no STARTTLS;
  // "none" exists for a local sink in tests, never for a real provider.
  const starttls = ["required", "auto", "none"].includes(smtp.starttls) ? smtp.starttls
    : (secure ? "na" : "required");
  const missing = [!host && "smtp.host", !user && "smtp.user", !pass && "smtp.pass",
    !to.length && "收件地址"].filter(Boolean);
  if (missing.length) return { problem: `缺少 ${missing.join("、")}` };
  const flag = (key, fallback) => typeof override?.events?.[key] === "boolean" ? override.events[key] : fallback;
  return {
    config: {
      host, port, secure, starttls, user, pass, from, to,
      timeout: Number(raw?.timeoutMs) > 0 ? Number(raw.timeoutMs) : 20_000,
      preview: flag("preview", events.preview !== false),
      reset: flag("reset", events.reset !== false),
      subjectPrefix: String(raw?.subjectPrefix ?? "[重置雷达]").trim() || "[重置雷达]"
    }
  };
}

export async function loadConfig(override = null) {
  let raw;
  try {
    raw = await readJson(configPath);
  } catch (error) {
    return { problem: `notify.json 读不出来：${error.message}` };
  }
  return normalize(raw, override);
}

// ------------------------------------------------------------------- SMTP client

function readerFor(socket) {
  let buffer = "";
  const waiters = [];
  let failure = null;

  const settle = () => {
    while (waiters.length) {
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const waiter = waiters[0];
      waiter.lines.push(line);
      const code = Number(line.slice(0, 3));
      if (line[3] !== "-") {
        waiters.shift();
        waiter.resolve({ code: Number.isFinite(code) ? code : 0, lines: waiter.lines });
      }
    }
  };

  const fail = error => {
    failure = error;
    while (waiters.length) waiters.shift().reject(error);
  };

  socket.on("data", chunk => {
    buffer += chunk.toString("utf8");
    settle();
  });
  socket.on("error", fail);
  socket.on("close", () => fail(failure ?? new Error("SMTP 连接被关闭")));

  return () => new Promise((resolve, reject) => {
    waiters.push({ lines: [], resolve, reject });
    settle();
  });
}

function open({ host, port, secure, timeout }) {
  return new Promise((resolve, reject) => {
    const socket = secure ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port });
    const fail = error => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(timeout, () => fail(new Error(`连接 ${host}:${port} 超时`)));
    socket.once(secure ? "secureConnect" : "connect", () => {
      socket.setTimeout(0);
      socket.removeListener("error", fail);
      resolve(socket);
    });
    socket.once("error", fail);
  });
}

const send = (socket, line) => new Promise((resolve, reject) => {
  socket.write(`${line}\r\n`, error => (error ? reject(error) : resolve()));
});

function expect(reply, codes, what) {
  if (!codes.includes(reply.code)) {
    const detail = reply.lines.join(" / ").slice(-300);
    throw new Error(`${what} 失败：${detail}`);
  }
  return reply;
}

const base64 = value => Buffer.from(value, "utf8").toString("base64");

async function authenticate(socket, read, config) {
  const plain = `AUTH PLAIN ${base64(`\u0000${config.user}\u0000${config.pass}`)}`;
  const login = async () => {
    expect(await read(), [334], "AUTH LOGIN 起手");
    await send(socket, base64(config.user));
    expect(await read(), [334], "AUTH LOGIN 用户名");
    await send(socket, base64(config.pass));
    expect(await read(), [235], "AUTH LOGIN 密码");
  };
  await send(socket, plain);
  const reply = await read();
  if (reply.code === 235) return;
  if (reply.code === 504 || reply.code === 500) return login();
  if (reply.code === 334) {
    // Some servers start AUTH PLAIN by asking for the token instead.
    await send(socket, base64(`\u0000${config.user}\u0000${config.pass}`));
    expect(await read(), [235], "AUTH PLAIN");
    return;
  }
  throw new Error(`SMTP 登录失败：${reply.lines.join(" / ").slice(-300)}`);
}

export async function sendMail(config, message) {
  const secureFirst = config.secure;
  const socket = await open({ host: config.host, port: config.port, secure: secureFirst, timeout: config.timeout });
  let current = socket;
  let read = readerFor(current);
  try {
    expect(await read(), [220], "SMTP 问候");
    const ehlo = async () => {
      await send(current, `EHLO ${hostname() || "reset-radar"}`);
      return expect(await read(), [250], "EHLO");
    };
    let greeting = await ehlo();

    if (!secureFirst && config.starttls !== "none") {
      const supports = greeting.lines.join("\n").toUpperCase();
      if (!supports.includes("STARTTLS")) {
        if (config.starttls === "required") throw new Error("服务器不支持 STARTTLS，改用 465 端口");
      } else {
        await send(current, "STARTTLS");
        expect(await read(), [220], "STARTTLS");
        const upgraded = tlsConnect({ socket: current, servername: config.host });
        await once(upgraded, "secureConnect");
        current = upgraded;
        read = readerFor(current);
        greeting = await ehlo();
      }
    }

    const authLine = greeting.lines.find(line => /AUTH[ =]/i.test(line)) ?? "";
    if (!/PLAIN|LOGIN/i.test(authLine)) throw new Error("服务器没有提供 AUTH PLAIN/LOGIN");
    await authenticate(current, read, config);

    await send(current, `MAIL FROM:<${address(config.from)}>`);
    expect(await read(), [250], "MAIL FROM");
    for (const recipient of config.to) {
      await send(current, `RCPT TO:<${address(recipient)}>`);
      expect(await read(), [250, 251], `RCPT TO ${recipient}`);
    }
    await send(current, "DATA");
    expect(await read(), [354], "DATA");
    await send(current, dotStuff(message));
    expect(await read(), [250], "投递");
    await send(current, "QUIT");
    await read().catch(() => {});
  } finally {
    current.destroy();
  }
}

const address = value => {
  const match = /<([^>]+)>/.exec(value);
  return (match ? match[1] : value).trim();
};

function dotStuff(message) {
  const body = message.split("\r\n").map(line => (line.startsWith(".") ? `.${line}` : line)).join("\r\n");
  return `${body.endsWith("\r\n") ? body : `${body}\r\n`}.\r\n`;
}

// ------------------------------------------------------------------- the message

function header(value) {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${base64(value)}?=`;
}

function wrap76(value) {
  return value.replace(/(.{76})/g, "$1\r\n");
}

function mime(config, { subject, text, html }) {
  const boundary = `radar-${randomUUID()}`;
  const recipients = config.to.join(", ");
  const head = [
    `From: ${config.from}`,
    `To: ${recipients}`,
    `Subject: ${header(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@reset-radar>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ];
  const part = (type, body) => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(base64(body)),
    ""
  ];
  return [...head, "", ...part("text/plain", text), ...part("text/html", html), `--${boundary}--`, ""].join("\r\n");
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));

function quotaLines(quotas, provider) {
  const accounts = quotas?.accounts?.[provider] ?? [];
  const lines = [];
  for (const [index, account] of accounts.entries()) {
    const name = account.account ? `账号 ${index + 1} ${account.account}` : `账号 ${index + 1}`;
    if (!account.windows.length) {
      lines.push(`${name}：暂无可用读数`);
      continue;
    }
    const windows = account.windows.slice(0, 2).map(window => {
      if (window.unlimited) return `${window.name} 不限`;
      if (Number.isFinite(window.remainingPercent)) return `${window.name} 剩 ${window.remainingPercent.toFixed(1)}%`;
      if (Number.isFinite(window.remaining)) return `${window.name} 剩 ${window.remaining}${window.unit ?? ""}`;
      if (Number.isFinite(window.balance)) return `${window.name} 余 ${window.balance}${window.unit ?? ""}`;
      return `${window.name} 读数未知`;
    });
    lines.push(`${name}：${windows.join(" · ")}`);
  }
  return lines;
}

function previewMail(event, quotas, prefix) {
  const name = labels[event.provider] ?? event.provider;
  const preview = event.preview;
  const window = preview.timing
    ? `${stamp(preview.timing.start)}${preview.timing.end && preview.timing.end !== preview.timing.start ? ` ～ ${stamp(preview.timing.end)}` : ""}`
    : "时间未定";
  const kinds = (preview.effects ?? []).map(effect => effects[effect] ?? effect).join("、") || "未标明类型";
  const excerpt = (preview.excerpt ?? "").trim();

  const subject = `${prefix} ${name} 公布新的重置预告`;
  const lines = [
    `${name} 公布了新的重置预告。`,
    "",
    `生效窗口  ${window}（北京时间）`,
    `涉及效果  ${kinds}`,
    `预告时间  ${stamp(preview.announcedAt)}`,
    ...(excerpt ? ["", "原文摘录：", excerpt] : []),
    ...(preview.url ? ["", `原文 ${preview.url}`] : []),
    ...(quotaLines(quotas, event.provider).length ? ["", "当前额度", ...quotaLines(quotas, event.provider)] : [])
  ];
  const html = [
    `<h2 style="margin:0 0 12px;font-size:16px">${escapeHtml(name)} 公布了新的重置预告</h2>`,
    `<p style="margin:0 0 8px"><strong>生效窗口</strong> ${escapeHtml(window)}（北京时间）<br>`,
    `<strong>涉及效果</strong> ${escapeHtml(kinds)}<br>`,
    `<strong>预告时间</strong> ${escapeHtml(stamp(preview.announcedAt))}</p>`,
    excerpt ? `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #d0d0d8;color:#444">${escapeHtml(excerpt)}</blockquote>` : "",
    preview.url ? `<p style="margin:12px 0"><a href="${escapeHtml(preview.url)}">查看原文</a></p>` : "",
    quotaLines(quotas, event.provider).length
      ? `<p style="margin:16px 0 4px;color:#666">当前额度</p><ul style="margin:0;padding-left:18px">${quotaLines(quotas, event.provider).map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
      : ""
  ].join("");
  return { subject, text: lines.join("\n"), html };
}

function resetMail(event, quotas, prefix) {
  const name = labels[event.provider] ?? event.provider;
  const record = event.record;
  const kind = effects[record.effect] ?? record.effect;
  const basis = record.basis === "execution_confirmation" ? "执行确认" : "公告记录";
  const excerpt = (record.excerpt ?? "").trim();

  const subject = `${prefix} ${name} 已完成${kind}`;
  const lines = [
    `${name} 已发生${kind}，重置窗口已经刷新。`,
    "",
    `时间      ${stamp(record.at)}（北京时间）`,
    `依据      ${basis}`,
    ...(excerpt ? ["", "原文摘录：", excerpt] : []),
    ...(record.url ? ["", `原文 ${record.url}`] : []),
    ...(quotaLines(quotas, event.provider).length ? ["", "当前额度", ...quotaLines(quotas, event.provider)] : [])
  ];
  const html = [
    `<h2 style="margin:0 0 12px;font-size:16px">${escapeHtml(name)} 已完成${escapeHtml(kind)}</h2>`,
    `<p style="margin:0 0 8px"><strong>时间</strong> ${escapeHtml(stamp(record.at))}（北京时间）<br>`,
    `<strong>依据</strong> ${escapeHtml(basis)}</p>`,
    excerpt ? `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #d0d0d8;color:#444">${escapeHtml(excerpt)}</blockquote>` : "",
    record.url ? `<p style="margin:12px 0"><a href="${escapeHtml(record.url)}">查看原文</a></p>` : "",
    quotaLines(quotas, event.provider).length
      ? `<p style="margin:16px 0 4px;color:#666">当前额度</p><ul style="margin:0;padding-left:18px">${quotaLines(quotas, event.provider).map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
      : ""
  ].join("");
  return { subject, text: lines.join("\n"), html };
}

// ---------------------------------------------------------------------- the diff

export function eventsFrom(subjects) {
  const events = [];
  for (const [id, subject] of Object.entries(subjects ?? {})) {
    for (const preview of subject?.previews ?? []) {
      events.push({
        key: [id, "preview", preview.announcedAt ?? "", preview.timing?.start ?? "",
          preview.timing?.end ?? "", (preview.effects ?? []).join("+")].join("|"),
        kind: "preview", provider: id, preview
      });
    }
    for (const record of [subject?.lastHardReset, subject?.lastBankedReset]) {
      if (!record?.at) continue;
      events.push({ key: `${id}|reset|${record.effect}|${record.at}`, kind: "reset", provider: id, record });
    }
  }
  return events;
}

function describe(config, state) {
  return {
    configured: true,
    smtp: `${config.host}:${config.port}`,
    recipients: config.to,
    events: { preview: config.preview, reset: config.reset },
    lastSentAt: state.lastSentAt ?? null,
    lastTestAt: state.lastTestAt ?? null,
    lastTestError: state.lastTestError ?? null
  };
}

export async function notifyChanges({ subjects, quotas, override = null }) {
  const state = (await readJson(statePath)) ?? { version: 1, seen: [] };
  const seen = new Set(Array.isArray(state.seen) ? state.seen : []);
  const events = eventsFrom(subjects);

  // The first run adopts whatever is already on screen: nobody wants yesteryear's
  // resets mailed as news.
  if (!state.seeded) {
    state.version = 1;
    state.seen = events.map(event => event.key).slice(-seenLimit);
    state.seeded = true;
    state.seededAt = new Date().toISOString();
    await writeJson(statePath, state);
    console.log(`[reset-radar] notify: seeded ${state.seen.length} events`);
    return { configured: Boolean((await loadConfig(override)).config), sent: 0, seeded: state.seen.length };
  }

  const loaded = await loadConfig(override);
  const pending = events.filter(event => !seen.has(event.key));
  const wanted = pending.filter(event => (event.kind === "preview" ? loaded.config?.preview : loaded.config?.reset));
  if (!loaded.config) {
    return { configured: false, sent: 0, pending: pending.length, problem: loaded.problem,
      lastSentAt: state.lastSentAt ?? null, lastTestAt: state.lastTestAt ?? null, lastTestError: state.lastTestError ?? null };
  }
  if (!wanted.length) return { ...describe(loaded.config, state), sent: 0, pending: 0 };

  const lastAttempt = lastAttempts.get("send") ?? Date.parse(state.lastAttemptAt ?? "") ?? 0;
  if (state.lastError && Number.isFinite(lastAttempt) && Date.now() - lastAttempt < retryAfterMs) {
    return { ...describe(loaded.config, state), sent: 0, pending: wanted.length, problem: "上次失败，稍后重试" };
  }

  const config = loaded.config;
  const mails = wanted.map(event => event.kind === "preview"
    ? previewMail(event, quotas, config.subjectPrefix)
    : resetMail(event, quotas, config.subjectPrefix));
  const subject = mails.length === 1 ? mails[0].subject : `${config.subjectPrefix} ${mails.length} 条新动态`;
  const text = mails.map(mail => mail.text).join("\n----------\n\n");
  const html = mails.length === 1 ? mails[0].html
    : `<div>${mails.map(mail => `<section style="margin:0 0 24px">${mail.html}</section>`).join("")}</div>`;

  try {
    lastAttempts.set("send", Date.now());
    await sendMail(config, mime(config, { subject, text, html }));
    for (const event of wanted) seen.add(event.key);
    state.seen = [...seen].slice(-seenLimit);
    state.lastSentAt = new Date().toISOString();
    state.lastError = null;
    state.lastAttemptAt = state.lastSentAt;
    await writeJson(statePath, state);
    console.log(`[reset-radar] notify: sent ${wanted.length} event(s) to ${config.to.length} recipient(s)`);
    return { ...describe(config, state), sent: wanted.length, pending: 0 };
  } catch (error) {
    state.lastError = error.message;
    state.lastAttemptAt = new Date().toISOString();
    await writeJson(statePath, state).catch(() => {});
    console.error("[reset-radar] notify:", error.message);
    return { ...describe(config, state), sent: 0, pending: wanted.length, problem: error.message };
  }
}

// Pressed from the page: the reader just typed an address and wants to know the
// chain works before a real reset depends on it. Deliberately outside the
// retry backoff — a person asked once, by hand.
export async function sendTestMail({ override = null } = {}) {
  const loaded = await loadConfig(override);
  const state = (await readJson(statePath)) ?? { version: 1, seen: [] };
  if (!loaded.config) {
    // Recorded rather than dropped: the reader pressed a button and the page has
    // to be able to say why nothing arrived.
    state.lastTestAt = new Date().toISOString();
    state.lastTestError = `没有发信配置：${loaded.problem ?? "未配置"}`;
    await writeJson(statePath, state).catch(() => {});
    return { ok: false, at: state.lastTestAt, problem: state.lastTestError };
  }
  const config = loaded.config;
  const when = new Date().toISOString();
  const text = [
    "这是一封测试邮件，重置雷达已经可以发信。",
    "",
    `发信服务器  ${config.host}:${config.port}（${config.secure ? "TLS" : "STARTTLS"}）`,
    `发信账号    ${config.user}`,
    `收件人      ${config.to.join("、")}`,
    `发送时间    ${stamp(when)}（北京时间）`,
    "",
    "之后有新的公开重置预告或重置完成时，会按收件地址旁的两个开关发到这里。",
    "改收件地址：Magpie → 重置雷达 → 页面右上角「邮件设置」。"
  ].join("\n");
  try {
    await sendMail(config, mime(config, {
      subject: `${config.subjectPrefix} 测试邮件`,
      text,
      html: `<h2 style="margin:0 0 12px;font-size:16px">重置雷达测试邮件</h2><p>这封邮件说明 SMTP 配置可用，之后有新预告或重置完成时会发到这里。</p><pre style="color:#555;font-size:12px">${escapeHtml(text)}</pre>`
    }));
    state.lastTestAt = when;
    state.lastTestError = null;
    await writeJson(statePath, state).catch(() => {});
    console.log("[reset-radar] notify: test mail →", maskRecipients(config.to).join(", "));
    return { ok: true, at: when, to: config.to };
  } catch (error) {
    state.lastTestAt = when;
    state.lastTestError = error.message;
    await writeJson(statePath, state).catch(() => {});
    console.error("[reset-radar] notify: test failed:", error.message);
    return { ok: false, at: when, problem: error.message, to: config.to };
  }
}

// The host reloads the plugin whenever plugins.json changes, which throws away
// everything the module remembered — including "that test request was already
// served". The marker therefore lives in the state file: whichever instance
// sees a newer notifyPingAt claims it, so a reload can neither serve the same
// press twice nor mistake it for one that arrived before the instance existed.
export async function claimTestPing(at) {
  const value = Number(at) || 0;
  if (!value) return false;
  const state = (await readJson(statePath)) ?? { version: 1, seen: [] };
  if (value <= (Number(state.pingedAt) || 0)) return false;
  state.pingedAt = value;
  await writeJson(statePath, state).catch(() => {});
  return true;
}

export async function notifyStatus(override = null) {
  const loaded = await loadConfig(override);
  const state = (await readJson(statePath)) ?? {};
  return {
    configured: Boolean(loaded.config),
    problem: loaded.config ? null : loaded.problem,
    smtp: loaded.config ? `${loaded.config.host}:${loaded.config.port}${loaded.config.secure ? " tls" : " starttls"}` : null,
    recipients: loaded.config?.to ?? [],
    events: loaded.config ? { preview: loaded.config.preview, reset: loaded.config.reset } : null,
    lastSentAt: state.lastSentAt ?? null,
    lastError: state.lastError ?? null,
    lastTestAt: state.lastTestAt ?? null,
    lastTestError: state.lastTestError ?? null,
    seen: Array.isArray(state.seen) ? state.seen.length : 0
  };
}

// ----------------------------------------------------------------------------- cli

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const argument = process.argv[2] ?? "--status";
  const read = path => readFile(path, "utf8").catch(() => null);

  if (argument === "--status") {
    // Masked here rather than in notifyStatus(): the API stays faithful for
    // callers, while the copy people paste into a chat leaves addresses behind.
    const status = await notifyStatus();
    console.log(JSON.stringify({ ...status, recipients: maskRecipients(status.recipients) }, null, 2));
  } else if (argument === "--example") {
    console.log(await read(examplePath) ?? "(no example)");
  } else if (argument === "--test") {
    const result = await sendTestMail();
    if (result.ok) console.log("已发送测试邮件 →", maskRecipients(result.to).join(", "));
    else {
      console.error("配置不完整或发送失败：", result.problem);
      process.exitCode = 2;
    }
  } else if (argument === "--reset-state") {
    await unlink(statePath).catch(() => {});
    console.log("已清空 notify-state.json，下一次检查会重新播种，不补发历史。");
  } else {
    console.log("用法：node notify.mjs [--status|--test|--example|--reset-state]");
  }
}
