// Tests for the Strategy Lab engine, data join and reports: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  normCdf, normInv, black76, black76Delta, ivFor, strikeForDelta, strikeStep, snapStrike, t0800, dateOf, DAY_MS, rng,
  weekendFactor, HOUR_MS,
} from "../lab-math.js";
import {
  runStrategy, computeMetrics, normalizeParams, normalizeMc, runForward, buildSampler, makePath, perpSummary,
  ivSensitivity, assumptions, STRATEGIES, DEFAULTS, usableDays, halfSpreadFrac, SENSITIVITY_FACTORS, skipReasons,
} from "../lab-engine.js";
import { buildDays, fundingDay, candleDay, loadHistory, gvzWarning, loadPaper } from "../lab-data.js";
import { buildBacktestReport, buildForwardReport, buildPerpReport, buildPaperReport, renderHtml, renderMarkdown, esc, fmt } from "../lab-report.js";
import { niceTicks, barChart, lineChart } from "../lab-charts.js";

const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b} (tol ${tol})`);

// Synthetic days from 2024-01-01: price from fn(i), IV 50 %, perpetual = index, ±1 % daily range.
function makeDays(n, fn, extra = () => ({})) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = t0800("2024-01-01") + i * DAY_MS;
    const S = fn(i);
    const prevS = i ? fn(i - 1) : S;
    out.push({ date: dateOf(t), t, S, iv: 0.5, perp: S, perpHi: Math.max(S, prevS) * 1.01, perpLo: Math.min(S, prevS) * 0.99, fund: 0.0001, ...extra(i, S) });
  }
  return out;
}
const NO_COSTS = {
  fees: { option: 0, optionCap: 0, delivery: 0, perp: 0, spot: 0 },
  slip: { spread: 0, spreadOtm: 0, spreadWing: 0, minCoin: 0, perp: 0 },
};

test("normal CDF and its inverse agree", () => {
  for (const x of [-3, -1.5, -0.2, 0, 0.7, 2.4]) close(normInv(normCdf(x)), x, 1e-4); // normCdf is good to 1.5e-7 absolute
  close(normCdf(0), 0.5, 1e-7);
});

test("Black-76: put-call parity and intrinsic at expiry", () => {
  const F = 60000, K = 55000, T = 7 / 365, s = 0.6;
  close(black76("C", F, K, T, s) - black76("P", F, K, T, s), F - K, 1e-6);
  assert.equal(black76("C", F, K, 0, s), 5000);
  assert.equal(black76("P", F, K, 0, s), 0);
});

test("strikeForDelta lands on the asked delta with the skewed IV", () => {
  const model = { ivScale: 1, skewPut: 0.12, skewCall: 0.05 };
  for (const [kind, dl] of [["C", 0.2], ["P", 0.2], ["C", 0.05], ["P", 0.35]]) {
    const K = strikeForDelta(kind, dl, 60000, 7 / 365, 0.55, model);
    const iv = ivFor(model, 0.55, 60000, K, 7 / 365);
    close(Math.abs(black76Delta(kind, 60000, K, 7 / 365, iv)), dl, 1e-4);
    assert.ok(kind === "C" ? K > 60000 : K < 60000);
  }
});

test("skew: OTM puts get more IV than ATM, calls less extra than puts", () => {
  const model = { ivScale: 1, skewPut: 0.12, skewCall: 0.05 };
  const T = 7 / 365;
  assert.ok(ivFor(model, 0.5, 100, 90, T) > ivFor(model, 0.5, 100, 110, T));
  close(ivFor(model, 0.5, 100, 100, T), 0.5, 1e-12);
  close(ivFor({ ...model, ivScale: 0.8 }, 0.5, 100, 100, T), 0.4, 1e-12);
});

test("weekend factor: Saturday and Sunday opens priced lower, weekdays and no-weekend model untouched", () => {
  const m = { satScale: 0.56, sunScale: 0.8 };
  const sat = t0800("2026-12-05"); // a Saturday
  close(weekendFactor(m, sat, sat + DAY_MS), 0.56, 1e-12);
  close(weekendFactor(m, sat + DAY_MS, sat + 2 * DAY_MS), 0.8, 1e-12);
  close(weekendFactor(m, sat - DAY_MS, sat), 1, 1e-12);                    // Friday open
  close(weekendFactor(m, sat + 2 * DAY_MS, sat + 3 * DAY_MS), 1, 1e-12);   // Monday open
  close(weekendFactor(m, sat - DAY_MS, sat + 2 * DAY_MS), Math.sqrt((1 + 0.56 ** 2 + 0.8 ** 2) / 3), 1e-12);
  // A mark inside a window: Sunday 02:00 still belongs to the window opened Saturday 08:00.
  close(weekendFactor(m, sat + 18 * HOUR_MS, sat + 30 * HOUR_MS), Math.sqrt((0.56 ** 2 + 0.8 ** 2) / 2), 1e-12);
  assert.equal(weekendFactor({ satScale: 1, sunScale: 1 }, sat, sat + DAY_MS), 1);
  assert.equal(weekendFactor({}, sat, sat + DAY_MS), 1);
  assert.equal(weekendFactor(m, sat, sat), 1);
});

test("engine: 1-day options get the weekend factor, 7-day options do not", () => {
  const days = makeDays(10, () => 60000);                           // 2024-01-01 is a Monday
  const atm = { strategy: "short-strangle", strikeMode: "pct", callPct: 0, putPct: 0, ...NO_COSTS };
  const one = runStrategy(days, { ...atm, tenorDays: 1 });
  const byOpen = Object.fromEntries(one.cycles.map((c) => [c.open, c]));
  close(byOpen["2024-01-05"].legs[0].iv, 0.5 * 0.9, 1e-9);           // Friday
  close(byOpen["2024-01-06"].legs[0].iv, 0.5 * 0.9 * 0.56, 1e-9);    // Saturday
  close(byOpen["2024-01-07"].legs[0].iv, 0.5 * 0.9 * 0.8, 1e-9);     // Sunday
  const perCoin = (c) => c.premium / c.qty;
  close(perCoin(byOpen["2024-01-06"]) / perCoin(byOpen["2024-01-05"]), 0.56, 0.005);
  const week = runStrategy(days, { ...atm, tenorDays: 7 });
  const weekly = week.cycles.find((c) => c.open === "2024-01-01");   // its life spans Saturday and Sunday
  close(weekly.legs[0].iv, 0.45, 1e-9);
  assert.ok(assumptions({ strategy: "short-strangle", tenorDays: 1 }).some(([k, v]) => k.startsWith("Option prices") && /priced day by day/.test(v)));
  assert.equal(assumptions({ strategy: "short-strangle", tenorDays: 7 }).some(([, v]) => /priced day by day/.test(v)), false);
});

test("half-spread by delta: wing, 20 delta and at the money, straight lines between", () => {
  const slip = DEFAULTS.slip;
  close(halfSpreadFrac(slip, 0.5), slip.spread, 1e-12);
  close(halfSpreadFrac(slip, 0.9), slip.spread, 1e-12);
  close(halfSpreadFrac(slip, -0.2), slip.spreadOtm, 1e-12);
  close(halfSpreadFrac(slip, 0.05), slip.spreadWing, 1e-12);
  close(halfSpreadFrac(slip, 0.01), slip.spreadWing, 1e-12);
  close(halfSpreadFrac(slip, 0.125), (slip.spreadWing + slip.spreadOtm) / 2, 1e-12);
  close(halfSpreadFrac(slip, 0.35), (slip.spreadOtm + slip.spread) / 2, 1e-12);
  close(halfSpreadFrac(slip, NaN), slip.spread, 1e-12);
  assert.deepEqual([DEFAULTS.model.ivScale, slip.spread, slip.spreadOtm, slip.spreadWing], [0.9, 0.02, 0.045, 0.09]);
});

test("strike grid like Deribit, snapped away from the price", () => {
  assert.equal(strikeStep(60000), 500);
  assert.equal(strikeStep(3000), 25);
  assert.equal(snapStrike("C", 63210, 60000), 63500);
  assert.equal(snapStrike("P", 56790, 60000), 56500);
  assert.equal(snapStrike("C", 63500, 60000), 63500);
});

test("fundingDay puts each hour in the 24 h window ending at 08:00 UTC", () => {
  assert.equal(fundingDay(t0800("2026-12-01")), "2026-12-01");
  assert.equal(fundingDay(t0800("2026-12-01") + 3600000), "2026-12-02");
  assert.equal(fundingDay(t0800("2026-12-01") - 3600000), "2026-12-01");
  // 2-hour candles: [previous 08:00, 08:00) belongs to the day.
  assert.equal(candleDay(t0800("2026-12-01")), "2026-12-02");
  assert.equal(candleDay(t0800("2026-12-01") - 2 * 3600000), "2026-12-01");
  assert.equal(candleDay(t0800("2026-11-30")), "2026-12-01");
});

test("normalizeParams clamps numbers and drops unknown keys", () => {
  const p = normalizeParams({ strategy: "nope", capital: "-5", callDelta: 9, evil: "<x>", fees: { option: "abc" }, carry: { filter: "x" } });
  assert.equal(p.strategy, DEFAULTS.strategy);
  assert.equal(p.capital, 100);
  assert.equal(p.callDelta, 0.6);
  assert.equal(p.fees.option, DEFAULTS.fees.option);
  assert.equal(p.carry.filter, "none");
  assert.equal("evil" in p, false);
  const mc = normalizeMc({ paths: 1e9, horizonDays: "x" });
  assert.equal(mc.paths, 5000);
  assert.equal(mc.horizonDays, 365);
});

test("cash-secured put on a flat price: income = premium, no settlement, equity = capital + premium", () => {
  const days = makeDays(60, () => 60000);
  const res = runStrategy(days, { strategy: "cash-secured-put", ...NO_COSTS });
  const prem = res.months.reduce((s, m) => s + m.premium, 0);
  assert.ok(prem > 0);
  assert.equal(res.months.reduce((s, m) => s + m.settlement, 0), 0);
  // Every cycle settled worthless, the last one is still open and marked to the model.
  const settled = res.cycles.filter((c) => c.pnl != null);
  assert.ok(settled.length >= 7);
  for (const c of settled) close(c.pnl, c.premium, 1e-6);
  const m = computeMetrics(res);
  assert.equal(m.maxDD <= 0, true);
});

test("cash-secured put: a crash through the strike pays (K − S) × size", () => {
  // Flat for 7 days, then the price falls 30 % on the first expiry.
  const days = makeDays(10, (i) => (i < 7 ? 60000 : 42000));
  const res = runStrategy(days, { strategy: "cash-secured-put", ...NO_COSTS });
  const c = res.cycles[0];
  const K = c.legs[0].K;
  close(c.settlement, -(K - 42000) * c.qty, 1e-6);
  close(c.qty, 100000 / K, 1e-9);
  assert.ok(c.pnl < 0);
});

test("covered call: a rally through the strike sells coins to pay, and the books add up", () => {
  const days = makeDays(20, (i) => (i < 7 ? 60000 : 75000));
  const res = runStrategy(days, { strategy: "covered-call", ...NO_COSTS });
  const c = res.cycles[0];
  const K = c.legs[0].K;
  close(c.settlement, -(75000 - K) * c.qty, 1e-6);
  assert.ok(res.events.some((e) => /to pay the call/.test(e.text)));
  // Without costs, equity on the expiry day = coins kept × S + cash: the call capped the gain at K.
  const startCoins = 100000 / 60000;
  const expected = startCoins * K + c.premium;
  const onExpiry = res.equity[7];
  // The next cycle's premium is already in the cash and its open call is marked to the model: net ≈ 0 at the open.
  close(onExpiry.value, expected, 1);
});

test("months: income + other = P&L, and the P&L adds up to the final equity", () => {
  const days = makeDays(200, (i) => 60000 * (1 + 0.2 * Math.sin(i / 9)));
  for (const s of STRATEGIES) {
    const res = runStrategy(days, { strategy: s.id });
    let sum = 0;
    for (const m of res.months) { close(m.income + m.other, m.pnl, 1e-6); sum += m.pnl; }
    close(sum, res.equity.at(-1).value - res.capital, 1e-6);
  }
});

test("no lookahead: a run on the first k days equals the full run's first k days", () => {
  const days = makeDays(160, (i) => 60000 * Math.exp(0.15 * Math.sin(i / 7) + 0.001 * i), (i) => ({ iv: 0.4 + 0.2 * Math.abs(Math.sin(i / 11)), fund: 0.0002 * Math.sin(i / 5) }));
  for (const s of STRATEGIES) {
    const full = runStrategy(days, { strategy: s.id, notional: 2 });
    const part = runStrategy(days.slice(0, 90), { strategy: s.id, notional: 2 });
    for (let i = 0; i < 90; i++) close(part.equity[i].value, full.equity[i].value, 1e-6);
  }
});

test("the wheel: put assigned → coins bought → call → called away → back to puts", () => {
  const days = makeDays(30, (i) => (i < 7 ? 60000 : i < 14 ? 50000 : 70000));
  const res = runStrategy(days, { strategy: "wheel", ...NO_COSTS });
  assert.equal(res.cycles[0].legs[0].kind, "P");
  assert.equal(res.cycles[1].legs[0].kind, "C");
  assert.equal(res.cycles[2].legs[0].kind, "P");
  assert.ok(res.events.some((e) => /put assigned/.test(e.text)));
  assert.ok(res.events.some((e) => /called away/.test(e.text)));
});

test("short strangle on high notional gets liquidated by a jump and stops", () => {
  const days = makeDays(20, (i) => (i < 3 ? 60000 : 120000));
  const res = runStrategy(days, { strategy: "short-strangle", notional: 5 });
  const m = computeMetrics(res);
  assert.equal(m.liquidations, 1);
  assert.equal(res.stopped, true);
  assert.equal(res.cycles.length, 1);
  const after = res.equity.slice(4).map((e) => e.value);
  assert.ok(after.every((v) => v === after[0]), "flat after the stop");
});

test("iron condor: the loss of a cycle never exceeds its max loss", () => {
  const days = makeDays(12, (i) => (i < 7 ? 60000 : 20000));
  const res = runStrategy(days, { strategy: "iron-condor" });
  const c = res.cycles[0];
  const [sc, sp, wc, wp] = c.legs;
  const width = Math.max(wc.K - sc.K, sp.K - wp.K);
  assert.ok(c.pnl >= -width * c.qty - 1e-6, `${c.pnl} vs ${-width * c.qty}`);
  assert.ok(c.pnl < 0);
  assert.equal(computeMetrics(res).liquidations, 0);
});

test("funding carry: flat prices, income = funding × size × price per day", () => {
  const days = makeDays(40, () => 50000);
  const res = runStrategy(days, { strategy: "funding-carry", ...NO_COSTS });
  const q = 100000 / (50000 * 1.5);
  const funding = res.months.reduce((s, m) => s + m.funding, 0);
  close(funding, 39 * 0.0001 * q * 50000, 1e-6);
  close(res.equity.at(-1).value, 100000 + funding, 1e-6);
});

test("funding carry with the filter stays out while funding is negative", () => {
  const days = makeDays(40, () => 50000, (i) => ({ fund: i < 20 ? -0.0002 : 0.0002 }));
  const res = runStrategy(days, { strategy: "funding-carry", carry: { filter: "funding", filterDays: 3 } });
  const opened = res.events.filter((e) => e.type === "open");
  assert.equal(opened.length, 1);
  assert.ok(opened[0].date >= days[20].date);
  assert.equal(res.months.reduce((s, m) => s + m.funding, 0) > 0, true);
});

test("funding carry is liquidated when the perpetual spikes past the collateral", () => {
  const days = makeDays(10, () => 50000, (i) => (i === 5 ? { perpHi: 50000 * 1.8 } : {}));
  const res = runStrategy(days, { strategy: "funding-carry" });
  assert.equal(computeMetrics(res).liquidations, 1);
  assert.ok(res.equity.at(-1).value < 100000);
});

test("forward simulation: same seed, same answer; bands in order", async () => {
  const days = makeDays(300, (i) => 60000 * Math.exp(0.2 * Math.sin(i / 13) + 0.05 * Math.sin(i / 3)), (i) => ({ iv: 0.45 + 0.15 * Math.sin(i / 17) }));
  const a = await runForward(days, { strategy: "cash-secured-put" }, { paths: 40, horizonDays: 90, seed: 7 });
  const b = await runForward(days, { strategy: "cash-secured-put" }, { paths: 40, horizonDays: 90, seed: 7 });
  assert.deepEqual(a.totalReturn, b.totalReturn);
  assert.equal(a.fan.length, 91);
  for (const f of a.fan) assert.ok(f.p5 <= f.p25 && f.p25 <= f.p50 && f.p50 <= f.p75 && f.p75 <= f.p95);
  assert.ok(a.probLoss >= 0 && a.probLoss <= 1);
});

test("makePath keeps IV inside the history's range and the start day as day 0", () => {
  const days = makeDays(120, (i) => 100 * Math.exp(0.03 * Math.sin(i)), (i) => ({ iv: 0.3 + 0.4 * (i % 2) }));
  const s = buildSampler(days);
  const path = makePath(s, days.at(-1), 200, 5, rng(3), 0);
  assert.equal(path.length, 201);
  assert.equal(path[0].S, days.at(-1).S);
  for (const d of path) assert.ok(d.iv >= 0.3 - 1e-12 && d.iv <= 0.7 + 1e-12);
});

test("buildDays joins the sources on the date and the 08:00 candle", () => {
  const parts = {
    delivery: new Map([["2024-01-01", 100], ["2024-01-02", 110], ["2020-01-01", 5]]),
    dvol: new Map([["2024-01-01", 0.5], ["2024-01-02", 0.55]]),
    candles: new Map([["2024-01-01", [101, 120, 90, 12]], ["2024-01-02", [109, 115, 105, 12]]]),
    funding: new Map([["2024-01-02", [0.0003, 24, null]], ["2024-01-01", [0.0001, 12, 99]]]),
  };
  const days = buildDays(parts);
  assert.equal(days.length, 2);
  assert.deepEqual(days[1], { date: "2024-01-02", t: t0800("2024-01-02"), S: 110, iv: 0.55, perp: 109, perpHi: 115, perpLo: 105, fund: 0.0003, idx: null });
  assert.equal(days[0].fund, null, "a day with under 20 hours of funding has none");
  assert.equal(days[0].idx, 99);
});

test("loadHistory pages through Deribit and then reads the cache", async () => {
  const calls = [];
  const now = t0800("2021-03-30") + 3600000;
  const fake = async (url) => {
    const u = new URL(url);
    const m = u.pathname.split("/").pop();
    calls.push(m);
    let result;
    if (m === "get_delivery_prices") {
      const off = Number(u.searchParams.get("offset"));
      const all = [];
      for (let i = 0; i < 7; i++) all.push({ date: dateOf(t0800("2021-03-30") - i * DAY_MS), delivery_price: 50000 + i });
      result = { data: all.slice(off, off + 100), records_total: all.length };
    } else if (m === "get_volatility_index_data") {
      result = { data: [0, 1, 2, 3, 4, 5, 6].map((i) => [Date.UTC(2021, 2, 24 + i), 80, 81, 79, 80]), continuation: null };
    } else if (m === "get_tradingview_chart_data") {
      const a = Number(u.searchParams.get("start_timestamp"));
      const b = Number(u.searchParams.get("end_timestamp"));
      const ticks = [];
      for (let t = Math.ceil(a / 7200000) * 7200000; t <= b; t += 7200000) ticks.push(t);
      result = { status: "ok", ticks, open: ticks.map((t) => 50000 + (t % DAY_MS) / 3600000), high: ticks.map(() => 51000), low: ticks.map(() => 49000), close: ticks.map(() => 50000) };
    } else if (m === "get_funding_rate_history") {
      const a = Number(u.searchParams.get("start_timestamp"));
      const b = Number(u.searchParams.get("end_timestamp"));
      result = [];
      for (let t = Math.ceil((a + 1) / 3600000) * 3600000; t <= b; t += 3600000) result.push({ timestamp: t, interest_1h: 0.00001, index_price: 50100 });
    }
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  const store = new Map();
  const cache = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))) };
  const ws = async (method, params) => (await (await fake(`https://x/${method}?${new URLSearchParams(params)}`)).json()).result;
  const h = await loadHistory("BTC", { fetchFn: fake, wsFn: ws, cache, withFunding: true, now });
  assert.equal(h.days.length, 7);
  assert.equal(h.days[0].date, "2021-03-24");
  assert.equal(h.days[0].iv, 0.8);
  close(h.days[3].fund, 24 * 0.00001, 1e-12);
  assert.equal(h.days[3].idx, 50100);
  assert.equal(h.days[3].perp, 50008, "the open of the 08:00 candle");
  assert.equal(h.days[3].perpHi, 51000);
  const n = calls.length;
  const again = await loadHistory("BTC", { fetchFn: fake, wsFn: ws, cache, withFunding: true, now: now + 1000 });
  assert.equal(calls.length, n, "second load came from the cache");
  assert.deepEqual(again.days, h.days);
});

