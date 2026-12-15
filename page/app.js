const names = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };
const effects = { hard_reset: "硬重置", banked_reset: "重置卡", unknown: "类型未标明" };
const brands = new Set(["codex", "claude", "antigravity"]);
const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const statusLine = document.querySelector("#status");
const refreshButton = document.querySelector("#refresh");
const container = document.querySelector("#providers");
let renderedRadar;
const providerNames = Object.entries(names);

// Which providers this reader actually uses is a setting of the reading, not of
// the data: hiding one leaves its quota and reset snapshot untouched, it only
// stops drawing the card. Stored as the hidden set, so a provider added later
// starts visible.
//
// Magpie serves plugin pages in a sandboxed frame ("allow-scripts" only), where
// reading localStorage, sessionStorage, cookies or IndexedDB throws a
// SecurityError — the setting would silently reset on every open there. The
// host's own per-plugin options store is the one channel the sandbox leaves
// open, so that is where the setting lives whenever the bridge is present;
// localStorage remains the fallback for the page opened on its own.
const hiddenKey = "magpie-reset-radar:hidden";
const hostOptions = () => globalThis.magpie?.options ?? null;

function sanitize(list) {
  return new Set(Array.isArray(list) ? list.filter(id => Object.hasOwn(names, id)) : []);
}

async function readHidden() {
  const api = hostOptions();
  if (api) {
    try {
      await Promise.resolve(globalThis.magpie.ready).catch(() => {});
      const options = await api.get();
      if (options && typeof options === "object") return sanitize(options.hidden);
    } catch {}
  }
  try {
    return sanitize(JSON.parse(localStorage.getItem(hiddenKey) || "[]"));
  } catch {
    return new Set();
  }
}

let hidden = new Set();
const shown = id => !hidden.has(id);
const visibleNames = () => providerNames.filter(([id]) => shown(id));

// Options are a whole object, so a write merges into what is already there
// instead of dropping keys another feature may have stored. Writes are chained
// so two quick clicks cannot land out of order.
let writing = Promise.resolve();
function saveHidden() {
  const ids = [...hidden];
  writing = writing.then(() => writeHidden(ids)).catch(() => {});
  return writing;
}

async function writeHidden(ids) {
  const api = hostOptions();
  if (api) {
    try {
      const current = await api.get();
      if (current && typeof current === "object") {
        const next = { ...current };
        if (ids.length) next.hidden = ids; else delete next.hidden;
        await api.set(next);
        return;
      }
    } catch {}
  }
  try {
    if (ids.length) localStorage.setItem(hiddenKey, JSON.stringify(ids));
    else localStorage.removeItem(hiddenKey);
  } catch {}
}

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (content != null) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function providerHeading(id, name) {
  const heading = node("h2", null, "provider-name");
  const logo = node("img", null, "provider-logo");
  logo.src = `${id}.svg`;
  logo.alt = "";
  logo.width = 24;
  logo.height = 24;
  heading.append(logo, node("span", name));
  return heading;
}

function link(label, url) {
  const element = node("a", label);
  element.href = url;
  return element;
}

// Press feedback: one delegated pointerdown throws a ripple from the exact point
// pressed inside any button or pill. The node deletes itself when the animation
// ends, and readers who asked for reduced motion get no ripples at all.
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
document.addEventListener("pointerdown", event => {
  if (event.button !== 0 || reducedMotion.matches) return;
  const target = event.target instanceof Element ? event.target.closest("button, .pill") : null;
  if (!target || target.disabled) return;
  const box = target.getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  const reach = Math.hypot(Math.max(x, box.width - x), Math.max(y, box.height - y));
  const ripple = document.createElement("span");
  ripple.className = "ripple";
  ripple.style.width = ripple.style.height = `${reach * 2}px`;
  ripple.style.left = `${x}px`;
  ripple.style.top = `${y}px`;
  ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
  target.append(ripple);
});

function format(date) {
  return formatter.format(new Date(date));
}

// The plugin host sends the mail (the sandboxed page cannot reach the network);
// this line is where the reader learns whether that is set up and working.
const notifyLine = document.querySelector("#notify");
function renderNotify(notify) {
  if (!notifyLine) return;
  if (!notify) {
    notifyLine.hidden = true;
    return;
  }
  let text;
  if (!notify.configured) text = `邮件通知未开启${notify.problem ? `（${notify.problem}）` : ""}`;
  else if (notify.problem) text = `邮件通知异常：${notify.problem}`;
  else if (notify.lastSentAt) text = `邮件通知已开启 · ${notify.recipients?.length ?? 0} 个收件地址 · 上次发送 ${format(notify.lastSentAt)}`;
  else text = `邮件通知已开启 · ${notify.recipients?.length ?? 0} 个收件地址 · 还没有需要发送的动态`;
  if (notifyLine.textContent !== text) notifyLine.textContent = text;
  notifyLine.hidden = false;
}

