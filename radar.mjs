export const providers = ["codex", "claude", "antigravity"];
const origin = "https://data.radarultra.com";
const kinds = new Set(["hard_reset", "banked_reset", "unknown"]);

const date = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
const text = value => typeof value === "string" ? value.trim().slice(0, 1000) : "";

function source(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function latestNotice(notices, kind, url) {
  const matching = (notices ?? []).filter(notice => notice.kinds?.includes(kind));
  return matching.find(notice => notice.sourceUrl === url) ??
    matching.sort((a, b) => Date.parse(b.authoredAt) - Date.parse(a.authoredAt))[0];
}

function excerpt(notice) {
  return text(notice?.sourceTranslations?.["zh-Hans"] || notice?.sourceText);
}

function preview(action) {
  const notice = latestNotice(action.noticeTimeline, "preview");
  const timing = action.plannedTiming;
  return {
    effects: (action.pendingEffects ?? []).filter(effect => kinds.has(effect)),
    announcedAt: date(notice?.authoredAt),
    url: source(notice?.sourceUrl),
    excerpt: excerpt(notice),
    timing: timing?.resolution === "resolved" ? {
      start: date(timing.effectiveWindow?.earliestAt),
      end: date(timing.effectiveWindow?.latestAt),
      relation: timing.relation,
      precision: timing.precision
    } : null
  };
}

export function summarize(id, document) {
  if (document?.contractVersion !== 1 || document.subjectId !== id || !date(document.generatedAt) ||
      !Array.isArray(document.pendingResetActions) || !Array.isArray(document.actions) ||
      !Array.isArray(document.statistics?.records)) {
    throw new Error("RadarUltra 数据格式已变更");
  }
  const actions = new Map(document.actions.map(action => [action.resetActionId, action]));
  const records = document.statistics.records.filter(record => date(record.at) &&
    kinds.has(record.effect) && ["execution_confirmation", "announcement"].includes(record.basis));
  if (document.statistics.records.length && !records.length) throw new Error("无法识别重置记录");
  records.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const toRecord = record => {
    const notice = latestNotice(actions.get(record.resetActionId)?.noticeTimeline, "executed", record.sourceUrl);
    return { at: record.at, effect: record.effect, basis: record.basis,
      url: source(record.sourceUrl), excerpt: excerpt(notice) };
  };
  const hardReset = records.find(record => record.effect === "hard_reset");
  const bankedReset = records.find(record => record.effect === "banked_reset");
  return {
    generatedAt: document.generatedAt,
    fetchedAt: new Date().toISOString(),
    previews: document.pendingResetActions.map(preview),
    lastHardReset: hardReset ? toRecord(hardReset) : null,
    lastBankedReset: bankedReset ? toRecord(bankedReset) : null,
    history: records.slice(0, 6).map(toRecord)
  };
}

function requestSubject(id) {
  return fetch(`${origin}/subject-resets/v1/${id}.json`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(7500)
  });
}

export async function readSubject(id) {
  const first = await requestSubject(id).catch(() => null);
  const retry = !first || first.status >= 500 || first.status === 408;
  if (retry && first?.body) await first.body.cancel().catch(() => {});
  const response = retry ? await requestSubject(id) : first;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return summarize(id, await response.json());
}