test("perpSummary: yearly funding rate and share of negative days", () => {
  const days = makeDays(60, () => 100, (i) => ({ fund: i % 2 ? 0.0002 : -0.0001 }));
  const s = perpSummary(days);
  close(s.trailing.all.apr, ((0.0002 - 0.0001) / 2) * 365, 1e-9);
  close(s.trailing.all.negShare, 0.5, 1e-9);
});

test("reports: every strategy builds, renders, and escapes text", async () => {
  const days = makeDays(120, (i) => 60000 * (1 + 0.1 * Math.sin(i / 10)));
  for (const s of STRATEGIES) {
    const res = runStrategy(days, { strategy: s.id });
    const sens = ivSensitivity(days, { strategy: s.id });
    if (s.group === "options") assert.deepEqual(sens.map((x) => x.factor), SENSITIVITY_FACTORS);
    const r = buildBacktestReport({ coin: "BTC", res, metrics: computeMetrics(res), sensitivity: sens });
    if (s.group === "options") assert.ok(renderMarkdown(r).includes("| +5 % |"));
    r.events.push("<script>alert(1)</script>");
    const html = renderHtml(r);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.equal(html.includes("<script>"), false);
    assert.ok(renderMarkdown(r).startsWith(`# ${s.name} on BTC`));
    assert.ok(assumptions({ strategy: s.id }).length >= 4);
  }
  const fwd = await runForward(days, { strategy: "iron-condor" }, { paths: 20, horizonDays: 60 });
  assert.ok(renderHtml(buildForwardReport({ coin: "ETH", fwd })).includes("forward simulation"));
  const pr = buildPerpReport({ coin: "BTC", summary: perpSummary(days), now: { openInterestUsd: 1e9, volumeUsd: 2e8, funding8h: 0.0001 } });
  assert.ok(renderHtml(pr).includes("Open interest now"));
  assert.equal(esc(`a"b'<`), "a&quot;b&#39;&lt;");
});