// ------------------------------------------------------------------ mail settings
//
// Where the mail goes is the reader's setting, so it is edited here. The SMTP
// account is not: those credentials stay in notify.json on the host and never
// pass through this page. Addresses and the two event switches are kept in the
// same host options store as the visibility switches — writing plugins.json is
// also what makes the host re-read it, so the server picks a new address up on
// its next pass without anyone touching a file.
const mailToggle = document.querySelector("#mail");
const mailPanel = document.querySelector("#mail-panel");
const displayToggle = document.querySelector("#display");
const displayPanel = document.querySelector("#display-panel");
const mailForm = document.querySelector("#mail-form");
const mailInput = document.querySelector("#mail-to");
const mailPreview = document.querySelector("#mail-preview");
const mailReset = document.querySelector("#mail-reset");
const mailSave = document.querySelector("#mail-save");
const mailTest = document.querySelector("#mail-test");
const mailStatus = document.querySelector("#mail-status");
const mailSmtp = document.querySelector("#mail-smtp");
const smtpHost = document.querySelector("#smtp-host");
const smtpPort = document.querySelector("#smtp-port");
const smtpUser = document.querySelector("#smtp-user");
const smtpPass = document.querySelector("#smtp-pass");
const smtpFrom = document.querySelector("#smtp-from");
const mailKey = "magpie-reset-radar:mail";
const mailLimit = 5;
const mailboxPattern = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
const emptySmtp = { host: "", port: "", user: "", from: "", hasPass: false };
let mailSettings = { to: [], preview: true, reset: true, smtp: { ...emptySmtp } };
let mailTesting = 0;
let mailSaving = false;

function parseRecipients(value) {
  const seen = new Set();
  const valid = [];
  const invalid = [];
  for (const entry of String(value ?? "").split(/[\s,;、，；]+/)) {
    const address = entry.trim();
    if (!address) continue;
    if (!mailboxPattern.test(address)) {
      invalid.push(address);
      continue;
    }
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(address);
  }
  return { valid, invalid };
}

function smtpSettingsFrom(source) {
  const smtp = source?.smtp && typeof source.smtp === "object" ? source.smtp : {};
  return {
    host: String(smtp.host ?? "").trim(),
    port: smtp.port ? String(smtp.port) : "",
    user: String(smtp.user ?? "").trim(),
    from: String(smtp.from ?? "").trim(),
    // The password never enters the DOM: the panel only has to know whether one
    // is already stored, so it can say "leave this blank to keep it".
    hasPass: Boolean(smtp.pass)
  };
}

function mailSettingsFrom(source) {
  const events = source?.notifyEvents ?? {};
  const listed = Array.isArray(source?.notifyTo) ? source.notifyTo.join(" ") : source?.notifyTo;
  return {
    to: parseRecipients(listed).valid,
    preview: events.preview !== false,
    reset: events.reset !== false,
    smtp: smtpSettingsFrom(source)
  };
}

async function readMailSettings() {
  const api = hostOptions();
  if (api) {
    try {
      await Promise.resolve(globalThis.magpie.ready).catch(() => {});
      const options = await api.get();
      if (options && typeof options === "object") return mailSettingsFrom(options);
    } catch {}
  }
  try {
    return mailSettingsFrom(JSON.parse(localStorage.getItem(mailKey) || "{}"));
  } catch {
    return mailSettingsFrom({});
  }
}

async function writeMailSettings(settings) {
  const api = hostOptions();
  if (api) {
    try {
      const current = await api.get();
      const next = { ...(current && typeof current === "object" ? current : {}) };
      // An empty list is written on purpose: it means "nobody", not "whatever
      // notify.json said".
      next.notifyTo = settings.to;
      next.notifyEvents = { preview: settings.preview, reset: settings.reset };
      const smtp = { ...(next.smtp && typeof next.smtp === "object" ? next.smtp : {}) };
      smtp.host = settings.smtp.host;
      smtp.port = settings.smtp.port;
      smtp.user = settings.smtp.user;
      // 465 is implicit TLS, everything else negotiates STARTTLS.
      smtp.secure = settings.smtp.port === 465;
      if (settings.smtp.from) smtp.from = settings.smtp.from;
      else delete smtp.from;
      // A blank field means "keep the stored one" — the panel has no way to
      // wipe a password, on purpose.
      if (settings.smtp.pass) smtp.pass = settings.smtp.pass;
      next.smtp = smtp;
      if (settings.test) next.notifyPingAt = Date.now();
      await api.set(next);
      return true;
    } catch {
      return false;
    }
  }
  try {
    localStorage.setItem(mailKey, JSON.stringify({
      notifyTo: settings.to, notifyEvents: { preview: settings.preview, reset: settings.reset }
    }));
    return true;
  } catch {
    return false;
  }
}

