"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const lib = require("../lib/line-quota");

const source = fs.readFileSync(path.join(__dirname, "..", "migiude.js"), "utf8");
const at = (text) => Date.parse(text + "+09:00");
const MONTHLY = JSON.stringify({ message: "You have reached your monthly limit." });
const RATE = JSON.stringify({ message: "The API rate limit has been exceeded. Try again later." });

test("429は月の上限と短時間の送りすぎを分け、理由を日本語で返す", () => {
  assert.equal(lib.lineSendErrorCode(429, MONTHLY), "LINE_MONTHLY_LIMIT");
  assert.equal(lib.lineSendErrorCode(429, RATE), "LINE_429");
  assert.equal(lib.lineSendErrorCode(429, ""), "LINE_429");
  assert.equal(lib.lineSendErrorCode(400, MONTHLY), "LINE_400");
  assert.match(lib.lineSendErrorText("LINE_MONTHLY_LIMIT"), /今月の送信数が上限.*患者様には届いていません/);
  assert.match(lib.lineSendErrorText("LINE_429"), /届いていません/);
  assert.doesNotMatch(lib.lineSendErrorText("LINE_500"), /患者様には届いていません/); // 5xxは届いた可能性を否定しない
  assert.equal(lib.lineSendErrorText("LINE_400"), "");
  assert.equal(lib.lineSendErrorText(null), "");
});

test("通数の応答を読み、読めない応答は使わない", () => {
  assert.deepEqual(lib.parseLineQuota({ type: "limited", value: 5000 }, { totalUsage: 4999 }), { limit: 5000, used: 4999 });
  assert.deepEqual(lib.parseLineQuota({ type: "none" }, { totalUsage: 3 }), { limit: null, used: 3 });
  for (const bad of [[{}, { totalUsage: 1 }], [{ type: "limited" }, { totalUsage: 1 }], [{ type: "limited", value: 1 }, {}], [null, null]]) assert.equal(lib.parseLineQuota(...bad), null);
});

test("月は日本時間で区切り、このままのペースで達する日を出す", () => {
  assert.equal(lib.jstMonthInfo(at("2026-12-31T23:59:59")).month, "2026-12");
  assert.equal(lib.jstMonthInfo(at("2027-01-01T00:00:00")).month, "2027-01");
  const forecast = lib.forecastLimitAt(7000, 3500, at("2026-12-14T00:00:00")); // 13日で半分
  assert.equal(forecast, at("2026-12-27T00:00:00"));
  assert.equal(lib.forecastLimitAt(30000, 3500, at("2026-12-14T00:00:00")), 0);
});

test("段階が上がった時だけ1回知らせ、月替わり・上限変更でやり直す", () => {
  const now = at("2026-12-14T00:00:00");
  const first = lib.nextQuotaNotice(null, { limit: 7000, used: 3500 }, now);
  assert.equal(first.notify, true); assert.equal(first.level, 1);
  assert.equal(lib.nextQuotaNotice(first.record, { limit: 7000, used: 3600 }, now).notify, false);
  const near = lib.nextQuotaNotice(first.record, { limit: 7000, used: 6700 }, now);
  assert.equal(near.notify, true); assert.equal(near.level, 2);
  const reached = lib.nextQuotaNotice(near.record, { limit: 7000, used: 6900, blocked: true }, now);
  assert.equal(reached.notify, true); assert.equal(reached.level, 3);
  assert.equal(lib.nextQuotaNotice(reached.record, { limit: 7000, used: 7000, blocked: true }, now + 86400000).notify, false);
  assert.equal(lib.nextQuotaNotice(reached.record, { limit: 30000, used: 7000 }, now).notify, false);
  assert.equal(lib.nextQuotaNotice(reached.record, { limit: 30000, used: 7000 }, now).record.level, 0);
  const january = lib.nextQuotaNotice(reached.record, { limit: 7000, used: 6000 }, at("2027-01-20T00:00:00"));
  assert.equal(january.notify, true); assert.equal(january.level, 1);
  // 通数を取れないまま断られ、あとで上限が分かっても二重に知らせない
  const blind = lib.nextQuotaNotice(null, { limit: null, used: null, blocked: true }, now);
  assert.equal(blind.notify, true);
  assert.equal(lib.nextQuotaNotice(blind.record, { limit: 7000, used: 7000, blocked: true }, now + 1000).notify, false);
  // 止まり続けている間に見送った知らせは、6時間後に1回だけ出す
  const held = lib.nextQuotaNotice(Object.assign({}, reached.record, { level: 0 }), { limit: 7000, used: 7000, blocked: true }, now + 3600000);
  assert.equal(held.notify, false); assert.equal(held.record.level, 0);
  const later = lib.nextQuotaNotice(held.record, { limit: 7000, used: 7000, blocked: true }, now + 7 * 3600000);
  assert.equal(later.notify, true);
  assert.equal(lib.nextQuotaNotice(later.record, { limit: 7000, used: 7000, blocked: true }, now + 20 * 3600000).notify, false);
  // 一時的に断られて再開した直後の繰り返しは6時間あける
  const resumed = lib.nextQuotaNotice(reached.record, { limit: 7000, used: 3000, resumed: true }, now + 1000);
  assert.ok(resumed.record.level < 3);
  assert.equal(lib.nextQuotaNotice(resumed.record, { limit: 7000, used: 3000, blocked: true }, now + 2000).notify, false);
  assert.equal(lib.nextQuotaNotice(resumed.record, { limit: 7000, used: 3000, blocked: true }, now + 7 * 3600000).notify, true);
});