test("formatting and chart helpers", () => {
  assert.equal(fmt.usd(-1234.4), "−$1,234");
  assert.equal(fmt.pct(0.1234), "12.3 %");
  assert.equal(fmt.pct(-0.0001), "0.0 %");
  assert.deepEqual(niceTicks(0, 10, 5), [0, 2, 4, 6, 8, 10]);
  const spec = barChart({ rows: [{ label: "2024-01", v: 5 }, { label: "2024-02", v: -3 }] });
  assert.equal(spec.els.filter((e) => e.tag === "rect").length, 2);
});

test("carry keeps a day with incomplete funding after funding starts, counted as 0", () => {
  const mk = (date, fund) => ({ date, t: t0800(date), S: 100, iv: 0.5, perp: 100, perpHi: 101, perpLo: 99, fund, idx: 100 });
  const days = [mk("2024-01-01", null), mk("2024-01-02", 0.001), mk("2024-01-03", null), mk("2024-01-04", 0.001)];
  const used = usableDays(days, "funding-carry");
  assert.deepEqual(used.map((d) => d.date), ["2024-01-02", "2024-01-03", "2024-01-04"]);
  const res = runStrategy(days, { strategy: "funding-carry" });
  assert.equal(res.events.filter((e) => e.type === "nofund").length, 1);
});