function mailNote(text, bad = false) {
  if (!mailStatus) return;
  if (mailStatus.textContent !== text) mailStatus.textContent = text;
  mailStatus.classList.toggle("is-bad", Boolean(bad) && Boolean(text));
}

function fillMailForm() {
  if (!mailInput) return;
  mailInput.value = mailSettings.to.join(", ");
  if (mailPreview) mailPreview.checked = mailSettings.preview;
  if (mailReset) mailReset.checked = mailSettings.reset;
  const smtp = mailSettings.smtp;
  if (smtpHost) smtpHost.value = smtp.host;
  if (smtpPort) smtpPort.value = smtp.port;
  if (smtpUser) smtpUser.value = smtp.user;
  if (smtpFrom) smtpFrom.value = smtp.from;
  if (smtpPass) {
    smtpPass.value = "";
    smtpPass.placeholder = smtp.hasPass ? "已保存，留空表示不改" : "邮箱授权码";
  }
  mailInput.removeAttribute("aria-invalid");
  mailNote("");
}

function setMailOpen(open) {
  if (!mailPanel || !mailToggle) return;
  mailPanel.hidden = !open;
  mailToggle.setAttribute("aria-expanded", String(open));
  if (!open) return;
  // Both panels open in the same slot above the status line; letting them
  // stack would push the cards two panels down the page.
  if (displayPanel && displayToggle) {
    displayPanel.hidden = true;
    displayToggle.setAttribute("aria-expanded", "false");
  }
  fillMailForm();
  mailInput?.focus({ preventScroll: true });
}

function setDisplayOpen(open) {
  if (!displayPanel || !displayToggle) return;
  displayPanel.hidden = !open;
  displayToggle.setAttribute("aria-expanded", String(open));
  if (!open) return;
  if (mailPanel && mailToggle) {
    mailPanel.hidden = true;
    mailToggle.setAttribute("aria-expanded", "false");
  }
  document.getElementById("visibility-codex")?.focus({ preventScroll: true });
}

async function submitMail({ test }) {
  if (mailSaving) {
    mailNote("正在保存，请稍候…");
    return;
  }
  if (!mailInput) return;
  const { valid, invalid } = parseRecipients(mailInput.value);
  if (invalid.length) {
    mailInput.setAttribute("aria-invalid", "true");
    mailNote(`不是有效地址：${invalid.slice(0, 3).join("、")}`, true);
    mailInput.focus();
    return;
  }
  if (valid.length > mailLimit) {
    mailInput.setAttribute("aria-invalid", "true");
    mailNote(`最多 ${mailLimit} 个地址，现在填了 ${valid.length} 个。`, true);
    return;
  }
  mailInput.removeAttribute("aria-invalid");
  const smtp = {
    host: smtpHost ? smtpHost.value.trim() : "",
    port: Number.parseInt(smtpPort?.value ?? "", 10) || 0,
    user: smtpUser ? smtpUser.value.trim() : "",
    from: smtpFrom ? smtpFrom.value.trim() : "",
    pass: smtpPass ? smtpPass.value.trim() : ""
  };
  // Without an account the server has nothing to send with, so the panel asks
  // for it here rather than letting a save look successful and fail later.
  const gaps = [];
  if (!smtp.host) gaps.push("SMTP 服务器");
  if (!smtp.port) gaps.push("端口");
  else if (smtp.port < 1 || smtp.port > 65_535) gaps.push("有效端口");
  if (!smtp.user) gaps.push("发信账号");
  if (!smtp.pass && !mailSettings.smtp.hasPass) gaps.push("授权码");
  if (gaps.length) {
    mailNote(`还缺：${gaps.join("、")}`, true);
    const first = !smtp.host ? smtpHost : !smtp.port ? smtpPort
      : !smtp.user ? smtpUser : smtpPass;
    first?.focus({ preventScroll: true });
    return;
  }
  const settings = {
    to: valid,
    preview: mailPreview ? mailPreview.checked : true,
    reset: mailReset ? mailReset.checked : true,
    smtp,
    test
  };
  mailSaving = true;
  for (const button of [mailSave, mailTest]) if (button) button.disabled = true;
  try {
    const saved = await writeMailSettings(settings);
    if (!saved) {
      mailNote("保存失败：宿主存储不可用，刷新后设置不会保留。", true);
      return;
    }
    mailSettings = {
      to: valid,
      preview: settings.preview,
      reset: settings.reset,
      smtp: {
        host: smtp.host, port: String(smtp.port), user: smtp.user, from: smtp.from,
        hasPass: Boolean(smtp.pass) || mailSettings.smtp.hasPass
      }
    };
    if (smtpPass) {
      smtpPass.value = "";
      smtpPass.placeholder = mailSettings.smtp.hasPass ? "已保存，留空表示不改" : "邮箱授权码";
    }
    if (test) mailTesting = Date.now();
    mailNote(test ? "已保存，正在发送测试邮件…" : "已保存，服务端正在重读。");
    // The host re-reads plugins.json on its own beat and the snapshot lands a few
    // seconds later; look again instead of hoping the reader waits for the timer.
    // Deliberately unconditional: a reader who pressed "send a test" and then
    // switched tabs still expects the answer to be there when they come back.
    for (const delay of [3000, 6000, 10000, 15000, 22000, 30000, 40000, 55000]) {
      setTimeout(() => loadRadar(), delay);
    }
  } finally {
    mailSaving = false;
    for (const button of [mailSave, mailTest]) if (button) button.disabled = false;
  }
}

