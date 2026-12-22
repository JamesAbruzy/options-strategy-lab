// The variant dashboard's engine: named parameter sets per strategy (A1, A2, …;
// lettered variants), each backtested over the same history and judged by the same rules, so the variants can be
// ranked side by side. Pure: no DOM, no network, no files. dashboard-build.mjs runs it on the cached history and
// writes dashboard-data.js; the page (dashboard.html + dashboard.js) only shows that file.
//
// Variant names: the letter picks when or where it trades (1-day options: A every day, B Monday-Friday opens,
// C Tuesday and Friday opens, D = C plus the skip rule "not after the IV index rose more than 3 % since
// yesterday"; 7-day options: A Friday weeklies, B the same with that skip rule; funding carry: A Deribit,
// B Bybit), the number picks the strikes and size. "CC-1D B2" = covered call, 1-day, opened Monday to Friday,
// call at 20 delta. Gold (XAU) runs the same groups on its Bybit history (no Deribit carry).

import { runStrategy, computeMetrics, normalizeParams, STRATEGY_BY_ID } from "./lab-engine.js";
import { YEAR_MS } from "./lab-math.js";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const OPEN_1D = {
  A: { label: "every day", p: { openDays: EVERY_DAY } },
  B: { label: "Mon–Fri opens", p: { openDays: [1, 2, 3, 4, 5] } },
  C: { label: "Tue + Fri opens", p: { openDays: [2, 5] } },
  D: { label: "Tue + Fri, skip after IV +3 %", p: { openDays: [2, 5], skip: { ivRise: 0.03 } } },
};
const OPEN_7D = {
  A: { label: "Friday weeklies", p: { openDays: [5] } },
  B: { label: "Friday, skip after IV +3 %", p: { openDays: [5], skip: { ivRise: 0.03 } } },
};
const calls = { 1: { label: "call 10 Δ", p: { callDelta: 0.1 } }, 2: { label: "call 20 Δ", p: { callDelta: 0.2 } }, 3: { label: "call 30 Δ", p: { callDelta: 0.3 } } };
const puts = { 1: { label: "put 10 Δ", p: { putDelta: 0.1 } }, 2: { label: "put 20 Δ", p: { putDelta: 0.2 } }, 3: { label: "put 30 Δ", p: { putDelta: 0.3 } } };
const sz = (n) => `size ${n}× equity`;

// Bybit taker-like costs: perp 0.055 %, spot 0.1 %, slippage 0.02 %.
export const BYBIT_COSTS = { fees: { perp: 0.00055, spot: 0.001 }, slip: { perp: 0.0002 } };