test("Markdown keeps the newest rows of a long newest-first table", () => {
  const rows = Array.from({ length: 50 }, (_, i) => [`m${49 - i}`]);
  const md = renderMarkdown({ title: "t", subtitle: "s", kind: "perp", strategy: { blurb: "never shown" }, tiles: [],
    tables: [{ title: "T", columns: ["m"], rows, newestFirst: true }], assumptions: [], generatedAt: "2026-12-02T00:00:00Z" });
  assert.ok(md.includes("| m49 |") && !md.includes("| m0 |"));
  assert.ok(!md.includes("never shown"));
});

test("open days: option cycles open only on the chosen UTC weekdays; the default opens every day", () => {
  const days = makeDays(40, () => 60000);
  const p = { strategy: "cash-secured-put", tenorDays: 1, ...NO_COSTS };
  const tue = runStrategy(days, { ...p, openDays: [2] });
  assert.ok(tue.cycles.length >= 5 && tue.cycles.length <= 6);
  for (const c of tue.cycles) assert.equal(new Date(t0800(c.open)).getUTCDay(), 2);
  const all = runStrategy(days, p);
  const explicit = runStrategy(days, { ...p, openDays: [0, 1, 2, 3, 4, 5, 6] });
  assert.equal(all.cycles.length, 40);
  assert.deepEqual(explicit.equity.map((e) => e.value), all.equity.map((e) => e.value));
  assert.deepEqual(normalizeParams({ openDays: [5, 2, 2, 9, "x", 1.5] }).openDays, [2, 5]);
  assert.deepEqual(normalizeParams({ openDays: [] }).openDays, DEFAULTS.openDays);
  assert.deepEqual(normalizeParams({ openDays: "2" }).openDays, DEFAULTS.openDays);
  assert.match(assumptions({ ...p, openDays: [2, 5] }).find((a) => a[0] === "Strikes")[1], /only on Tuesday, Friday/);
});