// Server-side facts (which SMTP account, whether the test arrived) come back in
// the snapshot; the panel only reads them.
function renderMailMeta(notify) {
  if (mailSmtp) {
    const text = notify?.configured
      ? `经 ${notify.smtp} 发出 · 当前 ${notify.recipients?.length ?? 0} 个收件地址`
      : `发信服务器未配好${notify?.problem ? `：${notify.problem}` : ""}`;
    if (mailSmtp.textContent !== text) mailSmtp.textContent = text;
  }
  if (!notify?.lastTestAt || !mailTesting) return;
  const tested = Date.parse(notify.lastTestAt) || 0;
  if (tested < mailTesting - 5000) return;
  const failed = Boolean(notify.lastTestError);
  mailNote(failed ? `测试邮件失败：${notify.lastTestError}` : `测试邮件已发出 · ${format(notify.lastTestAt)}`, failed);
  mailTesting = 0;
}

function elapsed(date) {
  const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

function planTime(timing) {
  if (!timing?.end && !timing?.start) return "未公布具体时间";
  if (timing.relation === "deadline") return `${format(timing.end || timing.start)} 前`;
  if (timing.relation === "not_before" && timing.start) return `${format(timing.start)} 起`;
  if (timing.start && timing.end && timing.start !== timing.end) {
    return `${format(timing.start)} 至 ${format(timing.end)}`;
  }
  return `${format(timing.start || timing.end)}${timing.precision === "approximate" ? " 左右" : ""}`;
}

function countdownState(timing, now) {
  const start = Date.parse(timing.start);
  const end = Date.parse(timing.end);
  const point = Number.isFinite(start) ? start : end;
  if (!Number.isFinite(point)) return { label: "待确认" };

  if (timing.relation === "deadline") {
    const target = Number.isFinite(end) ? end : start;
    return now < target ? { target, label: "距预告截止" } : { label: "预告时段已过，待确认" };
  }
  if (timing.relation === "not_before" && Number.isFinite(start)) {
    return now < start ? { target: start, label: "距预告最早时间" } : { label: "已到预告最早时间，待确认" };
  }
  if (Number.isFinite(start) && end > start) {
    if (now < start) return { target: start, label: "距预告开始" };
    if (now < end) return { target: end, label: "距预告时段结束" };
    return { label: "预告时段已过，待确认" };
  }
  return now < point ? { target: point, label: timing.precision === "approximate" ? "距预告时间约" : "距预告时间" } :
    { label: "已到预告时间，待确认" };
}

function remainingTime(milliseconds) {
  const total = Math.ceil(milliseconds / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  const padded = value => String(value).padStart(2, "0");
  return [days ? `${days} 天` : "", total >= 3600 ? `${padded(hours)} 小时` : "",
    total >= 60 ? `${padded(minutes)} 分` : "", `${padded(total % 60)} 秒`].filter(Boolean).join(" ");
}

function updateCountdown(element, now) {
  const { target, label } = countdownState(element.dataset, now);
  const counting = target !== undefined;
  const text = counting ? `${label} ${remainingTime(target - now)}` : label;
  if (element.textContent !== text) element.textContent = text;
  element.classList.toggle("is-counting", counting);
}

function previewCountdown(timing, now) {
  if (!timing?.start && !timing?.end) return node("p", "待确认", "detail");
  const line = node("p", null, "reset-countdown");
  for (const key of ["start", "end", "relation", "precision"]) {
    if (timing[key] != null) line.dataset[key] = timing[key];
  }
  updateCountdown(line, now);
  return line;
}

function refreshCountdowns() {
  const now = Date.now();
  for (const element of container.querySelectorAll(".reset-countdown")) updateCountdown(element, now);
  for (const element of container.querySelectorAll(".quota-countdown")) updateQuotaCountdown(element, now);
}

function detail(text, url) {
  const line = node("p", text, "detail");
  if (url) line.append(text ? " · " : "", link("原公告", url));
  return line;
}

function previewCard(preview, now) {
  const article = node("article", null, "preview");
  const type = preview.effects.map(effect => effects[effect]).filter(Boolean).join("、");
  article.append(node("strong", planTime(preview.timing)));
  if (type) article.append(node("span", type, "reset-status"));
  article.append(previewCountdown(preview.timing, now));
  const published = preview.announcedAt ? `${format(preview.announcedAt)} 发布` : "";
  if (published || preview.url) article.append(detail(published, preview.url));
  if (preview.excerpt) article.append(node("p", preview.excerpt, "quote"));
  return article;
}

function recordCard(record) {
  const article = node("article", null, "record");
  article.append(node("strong", format(record.at)), detail(
    `${record.basis === "execution_confirmation" ? "确认公告" : "公告记录"} · ${elapsed(record.at)}`, record.url));
  return article;
}

function history(records, open) {
  const details = node("details", null, "history");
  details.open = open;
  details.append(node("summary", `最近 ${records.length} 条重置记录`));
  const list = node("ul");
  for (const record of records) {
    const row = node("li");
    row.dataset.effect = record.effect;
    row.append(node("strong", effects[record.effect]), detail(
      `${format(record.at)} · ${record.basis === "execution_confirmation" ? "确认公告" : "公告记录"}`, record.url));
    if (record.excerpt) row.append(node("p", record.excerpt, "quote"));
    list.append(row);
  }
  details.append(list);
  return details;
}

function section(title, ...content) {
  const result = node("section");
  result.append(node("h3", title), ...content);
  return result;
}

const visibilitySlot = document.querySelector("#visibility");
let reportHeight = () => {};
// Both surfaces show the same three switches, so a provider hidden on the page
// is hidden in the overview panel too. On the page they live inside the 显示设置
// panel and borrow the mail panel's fieldset look; the overview slot has no
// room for a panel, so it keeps its one-line row.
function renderVisibility() {
  if (!visibilitySlot) return;
  const focused = document.activeElement?.id?.startsWith("visibility-") ? document.activeElement.id : null;
  const inPanel = Boolean(visibilitySlot.closest(".panel"));
  const group = node(inPanel ? "fieldset" : "div", null, inPanel ? "mail-events" : "visibility");
  if (inPanel) {
    group.append(node("legend", "显示的供应商"));
  } else {
    const title = node("span", "显示", "visibility-title");
    title.id = "visibility-title";
    group.setAttribute("role", "group");
    group.setAttribute("aria-labelledby", title.id);
    group.append(title);
  }
  for (const [id, name] of providerNames) {
    const input = node("input");
    input.type = "checkbox";
    input.id = `visibility-${id}`;
    input.checked = shown(id);
    input.addEventListener("change", () => toggleProvider(id, input.checked));
    const item = node("label", null, inPanel ? null : "visibility-item");
    item.append(input, node("span", name));
    group.append(item);
  }
  visibilitySlot.replaceChildren(group);
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
}

function toggleProvider(id, show) {
  if (show) hidden.delete(id);
  else hidden.add(id);
  saveHidden();
  renderVisibility();
  renderCurrent();
}

function hiddenAll() {
  const block = node("div", null, "visibility-empty");
  block.append(node("p", "已隐藏全部供应商，额度与重置仍在后台刷新。", "detail"));
  const restore = node("button", "全部显示");
  restore.type = "button";
  restore.addEventListener("click", () => {
    hidden = new Set();
    saveHidden();
    renderVisibility();
    renderCurrent();
  });
  block.append(restore);
  return block;
}

// A changed hidden set has to force a full render: the incremental path in
// loadRadar only replaces cards that are already on screen.
const radarKey = data => `${data?.checkedAt || ""}|${visibleNames().map(([id]) => id).join(",")}`;

function renderCurrent() {
  if (!globalThis.resetRadar) return;
  if (refreshButton) renderRadar(globalThis.resetRadar, globalThis.resetRadarQuotas, Date.now());
  else {
    renderUsage(globalThis.resetRadar, globalThis.resetRadarQuotas);
    reportHeight();
  }
}

function renderRadar(data, quotas, now) {
  const active = document.activeElement;
  const previousCard = active?.closest(".provider");
  const panels = visibleNames().map(([id, name]) => {
    const subject = data?.subjects?.[id];
    const panel = node("section", null, "provider");
    panel.id = id;
    const header = node("header", null, "provider-header");
    header.append(providerHeading(id, name));
    if (subject?.stale && subject.fetchedAt) {
      const meta = node("div", null, "muted");
      meta.append(node("small", `刷新失败 · 缓存 ${format(subject.fetchedAt)}`));
      header.append(meta);
    }
    const body = node("div", null, "radar-provider-body");
    const resets = node("div", null, "radar-resets");
    body.append(radarQuota(quotas, id, now), resets);
    panel.append(header, body);
    if (!subject?.fetchedAt) {
      resets.append(node("p", "暂时无法获取公开重置记录。", "detail"));
      return panel;
    }
    const overview = node("div", null, "reset-overview");
    const recent = node("div", null, "recent-resets");
    const missing = message => node("p", message, "detail empty-state");
    const previews = subject.previews.length ? subject.previews.map(preview => previewCard(preview, now)) :
      [missing("暂无公开预告")];
    recent.append(
      section("上次硬重置", subject.lastHardReset ? recordCard(subject.lastHardReset) : missing("暂无记录")),
      section("上次重置卡", subject.lastBankedReset ? recordCard(subject.lastBankedReset) : missing("暂无记录")));
    overview.append(section("重置预告", ...previews), recent);
    resets.append(overview);
    if (subject.history.length) {
      resets.append(history(subject.history, document.getElementById(id)?.querySelector("details")?.open));
    }
    return panel;
  });
  container.replaceChildren(...(panels.length ? panels : [hiddenAll()]));
  renderedRadar = radarKey(data);
  if (previousCard) {
    const current = document.getElementById(previousCard.id);
    if (!current) return;
    const target = active.matches("summary") ? current.querySelector("summary") :
      [...current.querySelectorAll("a")].find(anchor => anchor.href === active.href);
    target?.focus({ preventScroll: true });
  }
}

function radarQuota(data, id, now) {
  const block = usageQuota(data, id, now);
  block.className = "radar-quota";
  return block;
}

const numbers = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const quotaAge = 10 * 60_000;

// The panel is read at a glance, so an account is named by its pool plus enough
// of the address to tell two of them apart, never the whole address.
function accountLabel(value) {
  const text = String(value || "").trim();
  const at = text.indexOf("@");
  return at > 3 ? `${text.slice(0, 3)}…${text.slice(at)}` : text;
}

function windowName(name) {
  return name.replace(/\b5 hours\b/g, "5 小时").replace(/\b7 days\b/g, "7 天");
}

// Minutes are all a five-hour window needs; seconds only earn their space in
// the last hour, when "how long left" turns into "can I finish this".
function quotaRemaining(milliseconds) {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (days) return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (total >= 3600) return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (total >= 60) return `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`;
  return `${seconds} 秒`;
}

function updateQuotaCountdown(element, now) {
  const left = Number(element.dataset.left) - (now - Number(element.dataset.loaded));
  const due = !(left > 0);
  const text = due ? "已到刷新时间，等待新读数" : `还剩 ${quotaRemaining(left)}`;
  if (element.textContent !== text) element.textContent = text;
  element.classList.toggle("is-due", due);
  element.classList.toggle("is-soon", !due && left <= 30 * 60_000);
}

function quotaCountdown(left, now) {
  const line = node("span", null, "quota-countdown");
  line.dataset.left = String(Math.round(left));
  line.dataset.loaded = String(now);
  updateQuotaCountdown(line, now);
  return line;
}

function quotaRow(window, now, cached, snapshotAt, provider) {
  const listItem = node("li");
  const row = node("div", null, "usage-window");
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const expired = Number.isFinite(resetAt) && resetAt <= now;
  // Both ends of this subtraction are timestamps from the machine that wrote
  // the snapshot, so the countdown inherits that machine's clock instead of
  // this browser's — a reader whose clock is minutes off still sees the window
  // close when the provider says it does.
  const left = Number.isFinite(resetAt) ? resetAt - (Number.isFinite(snapshotAt) ? snapshotAt : now) : NaN;
  const unit = window.unit ? ` ${window.unit}` : "";
  let value = "额度未知";
  if (expired) value = "待更新";
  else if (window.unlimited) value = "不限额";
  else if (window.balance !== undefined) value = `${numbers.format(window.balance)}${unit}`;
  else if (window.remaining !== undefined) value = `${numbers.format(window.remaining)} / ${numbers.format(window.limit)}${unit}`;
  else if (window.remainingPercent !== undefined) value = `${numbers.format(window.remainingPercent)}%`;
  const name = windowName(window.name) || "额度窗口";
  row.append(node("span", name), node("strong", value));
  listItem.append(row);
  if (expired || cached) listItem.classList.add("previous-reading");
  if (!expired && Number.isFinite(window.remainingPercent)) {
    // A <meter> paints its own internals and Chromium ignores background-image
    // on ::-webkit-meter-optimum-value, so a gradient was impossible there. The
    // bar is a plain box instead: the fill keeps the full ramp and is clipped
    // at the percentage, which keeps the colours in place as the window drains.
    const percent = Math.max(0, Math.min(100, window.remainingPercent));
    const bar = node("div", null, "quota-bar");
    bar.setAttribute("role", "meter");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(percent));
    bar.setAttribute("aria-label", `${name}${cached ? "上次读数" : "剩余额度"}`);
    bar.setAttribute("aria-valuetext", value);
    bar.style.setProperty("--quota-pct", String(percent));
    // Brand colours live in CSS under [data-brand]; only the three shipped
    // providers have one, anything else keeps the neutral meter colour.
    if (brands.has(provider)) bar.dataset.brand = provider;
    if (cached) bar.classList.add("quota-bar-stale");
    else if (percent <= 20) bar.classList.add("quota-bar-low");
    bar.append(node("span", null, "quota-fill"));
    listItem.append(bar);
  }
  const reset = window.resetsAt && (expired ? `刷新时间已过 · ${format(window.resetsAt)}` :
    `${cached ? "原定刷新" : "窗口刷新"} ${format(window.resetsAt)}`);
  if ((window.held && !expired) || reset) {
    const line = node("p", [window.held && !expired && "受其他窗口限制", reset].filter(Boolean).join(" · "), "detail");
    // A cached reading only knows when the window was *meant* to reset, so a
    // countdown drawn from it would be a guess wearing a clock's clothes. It
    // starts its own line: the quota column is narrow enough that inlining it
    // left a separator dangling at the end of the row.
    if (!cached && !expired && left > 0) line.append(quotaCountdown(left, now));
    listItem.append(line);
  }
  return listItem;
}

function usageQuota(data, id, now) {
  const accounts = data?.accounts?.[id];
  const snapshotAt = Date.parse(data?.checkedAt);
  const block = section("剩余额度");
  if (!accounts?.length) {
    const message = !data || data.state === "unavailable" ? "暂时无法读取额度快照" :
      data.state === "missing" ? "Magpie 暂无额度缓存" : "Magpie 暂无此供应商的额度读数";
    block.append(node("p", message, "detail"));
    return block;
  }
  for (const [index, account] of accounts.entries()) {
    const item = node("div", null, "usage-account");
    const cached = account.cached || !account.readAt || now - Date.parse(account.readAt) > quotaAge ||
      now - Date.parse(data.checkedAt) > 90_000;
    const heading = node("div", null, "usage-account-header");
    const name = account.account ? `账号 ${index + 1} · ${accountLabel(account.account)}` : `账号 ${index + 1}`;
    heading.append(node("h4", name),
      node("p", account.readAt ? `${cached ? "上次读数" : "采集于"} ${format(account.readAt)}` :
        "采集时间未知", "detail"));
    item.append(heading);
    if (account.windows.length) {
      const list = node("ul", null, "usage-windows");
      list.append(...account.windows.map(window => quotaRow(window, now, cached, snapshotAt, id)));
      item.append(list);
    } else {
      item.append(node("p", "暂无可显示的额度窗口", "detail"));
    }
    block.append(item);
  }
  return block;
}

function usageResets(subject, now) {
  const block = node("div", null, "usage-resets");
  const pending = subject?.previews?.filter(preview => preview.effects.includes("hard_reset")) ?? [];
  const upcoming = section("下次公开硬重置");
  const latest = section("上次公开硬重置");
  if (pending.length) upcoming.className = "usage-upcoming";
  for (const preview of pending) {
    const item = node("article", null, "usage-preview");
    item.append(node("strong", planTime(preview.timing), "usage-date"), previewCountdown(preview.timing, now));
    if (preview.url) item.append(detail("", preview.url));
    upcoming.append(item);
  }
  if (!pending.length) upcoming.append(node("p", subject?.fetchedAt ? "暂无公开预告" : "暂时无法读取", "detail"));
  const record = subject?.lastHardReset;
  if (record) latest.append(node("strong", format(record.at), "usage-date"),
    detail(record.basis === "execution_confirmation" ? "确认公告时间" : "公告记录时间", record.url));
  else latest.append(node("p", subject?.fetchedAt ? "暂无公开记录" : "暂时无法读取", "detail"));
  block.append(upcoming, latest);
  if (subject?.fetchedAt && (subject.stale || now - Date.parse(subject.fetchedAt) > 12 * 60_000)) {
    block.append(node("p", `公开记录缓存于 ${format(subject.fetchedAt)}`, "detail"));
  }
  return block;
}

function renderUsage(radar, quotas) {
  const now = Date.now();
  const active = document.activeElement;
  const card = active?.closest(".usage-provider");
  const next = visibleNames().map(([id, name]) => {
    const panel = node("article", null, "usage-provider");
    panel.id = id;
    panel.append(providerHeading(id, name), usageQuota(quotas, id, now), usageResets(radar?.subjects?.[id], now));
    return panel;
  });
  container.replaceChildren(...(next.length ? next : [hiddenAll()]));
  if (card && active.href) {
    const links = document.getElementById(card.id)?.querySelectorAll("a") || [];
    [...links].find(anchor => anchor.href === active.href)?.focus({ preventScroll: true });
  }
  statusLine.textContent = "账号额度取自 Magpie 缓存 · 公开重置来自 RadarUltra · 北京时间";
}

async function readSnapshot(file, variable) {
  const script = document.createElement("script");
  script.src = `${file}?refresh=${Date.now()}`;
  try {
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    const next = globalThis[variable];
    if (!next?.checkedAt) throw new Error("snapshot unavailable");
    return next;
  } finally {
    script.remove();
  }
}

let loadingUsage = false;
async function loadUsage() {
  if (loadingUsage) return;
  loadingUsage = true;
  try {
    await Promise.allSettled([readSnapshot("data.js", "resetRadar"), readSnapshot("quotas-data.js", "resetRadarQuotas")]);
    renderUsage(globalThis.resetRadar, globalThis.resetRadarQuotas);
  } finally {
    loadingUsage = false;
  }
}

async function loadRadar() {
  if (refreshButton.disabled) return;
  refreshButton.disabled = true;
  try {
    const [radarResult, quotaResult] = await Promise.allSettled([
      readSnapshot("data.js", "resetRadar"), readSnapshot("quotas-data.js", "resetRadarQuotas")
    ]);
    const now = Date.now();
    const radar = globalThis.resetRadar;
    const quotas = globalThis.resetRadarQuotas;
    if (!container.childElementCount || renderedRadar !== radarKey(radar)) {
      renderRadar(radar, quotas, now);
    } else {
      for (const [id] of visibleNames()) {
        document.getElementById(id)?.querySelector(".radar-quota")?.replaceWith(radarQuota(quotas, id, now));
      }
    }
    const radarStatus = radar ? `公开重置最近检查 ${format(radar.checkedAt)}` : "暂无公开重置快照";
    const radarDelayed = radar && (radarResult.status === "rejected" || now - Date.parse(radar.checkedAt) > 12 * 60_000);
    const quotaStatus = quotas?.state === "ready" ? `额度快照 ${format(quotas.checkedAt)}` : "暂无可用额度快照";
    const quotaDelayed = quotas?.state === "ready" && (quotaResult.status === "rejected" || now - Date.parse(quotas.checkedAt) > 90_000);
    const status = [radarStatus + (radarDelayed ? "（更新延迟）" : ""), quotaStatus + (quotaDelayed ? "（更新延迟）" : "")].join(" · ");
    if (statusLine.textContent !== status) statusLine.textContent = status;
    renderNotify(radar?.notify);
    renderMailMeta(radar?.notify);
  } finally {
    refreshButton.disabled = false;
  }
}

setInterval(refreshCountdowns, 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshCountdowns();
});
// The page and the overview panel are separate documents sharing one setting.
// With the host store there is no storage event to hear, so the setting is
// re-read whenever the frame is shown again; the event stays for the fallback.
async function resyncHidden() {
  const next = await readHidden();
  if (next.size === hidden.size && [...next].every(id => hidden.has(id))) return;
  hidden = next;
  renderVisibility();
  renderCurrent();
}