export const GROUPS = [
  { id: "CC-1D", name: "Covered call · 1 day", strategy: "covered-call", tenorDays: 1, letters: OPEN_1D, numbers: calls },
  { id: "CC-7D", name: "Covered call · 7 days", strategy: "covered-call", tenorDays: 7, letters: OPEN_7D, numbers: calls },
  { id: "CSP-1D", name: "Cash-secured put · 1 day", strategy: "cash-secured-put", tenorDays: 1, letters: OPEN_1D, numbers: puts },
  { id: "CSP-7D", name: "Cash-secured put · 7 days", strategy: "cash-secured-put", tenorDays: 7, letters: OPEN_7D, numbers: puts },
  { id: "WHL-7D", name: "The wheel · 7 days", strategy: "wheel", tenorDays: 7, letters: OPEN_7D, numbers: {
    1: { label: "put 10 Δ, call 10 Δ", p: { putDelta: 0.1, callDelta: 0.1 } },
    2: { label: "put 20 Δ, call 20 Δ", p: { putDelta: 0.2, callDelta: 0.2 } },
    3: { label: "put 30 Δ, call 30 Δ", p: { putDelta: 0.3, callDelta: 0.3 } },
  } },
  // "50 Δ" legs sit at the strikes next to the price (call snapped up, put down: about one grid step apart), so
  // they are a near-the-money strangle, not a one-strike straddle.
  { id: "STR-1D", name: "Short strangle · 1 day", strategy: "short-strangle", tenorDays: 1, letters: OPEN_1D, numbers: {
    1: { label: `50 Δ (near the money), ${sz(0.25)}`, p: { callDelta: 0.5, putDelta: 0.5, notional: 0.25 } },
    2: { label: `50 Δ (near the money), ${sz(0.5)}`, p: { callDelta: 0.5, putDelta: 0.5, notional: 0.5 } },
    3: { label: `strangle 20 Δ, ${sz(0.5)}`, p: { callDelta: 0.2, putDelta: 0.2, notional: 0.5 } },
    4: { label: `strangle 20 Δ, ${sz(1)}`, p: { callDelta: 0.2, putDelta: 0.2, notional: 1 } },
  } },
  { id: "STR-7D", name: "Short strangle · 7 days", strategy: "short-strangle", tenorDays: 7, letters: OPEN_7D, numbers: {
    1: { label: `strangle 20 Δ, ${sz(0.5)}`, p: { callDelta: 0.2, putDelta: 0.2, notional: 0.5 } },
    2: { label: `strangle 20 Δ, ${sz(1)}`, p: { callDelta: 0.2, putDelta: 0.2, notional: 1 } },
    3: { label: `strangle 10 Δ, ${sz(0.5)}`, p: { callDelta: 0.1, putDelta: 0.1, notional: 0.5 } },
    4: { label: `strangle 10 Δ, ${sz(1)}`, p: { callDelta: 0.1, putDelta: 0.1, notional: 1 } },
  } },
  { id: "IC-1D", name: "Iron condor · 1 day", strategy: "iron-condor", tenorDays: 1, letters: OPEN_1D, numbers: {
    1: { label: `20 Δ, wings 5 Δ, ${sz(0.5)}`, p: { callDelta: 0.2, putDelta: 0.2, wingDelta: 0.05, notional: 0.5 } },
    2: { label: `20 Δ, wings 5 Δ, ${sz(1)}`, p: { callDelta: 0.2, putDelta: 0.2, wingDelta: 0.05, notional: 1 } },
    3: { label: `50 Δ (near the money), wings 10 Δ, ${sz(0.5)}`, p: { callDelta: 0.5, putDelta: 0.5, wingDelta: 0.1, notional: 0.5 } },
  } },
  { id: "IC-7D", name: "Iron condor · 7 days", strategy: "iron-condor", tenorDays: 7, letters: OPEN_7D, numbers: {
    1: { label: `20 Δ, wings 5 Δ, ${sz(0.5)}`, p: { callDelta: 0.2, putDelta: 0.2, wingDelta: 0.05, notional: 0.5 } },
    2: { label: `20 Δ, wings 5 Δ, ${sz(1)}`, p: { callDelta: 0.2, putDelta: 0.2, wingDelta: 0.05, notional: 1 } },
    3: { label: `10 Δ, wings 3 Δ, ${sz(1)}`, p: { callDelta: 0.1, putDelta: 0.1, wingDelta: 0.03, notional: 1 } },
    4: { label: `30 Δ, wings 10 Δ, ${sz(1)}`, p: { callDelta: 0.3, putDelta: 0.3, wingDelta: 0.1, notional: 1 } },
  } },
  { id: "CARRY", name: "Funding carry · spot + short perpetual", strategy: "funding-carry", tenorDays: 7, letters: {
    A: { label: "Deribit", venue: "deribit", p: {} },
    B: { label: "Bybit", venue: "bybit", p: BYBIT_COSTS },
  }, numbers: {
    1: { label: "always in", p: { carry: { filter: "none" } } },
    2: { label: "out while 7-day funding < 0", p: { carry: { filter: "funding", filterDays: 7 } } },
    3: { label: "out while 14-day funding < 0", p: { carry: { filter: "funding", filterDays: 14 } } },
  } },
];

// The rules every variant is judged by (shown on the page from the data file).
export const RULES = {
  minCagr: 0.01,            // "holds up" needs at least 1 % a year ...
  maxDD: -0.2,              // ... a drawdown no deeper than −20 % ...
  stressIv: 0.95,           // ... and, for options, still a gain with IV 5 % below the model
  trainTo: "2023-12-31",    // and a gain in both halves: train = start to this day, test = the day after to the end
  scoreFloorDD: 0.01,       // score = return a year ÷ max(|max drawdown|, 1 %)
};