test("variant dashboard: names and parameters, verdict rules, train/test split, a whole coin", async () => {
  const { GROUPS, RULES, BYBIT_COSTS, expandVariants, judge, splitStats, sparkline, buildCoin } = await import("../lab-sweep.js");
  const all = GROUPS.flatMap((g) => expandVariants(g));
  assert.equal(all.length, 92);
  assert.equal(new Set(all.map((v) => v.key)).size, all.length);
  for (const v of all) assert.match(v.key, /^[A-Z0-9-]+ [A-D]\d$/);
  const d2 = all.find((v) => v.key === "STR-1D D2");
  assert.deepEqual(d2.params.openDays, [2, 5]);
  assert.deepEqual(d2.params.skip, { ivRise: 0.03 });
  assert.equal(all.find((v) => v.key === "STR-7D B1").params.skip.ivRise, 0.03);
  const b2 = all.find((v) => v.key === "CC-1D B2");
  assert.equal(b2.params.strategy, "covered-call");
  assert.equal(b2.params.tenorDays, 1);
  assert.equal(b2.params.callDelta, 0.2);
  assert.deepEqual(b2.params.openDays, [1, 2, 3, 4, 5]);
  const carry = all.find((v) => v.key === "CARRY B3");
  assert.equal(carry.venue, "bybit");
  assert.equal(carry.params.fees.perp, BYBIT_COSTS.fees.perp);
  assert.deepEqual(carry.params.carry, { filter: "funding", filterDays: 14 });

  const good = { total: 0.3, cagr: 0.05, maxDD: -0.05, liq: 0, stopped: false, train: { ret: 0.1 }, test: { ret: 0.1 }, stress: { total: 0.1 } };
  assert.equal(judge(good, true).verdict, "holds");
  const deep = judge({ ...good, maxDD: -0.3, stress: { total: -0.1 } }, true);
  assert.equal(deep.verdict, "fragile");
  assert.equal(deep.reasons.length, 2);
  assert.equal(judge({ ...good, stress: null }, false).verdict, "holds");
  assert.equal(judge({ ...good, liq: 1 }, true).verdict, "loses");
  assert.equal(judge({ ...good, total: -0.01 }, true).verdict, "loses");
  assert.equal(judge({ ...good, cagr: RULES.minCagr / 2 }, true).verdict, "fragile");

  const at = (date, value) => ({ date, t: t0800(date), value });
  const res = { capital: 100, equity: [at("2023-01-01", 100), at("2023-12-31", 110), at("2024-06-30", 115), at("2024-12-31", 121)] };
  const s = splitStats(res, "2023-12-31");
  close(s.train.ret, 0.1);
  close(s.test.ret, 0.1);
  close(s.years["2023"], 0.1);
  close(s.years["2024"], 0.1);
  const sp = sparkline(res, 5);
  assert.equal(sp.length, 5);
  assert.equal(sp[0], 1);
  assert.equal(sp.at(-1), 1.21);

  const days = makeDays(120, (i) => 60000 * (1 + 0.1 * Math.sin(i / 9)));
  const coin = buildCoin({ main: days, deribit: days, bybit: null });
  assert.equal(coin.groups.length, GROUPS.length);
  assert.equal(coin.from, days[0].date);
  const carryGroup = coin.groups.find((g) => g.id === "CARRY");
  assert.deepEqual(carryGroup.variants.map((v) => v.id), ["A1", "A2", "A3"]);   // no Bybit history: B left out
  for (const g of coin.groups) {
    if (g.best) assert.ok(g.variants.some((v) => v.id === g.best && v.score != null));
    for (const v of g.variants) {
      assert.ok(["holds", "fragile", "loses"].includes(v.verdict));
      assert.equal(v.stress == null, g.kind === "carry");
    }
  }
  // Gold: its own (Bybit) history is the main one, there is no Deribit carry, and the gold defaults apply.
  const gold = buildCoin({ main: days, deribit: null, bybit: days }, null, "XAU");
  assert.deepEqual(gold.groups.find((g) => g.id === "CARRY").variants.map((v) => v.id), ["B1", "B2", "B3"]);
  const btcC1 = coin.groups.find((g) => g.id === "STR-1D").variants.find((v) => v.id === "C1");
  const xauC1 = gold.groups.find((g) => g.id === "STR-1D").variants.find((v) => v.id === "C1");
  assert.notEqual(btcC1.total, xauC1.total);   // same days, different model and costs
});

