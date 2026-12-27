"use strict";

// LINE公式アカウントの「今月の送信通数」と、送信を断られた理由の扱い（純粋関数のみ）。
// 2026-12-26、月の通数の上限に達してLINE送信がすべて429で止まったが、画面には「LINE_429」としか
// 出ず、上限に近づいていることも分からなかった。理由を日本語で出し、上限の前に知らせるための判定。

const LINE_MONTHLY_LIMIT = "LINE_MONTHLY_LIMIT";
const LEVEL = { NONE: 0, WARN: 1, NEAR: 2, REACHED: 3 };
const RENOTIFY_REACHED_MS = 6 * 60 * 60 * 1000;
const JST_MS = 9 * 60 * 60 * 1000;

// 429 には「月の通数の上限」と「短時間の送りすぎ」がある。本文の message で見分ける。
function lineSendErrorCode(status, bodyText) {
  if (Number(status) === 429 && /monthly limit/i.test(String(bodyText || ""))) return LINE_MONTHLY_LIMIT;
  return "LINE_" + status;
}

// スタッフ向けの説明。固有の説明が無いコードは空文字（呼び出し側の既存文言を使う）。
function lineSendErrorText(code) {
  const c = String(code || "");
  if (c === LINE_MONTHLY_LIMIT) return "LINE公式アカウントの今月の送信数が上限に達したため、LINE側で送信が止められています。患者様には届いていません。LINE公式アカウントの管理画面でプランまたは追加メッセージの上限を上げると送れるようになります（一斉配信の処理中などで一時的に止まっている場合は、配信が終わると戻ります）。お急ぎの場合はメールやお電話でご連絡ください。";
  if (c === "LINE_429") return "LINE側で送信数の制限がかかっています。患者様には届いていません。少し待ってからもう一度お試しください。続く場合は、LINE公式アカウントの今月の送信数をご確認ください。";
  if (c === "LINE_401" || c === "LINE_403") return "LINEとの接続設定が無効になっています。患者様には届いていません。連携設定のLINEをご確認ください。";
  if (/^LINE_5\d\d$/.test(c)) return "LINE側で一時的な障害が起きている可能性があります。LINEのトーク画面で届いていないことを確認してから、もう一度お試しください。";
  return "";
}

function jstMonthInfo(now) {
  const d = new Date(Number(now) + JST_MS);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const start = Date.UTC(y, m, 1) - JST_MS, end = Date.UTC(y, m + 1, 1) - JST_MS;
  return { month: y + "-" + String(m + 1).padStart(2, "0"), start, end };
}

// quota: { type:"limited"|"none", value? } / consumption: { totalUsage }
function parseLineQuota(quota, consumption) {
  const used = Number(consumption && consumption.totalUsage);
  if (!quota || !consumption || !Number.isFinite(used) || used < 0) return null;
  if (quota.type === "none") return { limit: null, used };
  const limit = Number(quota.value);
  if (quota.type !== "limited" || quota.value == null || !Number.isFinite(limit) || limit < 0) return null;
  return { limit, used };
}

// このままのペースで上限に達する時刻。今月中に達しない・判断できない時は 0。
function forecastLimitAt(limit, used, now) {
  const { start, end } = jstMonthInfo(now);
  if (limit == null || used <= 0 || used >= limit) return 0;
  const elapsed = Number(now) - start;
  if (elapsed <= 0) return 0;
  const at = start + elapsed * (limit / used);
  return at < end ? at : 0;
}

function lineQuotaLevel(state, now) {
  const { limit, used, blocked } = state;
  if (blocked) return LEVEL.REACHED;
  if (limit == null || used == null || !Number.isFinite(Number(used))) return LEVEL.NONE;
  if (used >= limit) return LEVEL.REACHED;
  if (used >= limit * 0.95) return LEVEL.NEAR;
  if (used >= limit * 0.8) return LEVEL.WARN;
  if (used >= limit * 0.5 && forecastLimitAt(limit, used, now)) return LEVEL.WARN;
  return LEVEL.NONE;
}

// 同じ月・同じ上限では、段階が上がった時に1回だけ知らせる。
// prev は保存済みの { month, limit, level, reachedAt }。戻り値の record を保存する。
function nextQuotaNotice(prev, state, now) {
  const { month } = jstMonthInfo(now);
  const level = lineQuotaLevel(state, now);
  const limit = state.limit == null ? null : Number(state.limit);
  const same = !!prev && prev.month === month && (prev.limit === limit || limit == null || prev.limit == null);
  const before = same ? Number(prev.level || 0) : LEVEL.NONE;
  const reachedAt = same ? Number(prev.reachedAt || 0) : 0;
  const repeated = level === LEVEL.REACHED && level > before && reachedAt && now - reachedAt < RENOTIFY_REACHED_MS;
  const notify = level > before && !repeated;
  // 段階は下げない（ペースの見込みが上下するたびに再通知しない）。送信が再開した時は resumed で下げる。
  // 6時間以内で知らせを見送った時は段階を上げない。止まったままなら、6時間後の確認で知らせる。
  const kept = repeated ? before : state.resumed ? level : Math.max(level, before);
  return {
    notify, level,
    record: { month, limit: limit == null && same ? prev.limit : limit, level: kept, reachedAt: notify && level === LEVEL.REACHED ? now : reachedAt }
  };
}

function formatCount(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }

function lineQuotaMessage(state, now, accountName) {
  const level = lineQuotaLevel(state, now);
  const who = accountName ? "（" + accountName + "）" : "";
  const counts = state.limit != null && state.used != null && Number.isFinite(Number(state.used)) ? formatCount(state.used) + "／" + formatCount(state.limit) + "通" : "";
  const action = "LINE公式アカウントの管理画面で、プランまたは追加メッセージの上限を確認してください。";
  // 一斉配信などの予定通数が一時的に確保されている間は、上限の前でも同じ理由で断られる
  if (level === LEVEL.REACHED && counts && state.used < state.limit) return "患者様へLINEを送れません" + who + "。LINE側で今月の送信数の上限として止められています（" + counts + "）。一斉配信の処理中などで一時的に止まっている可能性があります。続く場合は、" + action;
  if (level === LEVEL.REACHED) return "LINE" + who + "の今月の送信数が上限に達し、患者様へLINEを送れません" + (counts ? "（" + counts + "）" : "") + "。" + action + "上限を上げない場合は、翌月になるまで送れない可能性があります。";
  if (level === LEVEL.NONE) return "";
  const at = forecastLimitAt(state.limit, state.used, now);
  const d = at ? new Date(at + JST_MS) : null;
  const pace = d ? "このペースでは" + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日ごろ上限に達し、" : "上限に達すると、";
  return "LINE" + who + "の今月の送信数が" + (level === LEVEL.NEAR ? "まもなく上限です" : "上限に近づいています") + "（" + counts + "）。" + pace + "患者様へLINEを送れなくなります。" + action;
}

module.exports = { LINE_MONTHLY_LIMIT, LEVEL, lineSendErrorCode, lineSendErrorText, jstMonthInfo, parseLineQuota, forecastLimitAt, lineQuotaLevel, nextQuotaNotice, lineQuotaMessage };