function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? merge(a[k] ?? {}, v) : v;
  }
  return out;
}

// Every variant of a group: { id: "B2", key: "CC-1D B2", settings, venue, params }.
export function expandVariants(group) {
  const out = [];
  for (const [L, letter] of Object.entries(group.letters)) {
    for (const [N, number] of Object.entries(group.numbers)) {
      out.push({
        id: `${L}${N}`, key: `${group.id} ${L}${N}`, settings: `${letter.label} · ${number.label}`,
        venue: letter.venue ?? "main",
        params: merge(merge({ strategy: group.strategy, tenorDays: group.tenorDays }, letter.p), number.p),
      });
    }
  }
  return out;
}

export const isOptions = (group) => STRATEGY_BY_ID[group.strategy].group === "options";

// Return between two points of the equity curve, and the same as a yearly rate.
function span(a, b) {
  if (!a || !b || !(a.value > 0) || !(b.t > a.t)) return { ret: null, yr: null };
  const ret = b.value / a.value - 1;
  const years = (b.t - a.t) / YEAR_MS;
  return { ret, yr: years >= 0.25 && b.value > 0 ? (b.value / a.value) ** (1 / years) - 1 : null };
}

// Train / test split and calendar years, chained on the run's own equity curve (year Y = its last day ÷ the last
// day of Y−1; the first year starts from the starting capital).
export function splitStats(res, trainTo = RULES.trainTo) {
  const eq = res.equity;
  if (eq.length < 2) return { train: { ret: null, yr: null }, test: { ret: null, yr: null }, years: {} };
  const start = { t: eq[0].t, value: res.capital };
  let cut = null;
  for (const e of eq) if (e.date <= trainTo) cut = e;
  const train = cut ? span(start, cut) : { ret: null, yr: null };
  const test = cut && cut !== eq.at(-1) ? span(cut, eq.at(-1)) : { ret: null, yr: null };
  const years = {};
  let prev = res.capital;
  for (let i = 0; i < eq.length; i++) {
    const y = eq[i].date.slice(0, 4);
    if (i === eq.length - 1 || eq[i + 1].date.slice(0, 4) !== y) {
      years[y] = prev > 0 ? eq[i].value / prev - 1 : null;
      prev = eq[i].value;
    }
  }
  return { train, test, years };
}

// Equity ÷ starting capital at `n` evenly spaced days (the page's sparkline).
export function sparkline(res, n = 60) {
  const eq = res.equity;
  if (!eq.length) return [];
  const out = [];
  for (let k = 0; k < n; k++) {
    const e = eq[Math.round((k * (eq.length - 1)) / (n - 1))];
    out.push(Math.round((e.value / res.capital) * 1e4) / 1e4);
  }
  return out;
}

// The verdict: "loses" (no gain, or a liquidation stopped the run), "holds" (passes every rule) or "fragile"
// (a gain that fails at least one rule), with the reasons in plain words.
export function judge(s, options) {
  if (s.stopped || s.liq > 0) return { verdict: "loses", reasons: ["liquidated: the run stopped"] };
  if (!(s.total > 0)) return { verdict: "loses", reasons: ["no gain over the whole run"] };
  const reasons = [];
  const pc = (x) => `${(x * 100).toFixed(1)} %`;
  if (!(s.cagr >= RULES.minCagr)) reasons.push(`under ${pc(RULES.minCagr)} a year`);
  if (!(s.maxDD >= RULES.maxDD)) reasons.push(`drawdown ${pc(s.maxDD)} (deeper than ${pc(RULES.maxDD)})`);
  if (!(s.train.ret > 0)) reasons.push(`lost money up to ${RULES.trainTo} (train)`);
  if (!(s.test.ret > 0)) reasons.push(`lost money after ${RULES.trainTo} (test)`);
  if (options && !(s.stress?.total > 0)) reasons.push(`a loss with IV ${pc(RULES.stressIv - 1)}`);
  return reasons.length ? { verdict: "fragile", reasons } : { verdict: "holds", reasons: [] };
}