test("gold defaults, skip rules, weekday IV scale", () => {
  const x = normalizeParams({ coin: "XAU", strategy: "short-strangle" });
  assert.equal(x.coin, "XAU");
  assert.equal(x.model.ivScale, 1);
  assert.equal(x.model.wkdScale, 0.94);
  assert.equal(x.fees.optionCap, 0.07);
  assert.equal(normalizeParams({ coin: "XAU", model: { ivScale: 1.2 } }).model.ivScale, 1.2);   // given values win
  assert.equal(normalizeParams({ coin: "DOGE" }).coin, "BTC");
  assert.equal(normalizeParams({}).model.wkdScale, 1);
  // weekendFactor: weekdays at wkdScale, Saturday and Sunday relative to a weekday.
  const mon = t0800("2024-01-01");
  close(weekendFactor({ wkdScale: 0.9, satScale: 0.5, sunScale: 0.8 }, mon, mon + DAY_MS), 0.9);
  close(weekendFactor({ wkdScale: 0.9, satScale: 0.5, sunScale: 0.8 }, mon + 5 * DAY_MS, mon + 6 * DAY_MS), 0.45);
  close(weekendFactor({ wkdScale: 1, satScale: 1, sunScale: 1 }, mon, mon + 3 * DAY_MS), 1);
  // Skip rules: IV +10 % on day 5, a 3 % drop on day 9; 1-day strangles skip those opens and count them.
  const days = makeDays(20, (i) => (i >= 9 ? 58200 : 60000), (i) => ({ iv: i === 5 ? 0.55 : 0.5 }));
  const base = { strategy: "short-strangle", tenorDays: 1, ...NO_COSTS };
  const none = runStrategy(days, base);
  const sk = runStrategy(days, { ...base, skip: { ivRise: 0.03, bigMove: 1 } });
  assert.ok(none.cycles.some((c) => c.open === days[5].date));
  assert.ok(!sk.cycles.some((c) => c.open === days[5].date || c.open === days[9].date));
  assert.deepEqual(sk.skipped, { days: 2, byRule: { ivRise: 1, bigMove: 1 } });
  assert.deepEqual(none.skipped, { days: 0, byRule: {} });
  assert.ok(assumptions({ ...base, skip: { ivRise: 0.03 } }).some(([k, v]) => k === "Skip rules" && /3 %/.test(v)));
  assert.ok(!assumptions(base).some(([k]) => k === "Skip rules"));
  assert.ok(assumptions({ coin: "XAU", strategy: "covered-call" }).some(([k, v]) => k === "Prices" && /PAXG/.test(v)));
  // The carry never skips.
  assert.equal(runStrategy(days, { strategy: "funding-carry", skip: { ivRise: 0.01 } }).skipped.days, 0);
});

test("skip rules: 7-day drop and IV under realized vol, by date", () => {
  // Flat at 60,000 to day 9, then -2 % a day on days 10-12 (a 5.9 % fall in 7 days by day 12), flat again.
  const S = (i) => (i < 10 ? 60000 : 60000 * 0.98 ** Math.min(i - 9, 3));
  const days = makeDays(20, S);
  const drop = skipReasons(days, { drop7: 0.05 });
  assert.deepEqual([...drop.keys()], [days[12].date, days[13].date, days[14].date, days[15].date, days[16].date]);
  assert.ok([...drop.values()].every((r) => r === "drop7"));
  // Realized vol of the last 7 moves with the three -2 % days in the window: std × √365 ≈ 0.2, so IV 0.5 ÷ rv ≈
  // 2.5. No skip at a threshold of 1; at 3, a skip on the days whose window holds enough of those moves, none
  // where the window is flat (rv = 0).
  const rv = (i) => {
    const r = [];
    for (let k = i - 6; k <= i; k++) r.push(Math.log(days[k].S / days[k - 1].S));
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(365);
  };
  assert.equal(skipReasons(days, { ivUnderRv: 1 }).size, 0);
  const under = skipReasons(days, { ivUnderRv: 3 });
  const want = days.filter((d, i) => i >= 7 && rv(i) > 0 && d.iv / rv(i) < 3).map((d) => d.date);
  assert.ok(want.length >= 3);
  assert.deepEqual([...under.keys()], want);
  // Needs 7 days in a row: a gap stops the rule.
  const gap = days.filter((_, i) => i !== 11);
  assert.ok(!skipReasons(gap, { drop7: 0.05 }).has(days[12].date));
});