addEventListener("storage", event => {
  if (event.key !== hiddenKey && event.key !== null) return;
  resyncHidden();
});
globalThis.magpie?.onVisibility?.(visible => {
  if (visible) resyncHidden();
});

// The setting is read once, before the first draw, so a hidden provider never
// flashes in on load. Everything below waits on it.
async function start() {
  hidden = await readHidden();
  mailSettings = await readMailSettings();
  renderVisibility();

  if (displayToggle && displayPanel) {
    displayToggle.addEventListener("click", () => setDisplayOpen(displayPanel.hidden));
    displayPanel.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      setDisplayOpen(false);
      displayToggle.focus({ preventScroll: true });
    });
  }

  if (mailToggle && mailPanel && mailForm) {
    mailToggle.addEventListener("click", () => setMailOpen(mailPanel.hidden));
    // magpie serves this page in a frame sandboxed to allow-scripts alone, and a
    // sandbox without allow-forms stops a submission before the submit event is
    // dispatched — a type=submit button (and Enter, which implies one) does
    // nothing at all there. The save button is therefore a plain button and
    // Enter is handled here; both call submitMail themselves. The form listener
    // stays for the page opened on its own, where the browser does dispatch it.
    mailForm.addEventListener("submit", event => {
      event.preventDefault();
      submitMail({ test: false });
    });
    mailSave?.addEventListener("click", () => submitMail({ test: false }));
    mailInput?.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      submitMail({ test: false });
    });
    mailTest?.addEventListener("click", () => submitMail({ test: true }));
    mailPanel.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      setMailOpen(false);
      mailToggle.focus({ preventScroll: true });
    });
  }

  if (refreshButton) {
    refreshButton.addEventListener("click", loadRadar);
    loadRadar();
    setInterval(loadRadar, 30_000);
  } else {
    // The overview places this frame below its native quota cards.
    const main = document.querySelector("main");
    let height = 0;
    reportHeight = () => {
      const next = Math.ceil(main.getBoundingClientRect().height);
      if (!next || next === height) return;
      height = next;
      parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*");
    };
    new ResizeObserver(reportHeight).observe(main);
    addEventListener("resize", reportHeight);
    const refreshUsage = () => loadUsage().then(reportHeight);
    refreshUsage();
    setInterval(refreshUsage, 30_000);
  }
}

start();