test("知らせの文に通数・見込み日・対応を入れる", () => {
  const now = at("2026-12-14T00:00:00");
  assert.match(lib.lineQuotaMessage({ limit: 7000, used: 3500 }, now), /3,500／7,000通.*12月27日ごろ/);
  assert.match(lib.lineQuotaMessage({ limit: null, used: null, blocked: true }, now), /上限に達し、患者様へLINEを送れません。LINE公式/);
  const reserved = lib.lineQuotaMessage({ limit: 7000, used: 3000, blocked: true }, now);
  assert.match(reserved, /3,000／7,000通.*一時的に止まっている可能性/); assert.doesNotMatch(reserved, /翌月/);
  assert.equal(lib.lineQuotaMessage({ limit: 30000, used: 3500 }, now), "");
});

// migiude.js の実コードを、LINEの応答だけ差し替えて動かす
function harness(startAt) {
  const start = source.indexOf("async function pushPatientLine("), end = source.indexOf("async function deliverText(", start);
  assert.ok(start > 0 && end > start);
  let clock = startAt, line = { push: [200, "{}"], limit: 5000, used: 100 };
  const calls = [], alerts = [], routes = {};
  class FakeDate extends Date { static now() { return clock; } }
  const account = { name: "メイン", token: "test-token", botId: "UtestBot", main: true };
  const t = { slug: "test", config: { conn: {} } };
  const context = vm.createContext(Object.assign({}, lib, {
    Date: FakeDate, JSON, Object, String, Number, Promise, AbortSignal, console: { error() {}, log() {} }, TEN: { test: t },
    app: { get: (url, _guard, handler) => { routes[url] = handler; } }, guard: null,
    lineAccounts: () => [account], lineAccountQueueKey: (a) => "bot:" + a.botId,
    alertAdd: async (_t, type, summary) => { alerts.push(summary); }, saveTenantConfig: async () => {},
    fetch: async (url) => {
      calls.push(url);
      if (url.endsWith("/push")) return new Response(line.push[1], { status: line.push[0] });
      if (line.quotaDown) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify(url.endsWith("/consumption") ? { totalUsage: line.used } : line.limit == null ? { type: "none" } : { type: "limited", value: line.limit }), { status: 200 });
    },
  }));
  vm.runInContext(source.slice(start, end), context);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  return {
    alerts, calls, line, settle, forward: (ms) => { clock += ms; },
    push: async () => { const r = await context.pushPatientLine(t, account, "Utest", [{ type: "text", text: "テスト" }]); await settle(); return r; },
    refresh: async () => { await context.refreshAllLineQuotas(); await settle(); },
    view: () => { let out; routes["/api/line-quota"]({ tenant: t }, { json: (j) => { out = j; } }); return out.accounts[0]; },
  };
}

test("上限で断られたら理由を返し、続けて失敗しても知らせは1回", async () => {
  const h = harness(at("2026-12-26T16:26:00"));
  h.line.used = 5000; h.line.push = [429, MONTHLY];
  const r = await h.push();
  assert.deepEqual([r.sent, r.status, r.sendErr], [false, 429, "LINE_MONTHLY_LIMIT"]);
  for (let i = 0; i < 5; i++) await h.push();
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0], /5,000／5,000通/);
  assert.equal(h.view().level, 3);
  assert.equal(h.calls.filter((u) => !u.endsWith("/push")).length, 2, "通数の問い合わせは5分に1回まで");
});