test("gold IV file age warning", () => {
  const rows = [["2026-11-27", 0.25], ["2026-12-02", 0.28]];
  assert.equal(gvzWarning(rows, "2026-12-03"), null);
  assert.equal(gvzWarning(rows, "2026-12-06"), null);                      // 4 days: a weekend plus a holiday
  assert.match(gvzWarning(rows, "2026-12-07"), /ends 2026-12-02, 5 days/);
  assert.doesNotMatch(gvzWarning(rows, "2026-12-07"), /stop/);
  assert.match(gvzWarning(rows, "2026-12-15"), /Option runs stop/);
  assert.match(gvzWarning([], "2026-12-03"), /no data/);
});

test("gold loader: Bybit candles + funding + GVZ, faked network, then the cache", async () => {
  const H2 = 2 * HOUR_MS;
  const t0 = t0800("2022-03-15") - DAY_MS;
  const now = t0800("2022-03-25") + HOUR_MS;
  const px = (ts) => 1900 + (ts - t0) / H2;                  // +1 every 2 hours
  let calls = 0;
  const fetchFn = async (url) => {
    calls++;
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    let list = [];
    if (/kline/.test(u.pathname)) {
      assert.equal(q.interval, "120");
      const mark = /mark-price/.test(u.pathname);
      for (let ts = Math.ceil(Number(q.start) / H2) * H2; ts <= Number(q.end) && ts <= now; ts += H2) {
        list.unshift([String(ts), String(px(ts) + (mark ? 1 : 0)), String(px(ts) + 5), String(px(ts) - 5), String(px(ts) + 1)]);
      }
    } else if (/funding\/history/.test(u.pathname)) {
      for (let ts = Math.floor(Number(q.endTime) / (8 * HOUR_MS)) * 8 * HOUR_MS; ts > t0 - 30 * DAY_MS && list.length < Number(q.limit); ts -= 8 * HOUR_MS) {
        if (ts >= t0800("2022-03-14")) list.push({ symbol: "PAXGUSDT", fundingRate: "0.0001", fundingRateTimestamp: String(ts) });
      }
    } else throw new Error(`unexpected ${u.pathname}`);
    return { ok: true, status: 200, json: async () => ({ retCode: 0, retMsg: "OK", result: { list } }) };
  };
  const gvzFn = async () => [["2022-03-11", 0.2], ["2022-03-14", 0.21], ["2022-03-18", 0.22]];
  const store = new Map();
  const cache = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))) };
  const h = await loadHistory("XAU", { fetchFn, gvzFn, cache, withFunding: true, now });
  assert.equal(h.from, "2022-03-15");
  assert.equal(h.to, "2022-03-25");
  const d = h.days.find((x) => x.date === "2022-03-20");
  const t = t0800("2022-03-20");
  assert.equal(d.S, px(t));                     // the index's 08:00 open
  assert.equal(d.idx, d.S);
  assert.equal(d.perp, px(t) + 1);              // the mark price's 08:00 open
  assert.equal(d.perpHi, px(t - H2) + 5);       // the 12 candles before 08:00
  assert.equal(d.perpLo, px(t - DAY_MS) - 5);
  close(d.fund, 0.0003, 1e-12);                 // three 8-hour settlements
  assert.equal(d.iv, 0.22);                     // the last GVZ close before the day
  assert.equal(h.days.find((x) => x.date === "2022-03-15").iv, 0.21);
  assert.ok(h.hasFunding);
  // A second load inside 6 hours comes from the cache, with no network.
  const before = calls;
  const again = await loadHistory("XAU", { fetchFn, gvzFn, cache, withFunding: true, now: now + HOUR_MS });
  assert.equal(calls, before);
  assert.deepEqual(again.days, h.days);
  // GVZ older than 7 days is not used; a missing GVZ file is a clear error.
  const stale = await loadHistory("XAU", { fetchFn, gvzFn: async () => [["2022-03-01", 0.2]], cache, now: now + HOUR_MS });
  assert.ok(stale.days.every((x) => x.iv == null));
  await assert.rejects(loadHistory("XAU", { fetchFn, gvzFn: async () => { throw new Error("HTTP 404"); }, cache, now: now + HOUR_MS }), /GVZ.*HTTP 404/);
});

test("forward simulation: aligned method keeps weekdays and scales moves by the path's IV", () => {
  // Weekend days move 0, weekdays ±1 %: an aligned path keeps the weekend calm, at any start weekday.
  // Day 0 is a Monday, so day i-1 is a Saturday or Sunday when (i - 1) % 7 is 5 or 6.
  const lv = [60000];
  for (let i = 1; i < 200; i++) lv.push(lv[i - 1] * ((i - 1) % 7 >= 5 ? 1 : Math.exp(i % 3 === 0 ? 0.01 : -0.008)));
  const days = makeDays(200, (i) => lv[i]);
  const sm = buildSampler(days);
  for (const startAt of [10, 13]) {
    const path = makePath(sm, days[startAt], 60, 5, rng(7), 0, "aligned");
    for (let k = 1; k < path.length; k++) {
      const dow = new Date(path[k - 1].t).getUTCDay();   // the weekday the move starts on
      if (dow === 6 || dow === 0) close(path[k].S, path[k - 1].S, 1e-6);
    }
  }
  // Scaling: the same real day, drawn on a path whose IV is twice the real day's, moves twice as far.
  const flat = makeDays(30, (i) => 60000 * Math.exp(0.01 * i));
  const s2 = buildSampler(flat);
  const p1 = makePath(s2, { ...flat[29], iv: 0.5 }, 3, 1, rng(1), 0, "aligned");
  const p2 = makePath(s2, { ...flat[29], iv: 1.0 }, 3, 1, rng(1), 0, "aligned");
  close(Math.log(p1[1].S / p1[0].S), 0.01, 1e-9);
  close(Math.log(p2[1].S / p2[0].S), 0.02, 1e-9);
  assert.equal(normalizeMc({}).method, "aligned");
  assert.equal(normalizeMc({ method: "raw" }).method, "raw");
  assert.equal(normalizeMc({ method: "x" }).method, "aligned");
});