export const scoreOf = (s) => (s.cagr == null || s.verdict === "loses" ? null : s.cagr / Math.max(-s.maxDD, RULES.scoreFloorDD));

// Run one variant on its venue's days and measure it. `days` = { main, deribit, bybit }: main = the coin's own
// history (Deribit for BTC and ETH, Bybit for gold); deribit or bybit may be null (that venue's variants are left
// out). `coin` picks the engine's defaults for that coin.
export function runVariant(group, v, days, coin = "BTC") {
  const src = days[v.venue];
  if (!src?.length) return null;
  const params = { ...v.params, coin };
  const res = runStrategy(src, params);
  const m = computeMetrics(res);
  const split = splitStats(res);
  const s = {
    first: res.first, last: res.last,
    total: m.totalReturn, cagr: m.cagr, incomeMo: m.avgIncomePct, maxDD: m.maxDD,
    worstMonth: m.worstMonth?.ret ?? null, worstCycle: m.worstCycle?.pct ?? null,
    cycles: m.cycles, win: m.cycleWinShare, liq: m.liquidations, stopped: !!res.stopped, sharpe: m.sharpe,
    skipped: res.skipped?.days ?? 0,
    train: split.train, test: split.test, years: split.years, spark: sparkline(res),
  };
  if (isOptions(group)) {
    const iv = normalizeParams(params).model.ivScale * RULES.stressIv;
    const rs = runStrategy(src, merge(params, { model: { ivScale: iv } }));
    const ms = computeMetrics(rs);
    s.stress = { total: ms.totalReturn, cagr: ms.cagr, liq: ms.liquidations };
  }
  Object.assign(s, judge(s, isOptions(group)));
  s.score = scoreOf(s);
  return s;
}

// Holding the coin over the same days (the yardstick for the options groups).
export function holdStats(days) {
  if (days.length < 2) return null;
  let peak = days[0].S;
  let dd = 0;
  for (const d of days) { peak = Math.max(peak, d.S); dd = Math.min(dd, d.S / peak - 1); }
  const ret = days.at(-1).S / days[0].S - 1;
  const years = (days.at(-1).t - days[0].t) / YEAR_MS;
  return { total: ret, cagr: years >= 0.25 ? (1 + ret) ** (1 / years) - 1 : null, maxDD: dd };
}

// The whole dashboard for one coin. `days` = { main, deribit, bybit } (see runVariant); every list is cut to the
// coin's own option days, so every variant covers the same dates.
export function buildCoin(days, onProgress = null, coin = "BTC") {
  const optDays = days.main.filter((d) => d.S > 0 && d.iv > 0);
  const from = optDays[0]?.date;
  const to = optDays.at(-1)?.date;
  const cut = (arr) => (arr ? arr.filter((d) => d.date >= from && d.date <= to) : null);
  const src = { main: cut(days.main), deribit: cut(days.deribit), bybit: cut(days.bybit) };
  const groups = [];
  let done = 0;
  const total = GROUPS.reduce((n, g) => n + expandVariants(g).length, 0);
  for (const g of GROUPS) {
    const variants = [];
    for (const v of expandVariants(g)) {
      const s = runVariant(g, v, src, coin);
      if (s) variants.push({ id: v.id, key: v.key, settings: v.settings, venue: v.venue, params: v.params, ...s });
      onProgress?.(++done / total, v.key);
    }
    const ranked = variants.filter((v) => v.score != null).sort((a, b) => b.score - a.score);
    groups.push({
      id: g.id, name: g.name, strategy: g.strategy, kind: isOptions(g) ? "options" : "carry", tenorDays: g.tenorDays,
      blurb: STRATEGY_BY_ID[g.strategy].blurb,
      letters: Object.fromEntries(Object.entries(g.letters).map(([k, x]) => [k, x.label])),
      numbers: Object.fromEntries(Object.entries(g.numbers).map(([k, x]) => [k, x.label])),
      best: ranked[0]?.id ?? null, variants,
    });
  }
  return { from, to, hold: holdStats(optDays), groups };
}