test("上限を上げる・送れる・月が替わる、のどれでも警告が消える", async () => {
  const raised = harness(at("2026-12-26T16:26:00"));
  raised.line.used = 5000; raised.line.push = [429, MONTHLY]; await raised.push();
  raised.line.limit = 30000; await raised.refresh();
  assert.equal(raised.view().level, 0);
  const sent = harness(at("2026-12-26T16:26:00"));
  sent.line.push = [429, MONTHLY]; await sent.push(); assert.equal(sent.view().level, 3);
  sent.line.push = [200, "{}"]; await sent.push(); assert.equal(sent.view().level, 0);
  const month = harness(at("2026-12-31T23:00:00"));
  month.line.used = 5000; month.line.push = [429, MONTHLY]; await month.push();
  month.line.quotaDown = true; month.forward(2 * 3600000); await month.refresh();
  assert.equal(month.view().level, 0); assert.equal(month.view().used, null, "先月の通数を今月の分として出さない");
  assert.equal(month.alerts.length, 1);
});

test("上限を上げた直後に1通送れたら、定期確認を待たずに警告が消える", async () => {
  const h = harness(at("2026-12-26T16:26:00"));
  h.line.used = 5000; h.line.push = [429, MONTHLY]; await h.push(); assert.equal(h.view().level, 3);
  h.line.limit = 30000; h.line.push = [200, "{}"]; h.forward(10 * 60000); await h.push();
  assert.equal(h.view().level, 0); assert.equal(h.view().limit, 30000);
  // 通数を取り直せなくても「送れません」は残さない
  const down = harness(at("2026-12-26T16:26:00"));
  down.line.used = 5000; down.line.push = [429, MONTHLY]; await down.push();
  down.line.quotaDown = true; down.line.push = [200, "{}"]; down.forward(10 * 60000); await down.push();
  assert.equal(down.view().level, 0);
  // 再起動後（断られた印が無く、通数だけで到達と判定）でも同じ
  const restarted = harness(at("2026-12-26T16:26:00"));
  restarted.line.used = 5000; await restarted.refresh(); assert.equal(restarted.view().level, 3);
  restarted.line.limit = 30000; restarted.forward(10 * 60000); await restarted.push();
  assert.equal(restarted.view().level, 0);
});

test("再開後にまた止まり続けたら知らせが抜けず、上限なしへの変更でも警告が消える", async () => {
  const h = harness(at("2026-12-10T10:00:00"));
  h.line.push = [429, MONTHLY]; await h.push(); assert.equal(h.alerts.length, 1);
  h.line.push = [200, "{}"]; h.forward(30 * 60000); await h.push();
  h.line.used = 5000; h.line.push = [429, MONTHLY]; h.forward(60 * 60000); await h.push(); assert.equal(h.alerts.length, 1);
  for (let i = 0; i < 20; i++) { h.forward(30 * 60000); await h.refresh(); }
  assert.equal(h.alerts.length, 2);
  h.line.limit = null; await h.refresh();
  assert.equal(h.view().level, 0);
});

test("同時に50件失敗しても知らせは1回、通数の確認は1組", async () => {
  const h = harness(at("2026-12-26T16:26:00"));
  h.line.used = 5000; h.line.push = [429, MONTHLY];
  await Promise.all(Array.from({ length: 50 }, () => h.push()));
  assert.equal(h.alerts.length, 1);
  assert.equal(h.calls.filter((u) => !u.endsWith("/push")).length, 2);
});

test("短時間の送りすぎは上限扱いにせず、通信できない時も落ちない", async () => {
  const h = harness(at("2026-12-10T10:00:00"));
  h.line.push = [429, RATE];
  assert.equal((await h.push()).sendErr, "LINE_429");
  assert.equal(h.alerts.length, 0); assert.equal(h.view().level, 0);
});

test("患者向けのLINE送信はすべて共通の送信処理を通し、うけつけるんへの返り値は変えない", () => {
  assert.equal((source.match(/https:\/\/api\.line\.me\/v2\/bot\/message\/push/g) || []).length, 1);
  assert.equal((source.match(/await pushPatientLine\(/g) || []).length, 4);
  assert.match(source, /pushed\.status \? "line_" \+ pushed\.status : pushed\.sendErr/);
  assert.match(source, /refreshAllLineQuotas\(\)\.catch\(\(\) => \{\}\); \}, 30 \* 60 \* 1000\)/);
  assert.match(source, /json\.sendErrText\|\|\{mail_send_pending/);
  assert.match(source, /item\.lastErrorText\|\|scheduledErrorText/);
});