// ---------------------------------------------------------------------------------------------------------
// The paper trade (lab-paper.json from the server).

const PT = Date.UTC(2026, 11, 8, 10, 48);
const PH = 3600000;
const paperFixture = () => ({
  v: 1, updated: PT + 30 * PH,
  books: [
    { id: "BTC-SPOT", coin: "BTC", kind: "spot", size: 0.1, openedT: PT, status: "open", options: [], hours: 30, capital: 7000, equity: 7014,
      closeValue: 7008, funding: 20, interest: 0.4, fees: 6, imSurplus: 2000, mmSurplus: 2100, supplyApy: 0.02, fundingNow: 1e-5, perpQty: -0.1, spotQty: 0.1 },
    { id: "BTC-SYN", coin: "BTC", kind: "synthetic", size: 0.1, openedT: PT, status: "liquidated", options: ["BTC-20261225-50000-C", "BTC-20261225-50000-P"], hours: 30,
      capital: 1000, equity: 990, closeValue: 980, funding: 20, interest: 0.1, fees: 5, imSurplus: -5, mmSurplus: -1, supplyApy: 0.02, fundingNow: 1e-5, perpQty: -0.1, spotQty: 0 },
    { id: "ETH-SYN", coin: "ETH", kind: "synthetic", size: 2, openedT: null, status: "waiting", options: [], hours: null, capital: null, equity: null,
      closeValue: null, funding: null, interest: null, fees: null, imSurplus: null, mmSurplus: null, supplyApy: null, fundingNow: null, perpQty: null, spotQty: null },
  ],
  series: { "BTC-SPOT": [[PT, 6994, 0, 0, 6], [PT + 30 * PH, 7014, 20, 0.4, 6]], "BTC-SYN": [[PT, 988, 0, 0, 5], [PT + 30 * PH, 990, 20, 0.1, 5]], "ETH-SYN": [] },
  events: [
    { t: PT, book: "BTC-SPOT", type: "opened", capital: 7000, notional: 9000 },
    { t: PT + 29 * PH, book: "BTC-SYN", type: "liquidated", mmSurplus: -1 },
    { t: PT + 5 * PH, book: "ETH-SYN", type: "waiting", why: "<b>no quote</b>" },
    { t: PT + 6 * PH, book: "-", type: "error", where: "funding BTC" },
  ],
});

test("paper report: P&L, a year from 24 h, liquidation and waiting books, events newest first", () => {
  const r = buildPaperReport({ paper: paperFixture(), now: PT + 30 * PH + 10 * 60000 });
  assert.equal(r.kind, "paper");
  assert.equal(r.strategy, null);
  assert.equal(r.warning, undefined);
  assert.equal(r.tiles[0].value, "$14.00");
  assert.match(r.tiles[0].note, /0\.20 % on \$7,000 · 58\.4 % a year/);   // 0.2 % × 8,760 ÷ 30 h
  assert.equal(r.tiles[1].tone, "bad");
  assert.match(r.tiles[1].note, /LIQUIDATED/);
  assert.equal(r.tiles[2].value, "–");
  assert.match(r.tiles.find((t) => t.label.startsWith("Derive funding")).value, /BTC 8\.8 %/);
  assert.equal(r.tables[0].rows.length, 3);
  assert.equal(r.tables[0].rows[2][6], "–");
  assert.equal(r.charts.length, 2);
  assert.ok(r.charts[0].spec.els.some((e) => e.tag === "path"));
  assert.match(r.events[0], /BTC-SYN: liquidated/);
  assert.match(r.events.at(-1), /BTC-SPOT: opened, capital \$7,000\.00/);
  assert.ok(r.events.some((e) => /all books: an error \(funding BTC\)/.test(e)));
  const html = renderHtml(r);
  assert.ok(!html.includes("<b>no quote</b>") && html.includes("&lt;b&gt;no quote&lt;/b&gt;"));
  assert.match(renderMarkdown(r), /## Books now/);
});

test("paper report: a stale file warns", () => {
  const r = buildPaperReport({ paper: paperFixture(), now: PT + 34 * PH });
  assert.match(r.warning, /4 h ago/);
});

test("loadPaper: missing file, bad shape and a good file", async () => {
  const fake = (status, body) => async (url, opts) => {
    assert.equal(url, "lab-paper.json");
    assert.equal(opts.cache, "no-store");
    return { ok: status === 200, status, json: async () => body };
  };
  await assert.rejects(loadPaper(fake(404, null)), /no data on this server yet/);
  await assert.rejects(loadPaper(fake(401, null)), /HTTP 401/);
  await assert.rejects(loadPaper(fake(200, { v: 2, books: [] })), /shape/);
  await assert.rejects(loadPaper(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); } })), /signed out/);
  const p = await loadPaper(fake(200, paperFixture()));
  assert.equal(p.books.length, 3);
});

test("line chart over hours and days gets hour and day labels", () => {
  const hours = lineChart({ series: [{ cls: "c-s1", points: [{ t: PT, v: 0 }, { t: PT + 30 * PH, v: 1 }] }] });
  const labels = hours.els.filter((e) => e.tag === "text" && /^\d\d:00$|^\d\d-\d\d$/.test(e.text)).map((e) => e.text);
  assert.ok(labels.includes("12-09") && labels.some((l) => /:00$/.test(l)), labels.join(","));
  const days = lineChart({ series: [{ cls: "c-s1", points: [{ t: PT, v: 0 }, { t: PT + 20 * 24 * PH, v: 1 }] }] });
  const dayLabels = days.els.filter((e) => e.tag === "text" && /^\d\d-\d\d$/.test(e.text)).map((e) => e.text);
  assert.ok(dayLabels.length >= 5 && dayLabels.includes("12-09") && !days.els.some((e) => /:00$/.test(e.text ?? "")), dayLabels.join(","));
});
