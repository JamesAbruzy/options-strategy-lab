// The Strategy Lab engine: runs a cashflow strategy day by day over a price history (a backtest) or over
// simulated paths built from that history (a forward Monte Carlo run), and measures the result. Pure: no DOM,
// no network. The page (lab-app.js) and the CLI (cli.mjs) both call it.
//
// A day is { date: "YYYY-MM-DD", t: ms at 08:00 UTC, S: index price (Deribit delivery price), iv: ATM IV as a
// fraction (DVOL / 100), fund: perpetual funding rate paid over the 24 h ending at t (fraction of notional,
// positive = longs pay shorts) or null, perp: perpetual price at t, perpHi / perpLo: the perpetual's high and
// low over the 24 h ending at t, idx: the index at exactly 08:00 UTC or null }. Every decision on day i uses only
// fields of days 0..i (no lookahead). Options settle at S (Deribit's delivery price is a 30-minute average); the
// funding carry values its coins at idx when known, so the gap between that average and the 08:00 price does not
// show up as fake basis P&L.
//
// Money is in USD. Options are modelled as USD-settled (like Deribit's USDC options): one unit = one coin.
//
// Gold (coin "XAU", since 2026-12-03): S is Bybit's PAXGUSDT index at 08:00 UTC (one unit = one troy ounce), iv is
// CBOE's GVZ, and the defaults (COIN_DEFAULTS.XAU) are Bybit-like: XAUT options, PAXG spot, the PAXGUSDT perpetual.

import {
  DAY_MS, YEAR_MS, black76, black76Delta, ivFor, weekendFactor, strikeForDelta, snapStrike, strikeStep, intrinsic,
  rng, mean, std, quantiles, quantileSorted, dateOf,
} from "./lab-math.js";

export const STRATEGIES = [
  { id: "covered-call", name: "Covered call", group: "options", legs: ["call"],
    blurb: "Hold the coin and sell an out-of-the-money call every cycle. Income from the call premium; the coin's price still moves your equity." },
  { id: "cash-secured-put", name: "Cash-secured put", group: "options", legs: ["put"],
    blurb: "Hold cash and sell an out-of-the-money put, with strike × size kept in cash. Loses when the price falls below the strike." },
  { id: "wheel", name: "The wheel", group: "options", legs: ["put", "call"],
    blurb: "Sell cash-secured puts; if one ends in the money, take the coins and sell covered calls until they are called away, then start over." },
  { id: "short-strangle", name: "Short strangle", group: "options", legs: ["call", "put"],
    blurb: "Sell a call above and a put below the price, on margin. More premium, but the loss has no cap and a big move can liquidate the account." },
  { id: "iron-condor", name: "Iron condor", group: "options", legs: ["call", "put", "wings"],
    blurb: "A short strangle that also buys a further call and put (the wings), so the loss per cycle is capped." },
  { id: "funding-carry", name: "Funding carry", group: "perp", legs: [],
    blurb: "Hold the coin and short the same amount of the perpetual: no price bet, income from funding (when it is positive)." },
];
export const STRATEGY_BY_ID = Object.fromEntries(STRATEGIES.map((s) => [s.id, s]));

// Defaults. Fees are Deribit-like assumptions (check the exchange's fee page); every one can be changed. The
// option model and spreads are calibrated from real Deribit option trades, 2023-2026
// (my own calibration study, 2026-12-03).
export const DEFAULTS = {
  strategy: "covered-call",
  capital: 100000,          // USD at the start
  tenorDays: 7,             // option life; a new cycle opens on the day the last one settles
  strikeMode: "delta",      // "delta" or "pct"
  callDelta: 0.2, putDelta: 0.2, wingDelta: 0.05,
  callPct: 0.1, putPct: 0.1, wingPct: 0.1,  // % out of the money; wingPct = wing distance beyond the short strike
  notional: 1,              // strangle and condor: coins sold per cycle = equity × notional / price
  coin: "BTC",              // picks the coin's defaults (COIN_DEFAULTS) for every field not given
  openDays: [0, 1, 2, 3, 4, 5, 6],  // option strategies: UTC weekdays (0 = Sunday) a new cycle may open on, at 08:00
  // Option strategies: skip a day's open when the market looks bad for a seller (0 = rule off). From the factor
  // study: only ivRise 0.03 helped in both halves on both coins.
  skip: {
    ivRise: 0,              // skip when the IV index rose more than this since yesterday (0.03 = 3 %)
    drop7: 0,               // skip when the price fell more than this over the last 7 days (0.05 = 5 %)
    bigMove: 0,             // skip when yesterday's move was bigger than this many expected days (IV / √365)
    ivUnderRv: 0,           // skip when IV ÷ the last 7 days' realized vol is below this (1 = IV below realized)
  },
  fees: {
    option: 0.0003,         // per option, as a fraction of the index price (0.03 %) ...
    optionCap: 0.125,       // ... capped at this fraction of the option price (12.5 %)
    delivery: 0.00015,      // at expiry, when in the money (same cap)
    perp: 0.0005,           // perpetual, per trade, of notional (taker)
    spot: 0.0005,           // spot coin trades, of notional
  },
  slip: {
    spread: 0.02,           // option half-spread at the money: 2 % of the model price ...
    spreadOtm: 0.045,       // ... 4.5 % at 20 delta ...
    spreadWing: 0.09,       // ... 9 % at 5 delta and below (straight lines between) ...
    minCoin: 0.00012,       // ... and at least 0.00012 coin (about one Deribit tick)
    perp: 0.0002,           // spot and perpetual slippage per trade, of notional
  },
  model: {
    ivScale: 0.9,           // ATM IV = DVOL × ivScale (real trades: 0.87-0.91 for 1-day weekday opens, 0.90-0.92 for 7-day)
    skewPut: 0.12,          // extra IV per standard deviation below the price (12 % of the ATM IV)
    skewCall: 0.05,         // extra IV per standard deviation above it
    wkdScale: 1,            // options under 7 days: a weekday's 24 h at this × the ATM IV ...
    satScale: 0.56,         // ... the 24 h opened on Saturday at this × a weekday's IV ...
    sunScale: 0.8,          // ... and the 24 h opened on Sunday at this (weekendFactor in lab-math.js)
  },
  margin: {
    initial: 0.15, initialMin: 0.1,  // short option initial margin: max(15 % − OTM, 10 %) × index + price
    maint: 0.075,                    // short option maintenance: 7.5 % × index + price
    perpMaint: 0.01,                 // perpetual maintenance: 1 % of notional
    liqPenalty: 0.005,               // extra cost of a liquidation, of notional
  },
  carry: {
    collateral: 0.5,        // USD collateral for the short perpetual, as a fraction of its notional
    low: 0.25, high: 1,     // rebalance back to `collateral` outside this band
    filter: "none",         // "none" or "funding": stay out while the trailing average funding is below 0
    filterDays: 7,
  },
};

// Per-coin defaults: only the fields that differ from DEFAULTS. Gold (2026-12-03):
// - model: GVZ is a calendar-day index but gold rests on weekends. Bybit's XAUT board priced weeklies at
//   1.00-1.02 × GVZ (mark; bids 0.94-0.95) and the next 1-day weekday expiry at 0.92-0.96 (bids ~0.87). PAXG's
//   real moves 2022-2026: a Saturday-open 24 h moves 0.40 × a weekday's, a Sunday-open 0.82. The board priced
//   the Saturday window far higher (0.83 bid - 0.95 mark × a weekday) in one snapshot of a thin expiry; that is
//   not proof, so the default prices Saturday at what it realizes. Skew: puts +0.07-0.10 per sd, calls slightly
//   below the ATM IV (0 here: the model has no negative skew).
// - slip: two-sided XAUT quotes: half-spread ~12 % of the price at the money for 1-day, ~7 % for weeklies, 15-30 %
//   at 20 delta, about $1-2 at the far wings; at least ~$1 (minCoin 0.0003 oz × S).
// - fees: assumed Bybit-like (options 0.03 % of the index capped at 7 % of the price, perpetual 0.055 %, spot
//   0.1 %): check Bybit's fee page.
export const COIN_DEFAULTS = {
  BTC: {},
  ETH: {},
  XAU: {
    fees: { option: 0.0003, optionCap: 0.07, delivery: 0.00015, perp: 0.00055, spot: 0.001 },
    slip: { spread: 0.08, spreadOtm: 0.15, spreadWing: 0.4, minCoin: 0.0003, perp: 0.0002 },
    model: { ivScale: 1, skewPut: 0.08, skewCall: 0, wkdScale: 0.94, satScale: 0.4, sunScale: 0.82 },
  },
};
export const COIN_IDS = Object.keys(COIN_DEFAULTS);

// The full defaults for a coin: DEFAULTS with that coin's groups laid over it.
export function coinDefaults(coin) {
  const over = COIN_DEFAULTS[coin] ?? {};
  const d = structuredClone(DEFAULTS);
  d.coin = COIN_DEFAULTS[coin] ? coin : DEFAULTS.coin;
  for (const [group, vals] of Object.entries(over)) d[group] = { ...d[group], ...vals };
  return d;
}

// method "aligned" (default since 2026-12-03): blocks start on the same UTC weekday as the simulated day, and
// each day's moves are scaled by the path's IV ÷ that real day's IV. "raw": the real day's moves as they were.
export const MC_DEFAULTS = { paths: 500, horizonDays: 365, block: 10, seed: 42, meanRev: 0.02, method: "aligned" };
export const MC_METHODS = ["aligned", "raw"];

const NUM = {
  capital: [100, 1e9], tenorDays: [1, 90], callDelta: [0.01, 0.6], putDelta: [0.01, 0.6], wingDelta: [0.005, 0.5],
  callPct: [0, 2], putPct: [0, 0.95], wingPct: [0.001, 2], notional: [0.01, 10],
};
const SUB = {
  fees: { option: [0, 0.01], optionCap: [0, 1], delivery: [0, 0.01], perp: [0, 0.01], spot: [0, 0.01] },
  slip: { spread: [0, 0.9], spreadOtm: [0, 0.9], spreadWing: [0, 0.9], minCoin: [0, 0.01], perp: [0, 0.05] },
  model: { ivScale: [0.1, 5], skewPut: [0, 2], skewCall: [0, 2], wkdScale: [0.2, 2], satScale: [0.2, 1.5], sunScale: [0.2, 1.5] },
  margin: { initial: [0, 1], initialMin: [0, 1], maint: [0, 1], perpMaint: [0, 0.5], liqPenalty: [0, 0.2] },
  carry: { collateral: [0.05, 5], low: [0.01, 5], high: [0.05, 20], filterDays: [1, 90] },
  skip: { ivRise: [0, 1], drop7: [0, 1], bigMove: [0, 10], ivUnderRv: [0, 5] },
};
const MC_NUM = { paths: [10, 5000], horizonDays: [30, 1095], block: [1, 120], seed: [1, 2 ** 31 - 1], meanRev: [0, 0.5] };

function num(v, def, [lo, hi]) {
  const x = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
  if (!Number.isFinite(x)) return def;
  return Math.min(Math.max(x, lo), hi);
}

// A clean copy of the parameters: unknown keys dropped, numbers checked and clamped, defaults filled in (the
// defaults of `input.coin`: see COIN_DEFAULTS).
export function normalizeParams(input = {}) {
  const DEF = coinDefaults(input.coin);
  const p = { strategy: STRATEGY_BY_ID[input.strategy] ? input.strategy : DEF.strategy, coin: DEF.coin };
  for (const [k, lim] of Object.entries(NUM)) p[k] = num(input[k], DEF[k], lim);
  p.tenorDays = Math.round(p.tenorDays);
  p.strikeMode = input.strikeMode === "pct" ? "pct" : "delta";
  const od = Array.isArray(input.openDays)
    ? [...new Set(input.openDays.filter((x) => typeof x === "number" || /^[0-6]$/.test(x)).map(Number)
      .filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort((a, b) => a - b)
    : [];
  p.openDays = od.length ? od : [...DEFAULTS.openDays];
  for (const [group, keys] of Object.entries(SUB)) {
    const src = input[group] && typeof input[group] === "object" ? input[group] : {};
    p[group] = {};
    for (const [k, lim] of Object.entries(keys)) p[group][k] = num(src[k], DEF[group][k], lim);
  }
  p.carry.filter = input.carry?.filter === "funding" ? "funding" : "none";
  p.carry.filterDays = Math.round(p.carry.filterDays);
  if (p.carry.low > p.carry.collateral) p.carry.low = p.carry.collateral;
  if (p.carry.high < p.carry.collateral) p.carry.high = p.carry.collateral;
  if (p.wingDelta >= Math.min(p.callDelta, p.putDelta)) p.wingDelta = Math.min(p.callDelta, p.putDelta) / 2;
  return p;
}

export function normalizeMc(input = {}) {
  const mc = {};
  for (const [k, lim] of Object.entries(MC_NUM)) mc[k] = num(input[k], MC_DEFAULTS[k], lim);
  mc.paths = Math.round(mc.paths);
  mc.horizonDays = Math.round(mc.horizonDays);
  mc.block = Math.round(mc.block);
  mc.seed = Math.round(mc.seed);
  mc.method = MC_METHODS.includes(input.method) ? input.method : MC_DEFAULTS.method;
  return mc;
}

// Skip rules (p.skip): date -> why a seller would stay out that day, for the days that break a rule. A rule needs
// the days before (yesterday, or the last 7 days in a row); without them the day is not skipped.
export function skipReasons(days, skip) {
  const out = new Map();
  if (!skip || !(skip.ivRise > 0 || skip.drop7 > 0 || skip.bigMove > 0 || skip.ivUnderRv > 0)) return out;
  for (let i = 1; i < days.length; i++) {
    const d = days[i];
    const y = days[i - 1];
    if (d.t - y.t !== DAY_MS || !(d.S > 0 && y.S > 0)) continue;
    if (skip.ivRise > 0 && d.iv > 0 && y.iv > 0 && d.iv / y.iv - 1 > skip.ivRise) { out.set(d.date, "ivRise"); continue; }
    if (skip.bigMove > 0 && d.iv > 0 && Math.abs(Math.log(d.S / y.S)) / (d.iv / Math.sqrt(365)) > skip.bigMove) { out.set(d.date, "bigMove"); continue; }
    if (i < 7 || d.t - days[i - 7].t !== 7 * DAY_MS) continue;
    if (skip.drop7 > 0 && d.S / days[i - 7].S - 1 < -skip.drop7) { out.set(d.date, "drop7"); continue; }
    if (skip.ivUnderRv > 0 && d.iv > 0) {
      const r = [];
      for (let k = i - 6; k <= i; k++) r.push(Math.log(days[k].S / days[k - 1].S));
      const rv = std(r) * Math.sqrt(365);
      if (rv > 0 && d.iv / rv < skip.ivUnderRv) out.set(d.date, "ivUnderRv");
    }
  }
  return out;
}
export const SKIP_LABELS = {
  ivRise: "the IV index rose too much since yesterday",
  bigMove: "yesterday's move was too big",
  drop7: "the price fell too much over 7 days",
  ivUnderRv: "IV was below the last 7 days' realized volatility",
};

// Option half-spread as a fraction of the option's price, by the leg's |delta|: `spreadWing` at 5 delta and
// below, `spreadOtm` at 20 delta, `spread` at 50 delta and in the money, straight lines between.
export function halfSpreadFrac(slip, absDelta) {
  const d = Math.min(Math.abs(absDelta), 0.5);
  if (!Number.isFinite(d)) return slip.spread;
  if (d <= 0.05) return slip.spreadWing;
  if (d <= 0.2) return slip.spreadWing + ((slip.spreadOtm - slip.spreadWing) * (d - 0.05)) / 0.15;
  return slip.spreadOtm + ((slip.spread - slip.spreadOtm) * (d - 0.2)) / 0.3;
}

// The fields a strategy needs on every day it trades. The carry starts on the first day with funding; after
// that a day with incomplete funding stays in (its funding counts as 0 and the run reports it), so its price
// range is still checked for a liquidation.
export function usableDays(days, strategyId) {
  if (STRATEGY_BY_ID[strategyId]?.group !== "perp") return days.filter((d) => d.S > 0 && d.iv > 0);
  const hasFund = (d) => d.fund != null && Number.isFinite(d.fund);
  const first = days.findIndex((d) => d.S > 0 && d.perp > 0 && hasFund(d));
  return first < 0 ? [] : days.slice(first).filter((d) => d.S > 0 && d.perp > 0);
}

// ---------------------------------------------------------------------------------------------------------
// One run over a series of days.

export function runStrategy(allDays, input = {}) {
  const p = normalizeParams(input);
  const strat = STRATEGY_BY_ID[p.strategy];
  const days = usableDays(allDays, p.strategy);
  const T = p.tenorDays / 365;
  const st = { cash: p.capital, coins: 0, opts: [], perpQty: 0, perpPx: 0, coll: 0, phase: "put", stopped: false };
  const flows = new Map();      // month -> { premium, settlement, fees, funding }
  const equity = [];
  const cycles = [];
  const events = [];

  const flow = (d, field, amount) => {
    const key = d.date.slice(0, 7);
    let f = flows.get(key);
    if (!f) flows.set(key, (f = { premium: 0, settlement: 0, fees: 0, funding: 0 }));
    f[field] += amount;
  };
  const event = (d, type, text) => events.push({ date: d.date, type, text });

  const halfSpread = (price, S, absDelta) => Math.max(halfSpreadFrac(p.slip, absDelta) * price, p.slip.minCoin * S);
  const optFee = (price, S) => Math.min(p.fees.option * S, p.fees.optionCap * price);
  const deliveryFee = (intr, S) => (intr > 0 ? Math.min(p.fees.delivery * S, p.fees.optionCap * intr) : 0);
  // ATM IV for an option living from t to expiryT: DVOL, times the weekend factor for options under 7 days.
  const shortDated = p.tenorDays < 7;
  const atmAt = (iv, t, expiryT) => (shortDated ? iv * weekendFactor(p.model, t, expiryT) : iv);
  const sigmaAt = (o, S, t, iv, tl) => ivFor(p.model, atmAt(iv, t, o.expiryT), S, o.K, tl);
  const markAt = (o, S, t, iv) => {
    const tl = (o.expiryT - t) / YEAR_MS;
    if (tl <= 0) return intrinsic(o.kind, S, o.K);
    return black76(o.kind, S, o.K, tl, sigmaAt(o, S, t, iv, tl));
  };
  const absDeltaAt = (o, S, t, iv) => {
    const tl = (o.expiryT - t) / YEAR_MS;
    if (tl <= 0) return intrinsic(o.kind, S, o.K) > 0 ? 1 : 0;
    return Math.abs(black76Delta(o.kind, S, o.K, tl, sigmaAt(o, S, t, iv, tl)));
  };
  const optsValue = (S, t, iv) => st.opts.reduce((v, o) => v + o.side * o.qty * markAt(o, S, t, iv), 0);
  const shortsMaint = (S, t, iv) =>
    st.opts.reduce((v, o) => v + (o.side < 0 ? o.qty * (p.margin.maint * S + markAt(o, S, t, iv)) : 0), 0);
  const spotOf = (d) => (strat.group === "perp" && d.idx > 0 ? d.idx : d.S);
  const equityAt = (d) => st.cash + st.coins * spotOf(d) + st.coll + optsValue(d.S, d.t, d.iv);

  // --- spot and perpetual trades
  const spotCost = p.fees.spot + p.slip.perp;
  const perpCost = p.fees.perp + p.slip.perp;
  function buyCoins(d, usd, why) {
    const px = spotOf(d);
    const q = usd / (px * (1 + spotCost));
    if (!(q > 0)) return 0;
    const cost = q * px * spotCost;
    st.cash -= q * px + cost;
    st.coins += q;
    flow(d, "fees", -cost);
    if (why) event(d, "spot", `Bought ${fmtQty(q)} coins at $${fmtPx(px)} (${why}).`);
    return q;
  }
  function sellCoins(d, q, why) {
    q = Math.min(q, st.coins);
    if (!(q > 0)) return 0;
    const px = spotOf(d);
    const cost = q * px * spotCost;
    st.cash += q * px - cost;
    st.coins -= q;
    if (st.coins < 1e-12) st.coins = 0;
    flow(d, "fees", -cost);
    if (why) event(d, "spot", `Sold ${fmtQty(q)} coins at $${fmtPx(px)} (${why}).`);
    return q;
  }

  // --- options
  const atmOpen = (d) => atmAt(d.iv, d.t, d.t + p.tenorDays * DAY_MS);
  const shortStrike = (kind, d) => {
    const K = p.strikeMode === "delta"
      ? strikeForDelta(kind, kind === "C" ? p.callDelta : p.putDelta, d.S, T, atmOpen(d), p.model)
      : d.S * (kind === "C" ? 1 + p.callPct : 1 - p.putPct);
    return snapStrike(kind, K, d.S);
  };
  const wingStrike = (kind, d, shortK) => {
    let K = p.strikeMode === "delta"
      ? strikeForDelta(kind, p.wingDelta, d.S, T, atmOpen(d), p.model)
      : (kind === "C" ? shortK + p.wingPct * d.S : shortK - p.wingPct * d.S);
    K = snapStrike(kind, Math.max(K, 1e-9), d.S);
    const step = strikeStep(d.S);
    if (kind === "C" && K <= shortK) K = shortK + step;
    if (kind === "P" && K >= shortK) K = shortK - step;
    return K > 0 ? K : null;
  };
  // Price the legs at the model, fill them across the half-spread, size with qtyFn, then book the trade.
  const openOk = new Set(p.openDays);
  const skipAt = strat.group === "options" ? skipReasons(days, p.skip) : new Map();
  const skipped = new Map();    // date -> rule, for the open days a skip rule kept the strategy out
  function openCycle(d, legs, qtyFn) {
    if (openOk.size < 7 && !openOk.has(new Date(d.t).getUTCDay())) return null;   // not an open day: wait
    if (skipAt.has(d.date)) { skipped.set(d.date, skipAt.get(d.date)); return null; }   // a skip rule: wait
    const priced = [];
    const atm = atmOpen(d);
    for (const leg of legs) {
      if (!(leg.K > 0)) return null;
      const iv = ivFor(p.model, atm, d.S, leg.K, T);
      const mid = black76(leg.kind, d.S, leg.K, T, iv);
      const half = halfSpread(mid, d.S, Math.abs(black76Delta(leg.kind, d.S, leg.K, T, iv)));
      const fill = leg.side < 0 ? mid - half : mid + half;
      if (leg.side < 0 && !(fill > 0)) {
        event(d, "skip", `Skipped a cycle: the ${leg.kind === "C" ? "call" : "put"} at ${fmtPx(leg.K)} is worth less than the spread.`);
        return null;
      }
      priced.push({ ...leg, iv, mid, fill, fee: optFee(fill, d.S) });
    }
    const qty = qtyFn(priced);
    if (!(qty > 1e-9)) return null;
    const cyc = {
      id: cycles.length + 1, open: d.date, expiry: dateOf(d.t + p.tenorDays * DAY_MS), S: d.S, iv: d.iv, qty,
      legs: priced.map((l) => ({ kind: l.kind, side: l.side, K: l.K, iv: l.iv, fill: l.fill })),
      premium: 0, settlement: 0, fees: 0, pnl: null, sAtExpiry: null, legsOpen: priced.length, note: "",
    };
    for (const l of priced) {
      const prem = -l.side * qty * l.fill;
      const fee = qty * l.fee;
      st.cash += prem - fee;
      flow(d, "premium", prem);
      flow(d, "fees", -fee);
      cyc.premium += prem;
      cyc.fees -= fee;
      st.opts.push({ kind: l.kind, side: l.side, K: l.K, qty, expiryT: d.t + p.tenorDays * DAY_MS, cyc });
    }
    cycles.push(cyc);
    return cyc;
  }
  function closeLeg(o, d, cash, field) {
    o.cyc.legsOpen -= 1;
    if (o.cyc.legsOpen === 0) o.cyc.pnl = o.cyc.premium + o.cyc.settlement + o.cyc.fees;
    st.cash += cash;
    flow(d, field, cash);
  }
  // Settle every option whose expiry is at or before this day's 08:00 at the day's delivery price.
  function settle(d) {
    const expired = [];
    const keep = [];
    for (const o of st.opts) {
      if (o.expiryT > d.t) { keep.push(o); continue; }
      const intr = intrinsic(o.kind, d.S, o.K);
      const amount = o.side * o.qty * intr;
      const fee = o.qty * deliveryFee(intr, d.S);
      o.cyc.settlement += amount;
      o.cyc.fees -= fee;
      o.cyc.sAtExpiry = d.S;
      flow(d, "fees", -fee);
      st.cash -= fee;
      closeLeg(o, d, amount, "settlement");
      expired.push({ ...o, itm: intr > 0 });
    }
    st.opts = keep;
    return expired;
  }
  // Close every open option at price S (a margin call): shorts bought back, longs sold, across the spread.
  function liquidateOptions(d, S, t, iv, why) {
    for (const o of st.opts) {
      const mid = markAt(o, S, t, iv);
      const half = halfSpread(mid, S, absDeltaAt(o, S, t, iv));
      const px = o.side < 0 ? mid + half : Math.max(mid - half, 0);
      const fee = o.qty * (optFee(px, S) + (o.side < 0 ? p.margin.liqPenalty * S : 0));
      const cash = o.side * o.qty * px;
      o.cyc.settlement += cash;
      o.cyc.fees -= fee;
      o.cyc.sAtExpiry = S;
      o.cyc.note = "liquidated";
      flow(d, "fees", -fee);
      st.cash -= fee;
      closeLeg(o, d, cash, "settlement");
    }
    st.opts = [];
    st.stopped = true;
    event(d, "liquidation", `Margin call ${why} at $${fmtPx(S)}: every option closed, the run stops here.`);
  }

  // --- perpetual (funding carry)
  function openCarry(d) {
    const c = p.carry.collateral;
    const E = st.cash;
    const px = spotOf(d);
    const q = E / (px * (1 + spotCost + c) + d.perp * perpCost);
    if (!(q > 0)) return;
    const spotFees = q * px * spotCost;
    const perpFees = q * d.perp * perpCost;
    st.coins = q;
    st.perpQty = q;
    st.perpPx = d.perp;
    st.coll = E - q * px - spotFees - perpFees;
    st.cash = 0;
    flow(d, "fees", -(spotFees + perpFees));
    event(d, "open", `Opened: bought ${fmtQty(q)} coins at $${fmtPx(px)}, shorted the same on the perpetual at $${fmtPx(d.perp)}.`);
  }
  function closeCarry(d, why) {
    const q = st.perpQty;
    const px = spotOf(d);
    const fees = q * px * spotCost + q * d.perp * perpCost;
    st.cash += st.coins * px + st.coll - fees;
    st.coins = 0;
    st.perpQty = 0;
    st.coll = 0;
    flow(d, "fees", -fees);
    event(d, "close", `Closed both legs (${why}).`);
  }
  function rebalanceCarry(d) {
    const ratio = st.coll / (st.perpQty * d.perp);
    if (ratio >= p.carry.low && ratio <= p.carry.high) return;
    const px = spotOf(d);
    const V = st.coins * px + st.coll;
    const q2 = V / (px * (1 + p.carry.collateral));
    const dq = q2 - st.perpQty;
    const fees = Math.abs(dq) * (px * spotCost + d.perp * perpCost);
    st.coll = V - q2 * px - fees;
    st.coins = q2;
    st.perpQty = q2;
    flow(d, "fees", -fees);
    event(d, "rebalance", `Rebalanced: collateral was ${(ratio * 100).toFixed(0)} % of the short, now ${(p.carry.collateral * 100).toFixed(0)} % (size ${dq < 0 ? "cut" : "raised"} by ${fmtQty(Math.abs(dq))} coins).`);
  }
  function trailingFunding(i) {
    let s = 0;
    let n = 0;
    for (let j = Math.max(0, i - p.carry.filterDays + 1); j <= i; j++) {
      if (days[j].fund != null) { s += days[j].fund; n++; }
    }
    return n ? s / n : 0;
  }

  // --- intraday risk over the 24 h before this day's 08:00, from the perpetual's high and low
  function intraday(d, prev) {
    if (!(d.perpHi > 0 && d.perpLo > 0 && prev.perp > 0)) return;
    if (strat.id === "short-strangle" && st.opts.length) {
      const iv = Math.max(prev.iv, d.iv);
      for (const ratio of [d.perpHi / prev.perp, d.perpLo / prev.perp]) {
        const Sx = prev.S * ratio;
        const eq = st.cash + optsValue(Sx, prev.t, iv);
        if (eq < shortsMaint(Sx, prev.t, iv)) {
          liquidateOptions(d, Sx, prev.t, iv, `during the day (price touched about $${fmtPx(Sx)})`);
          return;
        }
      }
    }
    if (st.perpQty > 0) {
      const worst = d.perpHi;
      const coll = st.coll - st.perpQty * (worst - st.perpPx);
      if (coll < p.margin.perpMaint * st.perpQty * worst) {
        const fees = st.perpQty * worst * (perpCost + p.margin.liqPenalty);
        st.coll = coll - fees;
        st.perpQty = 0;
        flow(d, "fees", -fees);
        sellCoins(d, st.coins, "after the perpetual was liquidated");
        st.cash += st.coll;
        st.coll = 0;
        st.stopped = true;
        event(d, "liquidation", `The short perpetual was liquidated near $${fmtPx(worst)}; the coins were sold at 08:00. The run stops here.`);
      }
    }
  }

  function accruePerp(d) {
    st.coll -= st.perpQty * (d.perp - st.perpPx);
    st.perpPx = d.perp;
    const known = d.fund != null && Number.isFinite(d.fund);
    if (!known) event(d, "nofund", "Funding data incomplete for this day: counted as 0.");
    const f = (known ? d.fund : 0) * st.perpQty * spotOf(d);
    st.coll += f;
    flow(d, "funding", f);
  }

  function decide(d, i, expired) {
    switch (strat.id) {
      case "covered-call": {
        if (i === 0) buyCoins(d, st.cash, "start: the coins the calls are written on");
        if (st.cash < 0 && st.coins > 0) sellCoins(d, -st.cash / (d.S * (1 - spotCost)), "to pay the call that ended in the money");
        if (!st.opts.length && st.coins > 0) openCycle(d, [{ kind: "C", side: -1, K: shortStrike("C", d) }], () => st.coins);
        break;
      }
      case "cash-secured-put": {
        if (!st.opts.length && st.cash > 0) {
          const K = shortStrike("P", d);
          openCycle(d, [{ kind: "P", side: -1, K }], () => st.cash / K);
        }
        break;
      }
      case "wheel": {
        for (const o of expired) {
          if (!o.itm) continue;
          if (o.kind === "P") {
            buyCoins(d, Math.min(st.cash, o.qty * d.S * (1 + spotCost)), `put assigned at ${fmtPx(o.K)}`);
            st.phase = "call";
          } else {
            sellCoins(d, st.coins, `called away at ${fmtPx(o.K)}`);
            st.phase = "put";
          }
        }
        if (st.phase === "call" && !(st.coins > 1e-9)) st.phase = "put";
        if (!st.opts.length) {
          if (st.phase === "put" && st.cash > 0) {
            const K = shortStrike("P", d);
            openCycle(d, [{ kind: "P", side: -1, K }], () => st.cash / K);
          } else if (st.phase === "call") {
            openCycle(d, [{ kind: "C", side: -1, K: shortStrike("C", d) }], () => st.coins);
          }
        }
        break;
      }
      case "short-strangle": {
        if (!st.opts.length && st.cash > 0) {
          const legs = [{ kind: "C", side: -1, K: shortStrike("C", d) }, { kind: "P", side: -1, K: shortStrike("P", d) }];
          openCycle(d, legs, (priced) => {
            let im = 0;
            for (const l of priced) {
              const otm = l.kind === "C" ? Math.max(l.K - d.S, 0) / d.S : Math.max(d.S - l.K, 0) / d.S;
              im += Math.max(p.margin.initial - otm, p.margin.initialMin) * d.S + l.mid;
            }
            return Math.min((st.cash * p.notional) / d.S, st.cash / im);
          });
        }
        break;
      }
      case "iron-condor": {
        if (!st.opts.length && st.cash > 0) {
          const kc = shortStrike("C", d);
          const kp = shortStrike("P", d);
          const legs = [
            { kind: "C", side: -1, K: kc }, { kind: "P", side: -1, K: kp },
            { kind: "C", side: 1, K: wingStrike("C", d, kc) }, { kind: "P", side: 1, K: wingStrike("P", d, kp) },
          ];
          openCycle(d, legs, (priced) => {
            const credit = priced.reduce((s, l) => s - l.side * l.fill, 0) - priced.reduce((s, l) => s + l.fee, 0);
            const width = Math.max(legs[2].K - kc, kp - legs[3].K);
            const maxLoss = width - credit;
            if (!(maxLoss > 0)) return 0;
            return Math.min((st.cash * p.notional) / d.S, st.cash / maxLoss);
          });
        }
        break;
      }
      case "funding-carry": {
        const wantIn = p.carry.filter === "none" || trailingFunding(i) > 0;
        if (st.perpQty > 0) {
          if (!wantIn) closeCarry(d, `${p.carry.filterDays}-day average funding below 0`);
          else rebalanceCarry(d);
        } else if (wantIn && st.cash > 0) openCarry(d);
        break;
      }
    }
  }

  let prev = null;
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    if (!st.stopped) {
      if (prev) intraday(d, prev);
      if (!st.stopped && st.perpQty > 0) accruePerp(d);
      const expired = st.stopped ? [] : settle(d);
      if (!st.stopped && strat.id === "short-strangle" && st.opts.length) {
        const eq = equityAt(d);
        if (eq < shortsMaint(d.S, d.t, d.iv)) liquidateOptions(d, d.S, d.t, d.iv, "at 08:00");
      }
      if (!st.stopped) decide(d, i, expired);
    }
    equity.push({ date: d.date, t: d.t, S: d.S, value: equityAt(d) });
    prev = d;
  }

  const months = monthRows(equity, flows, p.capital);
  return { params: p, strategy: strat, capital: p.capital, days: days.length, first: days[0]?.date ?? null,
    last: days.at(-1)?.date ?? null, equity, months, cycles, events, stopped: st.stopped,
    skipped: { days: skipped.size, byRule: [...skipped.values()].reduce((o, r) => ({ ...o, [r]: (o[r] ?? 0) + 1 }), {}) },
    open: { coins: st.coins, options: st.opts.length, perp: st.perpQty } };
}

// One row per calendar month: cash in and out by kind, the month's total P&L (equity change) and the rest of it
// ("other": the coin's price move, the hedge, open options marked to the model).
function monthRows(equity, flows, capital) {
  const rows = [];
  let start = capital;
  let cur = null;
  for (const e of equity) {
    const key = e.date.slice(0, 7);
    if (!cur || cur.month !== key) {
      if (cur) { start = cur.endEquity; }
      cur = { month: key, startEquity: start, endEquity: e.value, firstDate: e.date, lastDate: e.date };
      rows.push(cur);
    }
    cur.endEquity = e.value;
    cur.lastDate = e.date;
  }
  for (const r of rows) {
    const f = flows.get(r.month) ?? { premium: 0, settlement: 0, fees: 0, funding: 0 };
    Object.assign(r, f);
    r.income = f.premium + f.settlement + f.fees + f.funding;
    r.pnl = r.endEquity - r.startEquity;
    r.other = r.pnl - r.income;
    r.ret = r.startEquity > 0 ? r.pnl / r.startEquity : 0;
    r.incomePct = r.startEquity > 0 ? r.income / r.startEquity : 0;
    const [y, m] = r.month.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    r.partial = Number(r.firstDate.slice(8)) !== 1 || Number(r.lastDate.slice(8)) !== daysInMonth;
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------------
// Measures of a run.

export function computeMetrics(res) {
  const cap = res.capital;
  const eq = res.equity;
  const last = eq.length ? eq.at(-1).value : cap;
  const totalReturn = last / cap - 1;
  const years = eq.length > 1 ? (eq.at(-1).t - eq[0].t) / YEAR_MS : 0;
  const cagr = years >= 0.25 && last > 0 ? (last / cap) ** (1 / years) - 1 : null;

  const rets = [];
  let prevV = cap;
  let worstDay = { ret: 0, date: null };
  for (const e of eq) {
    const r = prevV > 0 ? e.value / prevV - 1 : 0;
    rets.push(r);
    if (r < worstDay.ret) worstDay = { ret: r, date: e.date };
    prevV = e.value;
  }
  const sd = std(rets);
  const vol = sd * Math.sqrt(365);
  const sharpe = sd > 0 ? (mean(rets) / sd) * Math.sqrt(365) : null;

  let peak = cap;
  let peakDate = eq[0]?.date ?? null;
  let maxDD = 0;
  let ddPeak = null;
  let ddTrough = null;
  let under = 0;
  let longestUnder = 0;
  for (const e of eq) {
    if (e.value >= peak) { peak = e.value; peakDate = e.date; under = 0; } else { under++; longestUnder = Math.max(longestUnder, under); }
    const dd = peak > 0 ? e.value / peak - 1 : 0;
    if (dd < maxDD) { maxDD = dd; ddPeak = peakDate; ddTrough = e.date; }
  }

  const full = res.months.filter((m) => !m.partial);
  const ms = full.length ? full : res.months;
  const inc = ms.map((m) => m.income);
  const incPct = ms.map((m) => m.incomePct);
  const sortedInc = [...inc].sort((a, b) => a - b);
  let worstIncome = null;
  let worstMonth = null;
  for (const m of ms) {
    if (!worstIncome || m.income < worstIncome.income) worstIncome = m;
    if (!worstMonth || m.ret < worstMonth.ret) worstMonth = m;
  }
  const monthRets = ms.map((m) => m.ret).sort((a, b) => a - b);
  const k = Math.max(1, Math.floor(monthRets.length * 0.05));
  const cvar5 = monthRets.length ? mean(monthRets.slice(0, k)) : null;

  const done = res.cycles.filter((c) => c.pnl != null);
  let worstCycle = null;
  for (const c of done) if (!worstCycle || c.pnl < worstCycle.pnl) worstCycle = c;

  let bh = null;
  if (eq.length > 1) {
    let pk = eq[0].S;
    let dd = 0;
    for (const e of eq) { pk = Math.max(pk, e.S); dd = Math.min(dd, e.S / pk - 1); }
    bh = { ret: eq.at(-1).S / eq[0].S - 1, maxDD: dd };
  }

  return {
    finalEquity: last, totalReturn, cagr, years, vol, sharpe,
    maxDD, ddPeak, ddTrough, longestUnderwaterDays: longestUnder, worstDay,
    months: res.months.length, fullMonths: full.length,
    avgIncome: inc.length ? mean(inc) : 0, medianIncome: sortedInc.length ? quantileSorted(sortedInc, 0.5) : 0,
    avgIncomePct: incPct.length ? mean(incPct) : 0,
    positiveIncomeShare: inc.length ? inc.filter((x) => x > 0).length / inc.length : 0,
    worstIncomeMonth: worstIncome ? { month: worstIncome.month, income: worstIncome.income, pct: worstIncome.incomePct } : null,
    worstMonth: worstMonth ? { month: worstMonth.month, ret: worstMonth.ret, pnl: worstMonth.pnl } : null,
    cvar5,
    cycles: done.length, cycleWinShare: done.length ? done.filter((c) => c.pnl > 0).length / done.length : null,
    worstCycle: worstCycle ? { open: worstCycle.open, expiry: worstCycle.expiry, pnl: worstCycle.pnl, pct: worstCycle.pnl / (worstCycle.qty * worstCycle.S) } : null,
    liquidations: res.events.filter((e) => e.type === "liquidation").length,
    buyHold: bh,
  };
}

// Re-run with the ATM IV scaled: what if real option prices sat 5 % above, or 5 % or 10 % below, the model?
// (The defaults are calibrated to real trades; a seller's real fills can still come in below a trade-based IV.)
export const SENSITIVITY_FACTORS = [1.05, 1, 0.95, 0.9];
export function ivSensitivity(days, input) {
  const p = normalizeParams(input);
  if (STRATEGY_BY_ID[p.strategy].group !== "options") return [];
  return SENSITIVITY_FACTORS.map((f) => {
    const res = runStrategy(days, { ...p, model: { ...p.model, ivScale: p.model.ivScale * f } });
    const m = computeMetrics(res);
    return { factor: f, ivScale: p.model.ivScale * f, totalReturn: m.totalReturn, avgIncome: m.avgIncome,
      avgIncomePct: m.avgIncomePct, maxDD: m.maxDD, worstMonthRet: m.worstMonth?.ret ?? null, liquidations: m.liquidations };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Forward Monte Carlo: block bootstrap of real days.
//
// Each simulated day copies one real day's moves: the index return, the change in ATM IV (pulled back toward
// its long-run average by meanRev per day, kept inside the history's range), the funding rate, the basis and
// the perpetual's intraday high/low. Days come in blocks of `block` consecutive real days, so calm and wild
// stretches, and the link between price drops and IV spikes, stay as they were.
//
// method "aligned" (the default): a block starts on a real day of the same UTC weekday as the simulated day it
// fills, so weekends land on weekends (gold rests then; crypto is calmer), and each day's move and intraday
// range are scaled by the path's IV ÷ the real day's IV. A real day keeps its "move ÷ what the IV expected"
// ratio at any IV level: that ratio is an option seller's edge, and the raw method loses it whenever the path's
// IV drifts away from the real day's.

export function buildSampler(days) {
  const rows = [];
  for (let i = 1; i < days.length; i++) {
    const a = days[i - 1];
    const b = days[i];
    if (b.t - a.t !== DAY_MS || !(a.S > 0 && b.S > 0 && a.iv > 0 && b.iv > 0)) continue;
    const sd = a.iv / Math.sqrt(365);   // the one-day move the IV expected
    const hi = b.perpHi > 0 && a.perp > 0 ? b.perpHi / a.perp : null;
    const lo = b.perpLo > 0 && a.perp > 0 ? b.perpLo / a.perp : null;
    rows.push({
      t: a.t, dow: new Date(a.t).getUTCDay(),
      r: Math.log(b.S / a.S), v: Math.log(b.iv / a.iv),
      fund: b.fund != null && Number.isFinite(b.fund) ? b.fund : null,
      basis: b.perp > 0 ? b.perp / (b.idx > 0 ? b.idx : b.S) - 1 : null,
      hi, lo,
      z: Math.log(b.S / a.S) / sd, zHi: hi ? Math.log(hi) / sd : null, zLo: lo ? Math.log(lo) / sd : null,
    });
  }
  const ivs = days.filter((d) => d.iv > 0).map((d) => d.iv);
  return { rows, ivMin: Math.min(...ivs), ivMax: Math.max(...ivs), lnIvMean: mean(ivs.map(Math.log)), starts: new Map() };
}

// Aligned method: for a block of L days, the rows a block may start at, by weekday (the next L rows are L days
// in a row). Cached on the sampler.
function alignedStarts(sampler, L) {
  if (sampler.starts.has(L)) return sampler.starts.get(L);
  const rows = sampler.rows;
  const by = [[], [], [], [], [], [], []];
  for (let j = 0; j + L <= rows.length; j++) if (rows[j + L - 1].t - rows[j].t === (L - 1) * DAY_MS) by[rows[j].dow].push(j);
  sampler.starts.set(L, by);
  return by;
}

export function makePath(sampler, start, horizonDays, block, rand, meanRev, method = "raw") {
  const rows = sampler.rows;
  const L = Math.max(1, Math.min(block, rows.length));
  const aligned = method === "aligned";
  const starts = aligned ? alignedStarts(sampler, L) : null;
  const out = [{ ...start }];
  let S = start.S;
  let lnIv = Math.log(start.iv);
  let perp = start.perp > 0 ? start.perp : start.S;
  let j = 0;
  let left = 0;
  const lo = Math.log(sampler.ivMin);
  const hi = Math.log(sampler.ivMax);
  for (let k = 1; k <= horizonDays; k++) {
    if (left === 0) {
      if (aligned) {
        const pool = starts[new Date(start.t + (k - 1) * DAY_MS).getUTCDay()];   // the weekday this move starts on
        j = pool[Math.floor(rand() * pool.length)];
      } else j = Math.floor(rand() * (rows.length - L + 1));
      left = L;
    } else j++;
    left--;
    const row = rows[j];
    const sd = Math.exp(lnIv) / Math.sqrt(365);   // the path's expected one-day move, before today's IV change
    S *= Math.exp(aligned ? row.z * sd : row.r);
    const hiR = aligned ? (row.zHi != null ? Math.exp(row.zHi * sd) : null) : row.hi;
    const loR = aligned ? (row.zLo != null ? Math.exp(row.zLo * sd) : null) : row.lo;
    lnIv = Math.min(Math.max(lnIv + row.v - meanRev * (lnIv - sampler.lnIvMean), lo), hi);
    const prevPerp = perp;
    perp = S * (1 + (row.basis ?? 0));
    const t = start.t + k * DAY_MS;
    out.push({
      date: dateOf(t), t, S, idx: S, iv: Math.exp(lnIv), fund: row.fund ?? 0, perp,
      perpHi: hiR ? Math.max(prevPerp * hiR, perp, prevPerp) : null,
      perpLo: loR ? Math.min(prevPerp * loR, perp, prevPerp) : null,
    });
  }
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

export async function runForward(history, input, mcInput = {}, onProgress = null) {
  const p = normalizeParams(input);
  const mc = normalizeMc(mcInput);
  const usable = usableDays(history, p.strategy);
  const sampler = buildSampler(history.filter((d) => d.S > 0 && d.iv > 0));
  if (sampler.rows.length < 30 || !usable.length) throw new Error("Not enough history to simulate from.");
  if (mc.method === "aligned" && alignedStarts(sampler, Math.max(1, Math.min(mc.block, sampler.rows.length))).some((pool) => !pool.length)) {
    throw new Error("Not enough days in a row for every weekday: resample from an earlier date, use shorter blocks, or draw raw days.");
  }
  const start = usable.at(-1);
  const rand = rng(mc.seed);
  const H = mc.horizonDays;
  const curves = [];
  const finals = [];
  const dds = [];
  const incomes = [];
  const incomePcts = [];
  const worstMonths = [];
  const avgIncomes = [];
  const byMonth = [];
  let liquidated = 0;
  for (let n = 0; n < mc.paths; n++) {
    const path = makePath(sampler, start, H, mc.block, rand, mc.meanRev, mc.method);
    const res = runStrategy(path, p);
    const m = computeMetrics(res);
    const curve = new Float64Array(res.equity.length);
    res.equity.forEach((e, i) => { curve[i] = e.value; });
    curves.push(curve);
    finals.push(m.totalReturn);
    dds.push(m.maxDD);
    worstMonths.push(m.worstMonth?.ret ?? 0);
    avgIncomes.push(m.avgIncome);
    if (m.liquidations) liquidated++;
    res.months.forEach((row, i) => {
      if (!row.partial) { incomes.push(row.income); incomePcts.push(row.incomePct); }
      (byMonth[i] ??= { month: i + 1, label: row.month, incomes: [], partial: row.partial }).incomes.push(row.income);
    });
    if (onProgress && n % 20 === 19) { onProgress((n + 1) / mc.paths); await tick(); }
  }
  const fan = [];
  const len = Math.min(...curves.map((c) => c.length));
  for (let i = 0; i < len; i++) {
    const col = curves.map((c) => c[i]).sort((a, b) => a - b);
    fan.push({ day: i, date: dateOf(start.t + i * DAY_MS), p5: quantileSorted(col, 0.05), p25: quantileSorted(col, 0.25),
      p50: quantileSorted(col, 0.5), p75: quantileSorted(col, 0.75), p95: quantileSorted(col, 0.95) });
  }
  const qs = [0.01, 0.05, 0.25, 0.5, 0.75, 0.95];
  const pick = (xs) => Object.fromEntries(quantiles(xs, qs).map((v, i) => [`p${Math.round(qs[i] * 100)}`, v]));
  if (onProgress) onProgress(1);
  return {
    params: p, mc, strategy: STRATEGY_BY_ID[p.strategy], capital: p.capital,
    start: { date: start.date, S: start.S, iv: start.iv, fund: start.fund ?? null },
    historyFrom: history[0]?.date ?? null, historyTo: history.at(-1)?.date ?? null, sampleDays: sampler.rows.length,
    totalReturn: { ...pick(finals), mean: mean(finals) },
    maxDD: pick(dds),
    worstMonth: pick(worstMonths),
    monthlyIncome: { ...pick(incomes), mean: mean(incomes) },
    monthlyIncomePct: { ...pick(incomePcts), mean: mean(incomePcts) },
    avgIncome: pick(avgIncomes),
    probLoss: finals.filter((x) => x < 0).length / finals.length,
    probLiquidation: liquidated / mc.paths,
    fan,
    byMonth: byMonth.map((b) => {
      const s = [...b.incomes].sort((x, y) => x - y);
      return { month: b.month, label: b.label, partial: b.partial, p5: quantileSorted(s, 0.05), p50: quantileSorted(s, 0.5), p95: quantileSorted(s, 0.95) };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Perpetual data: funding and basis by month, and trailing averages.

export function perpSummary(days) {
  const withF = days.filter((d) => d.fund != null && Number.isFinite(d.fund));
  const groups = new Map();
  for (const d of withF) {
    const key = d.date.slice(0, 7);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { month: key, f: [], b: [] }));
    g.f.push(d.fund);
    if (d.perp > 0) g.b.push(d.perp / (d.idx > 0 ? d.idx : d.S) - 1);
  }
  const months = [...groups.values()].map((g) => ({
    month: g.month, apr: mean(g.f) * 365, negShare: g.f.filter((x) => x < 0).length / g.f.length,
    basis: g.b.length ? mean(g.b) : null, days: g.f.length,
  }));
  const trail = (n) => {
    const xs = withF.slice(-n).map((d) => d.fund);
    return xs.length ? { apr: mean(xs) * 365, negShare: xs.filter((x) => x < 0).length / xs.length, days: xs.length } : null;
  };
  const lastD = days.at(-1);
  return {
    months, from: withF[0]?.date ?? null, to: withF.at(-1)?.date ?? null,
    trailing: { d7: trail(7), d30: trail(30), d90: trail(90), d365: trail(365), all: trail(withF.length) },
    basisNow: lastD && lastD.perp > 0 ? lastD.perp / (lastD.idx > 0 ? lastD.idx : lastD.S) - 1 : null,
  };
}

// ---------------------------------------------------------------------------------------------------------
// The assumptions behind a run, in words, for the page and the reports.

export function assumptions(input) {
  const p = normalizeParams(input);
  const s = STRATEGY_BY_ID[p.strategy];
  const pc = (x, d = 2) => `${+(x * 100).toFixed(d)} %`;
  const out = [];
  const gold = p.coin === "XAU";
  const venue = gold ? "Bybit" : "Deribit";
  const unit = gold ? "ounce" : "coin";
  out.push(["Prices", gold
    ? "Daily steps at 08:00 UTC. Gold is Bybit's PAXGUSDT index at 08:00 (PAXG: a token backed by one troy ounce of gold, traded all week, so weekends move a little; Bybit's XAUT options settle on a similar gold-token index at 08:00). One unit = one ounce. Nothing between two 08:00 prices is seen, except the perpetual's daily high and low (used for margin calls)."
    : "Daily steps at 08:00 UTC. The index price is Deribit's delivery price (a 30-minute average before 08:00), the price Deribit options settle at. Nothing between two 08:00 prices is seen, except the perpetual's daily high and low (used for margin calls)."]);
  if (s.group === "options") {
    const day = (x) => +Number(x).toFixed(3);
    const weekend = p.tenorDays < 7
      ? ` Options under 7 days are priced day by day over their life (variance-weighted): a weekday's 24 h at × ${day(p.model.wkdScale)}, a 24 h opened on Saturday at × ${day(p.model.satScale)} of a weekday and one opened on Sunday at × ${day(p.model.sunScale)} of a weekday.`
      : "";
    const source = gold
      ? "The gold defaults come from one snapshot of Bybit's XAUT option board (2026-12-03: weeklies at 1.00–1.02 × GVZ, the next 1-day weekday expiry at 0.92–0.96) and from PAXG's real moves 2022–2026 (a Saturday-open 24 h moves 0.40 × a weekday's, a Sunday-open 0.82). The board priced Saturday higher in that one thin snapshot; the default does not count on it."
      : "The defaults come from real Deribit option trades (2023–2026): 1-day IV ≈ 0.87–0.91 × DVOL on weekday opens, about 0.44 (BTC) to 0.56 (ETH) on Saturday opens and 0.70 on Sunday opens; 7-day ≈ 0.90–0.92.";
    const index = gold
      ? "GVZ (CBOE's 30-day implied volatility of gold, from GLD options; the last close before the day)"
      : "DVOL (Deribit's 30-day implied volatility index, its value at 00:00 UTC)";
    out.push(["Option prices (modelled)", `Not real quotes: Black-76 with r = 0 and the forward taken as the index. ATM IV = ${index} × ${p.model.ivScale}.${weekend} Skew: IV rises ${pc(p.model.skewPut, 0)} of the ATM IV per standard deviation below the price and ${pc(p.model.skewCall, 0)} per standard deviation above. ${source} Real quotes still move around that from day to day: see the IV sensitivity table.`]);
    const opens = p.openDays.length < 7
      ? ` New cycles open only on ${p.openDays.map((x) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][x]).join(", ")} (08:00 UTC); on other days the strategy waits.`
      : "";
    // Only the legs this strategy sells (a cash-secured put has no call).
    const sells = (kind) => s.legs.includes(kind);
    const legText = p.strikeMode === "delta"
      ? [sells("call") && `short call at ${p.callDelta} delta`, sells("put") && `short put at ${p.putDelta} delta`]
      : [sells("call") && `short call ${pc(p.callPct, 1)} above the price`, sells("put") && `short put ${pc(p.putPct, 1)} below the price`];
    const legs = legText.filter(Boolean).join(", ");
    const Legs = legs.charAt(0).toUpperCase() + legs.slice(1);
    out.push(["Strikes", p.strikeMode === "delta"
      ? `${Legs}${s.id === "iron-condor" ? `, wings at ${p.wingDelta} delta` : ""}; snapped outward to a ${venue}-like grid (about 1.25 % steps). Life ${p.tenorDays} days; the next cycle opens when one settles.${opens}`
      : `${Legs}${s.id === "iron-condor" ? `, wings ${pc(p.wingPct, 1)} beyond them` : ""}; snapped outward to a ${venue}-like grid. Life ${p.tenorDays} days; the next cycle opens when one settles.${opens}`]);
    const sk = p.skip;
    const rules = [
      sk.ivRise > 0 ? `the ${gold ? "GVZ" : "DVOL"} rose more than ${pc(sk.ivRise, 1)} since yesterday` : null,
      sk.bigMove > 0 ? `yesterday's move was bigger than ${sk.bigMove} expected days (IV ÷ √365)` : null,
      sk.drop7 > 0 ? `the price fell more than ${pc(sk.drop7, 1)} over the last 7 days` : null,
      sk.ivUnderRv > 0 ? `IV ÷ the last 7 days' realized volatility was below ${sk.ivUnderRv}` : null,
    ].filter(Boolean);
    if (rules.length) out.push(["Skip rules", `No new cycle on a day when ${rules.join(", or ")}; the strategy waits for the next open day. The rules only look at days before the open (no lookahead).`]);
    out.push(["Fills", `Sell at the model price minus a half-spread, buy at plus. The half-spread depends on the leg's delta: ${pc(p.slip.spread, 1)} of the price at the money, ${pc(p.slip.spreadOtm, 1)} at 20 delta, ${pc(p.slip.spreadWing, 1)} at 5 delta and below (straight lines between; the defaults are measured from ${gold ? "Bybit's two-sided XAUT quotes, one snapshot" : "Deribit trades"}), and at least ${p.slip.minCoin} ${unit}. A cycle is skipped when the premium is below the spread.`]);
    out.push([`Fees (assumed, check ${venue}'s fee page)`, `Options ${pc(p.fees.option, 3)} of the index per ${unit}, capped at ${pc(p.fees.optionCap, 1)} of the option price; delivery ${pc(p.fees.delivery, 3)} (same cap) when in the money; spot ${pc(p.fees.spot, 3)} plus ${pc(p.slip.perp, 3)} slippage.`]);
  } else {
    out.push(["Funding", gold
      ? "Bybit's PAXGUSDT perpetual funding, the 8-hour settlements summed over each 24 h before 08:00 UTC; the short leg receives it when it is positive and pays when it is negative. The spot leg is PAXG; the perpetual is USDT-margined (linear)."
      : "Deribit perpetual funding, hourly rates summed over each 24 h before 08:00 UTC; the short leg receives it when it is positive and pays when it is negative. The perpetual is modelled as USD-margined (linear); Deribit's own BTC and ETH perpetuals are coin-margined."]);
    out.push([`Fees (assumed, check ${venue}'s fee page)`, `Perpetual ${pc(p.fees.perp, 3)}, spot ${pc(p.fees.spot, 3)}, plus ${pc(p.slip.perp, 3)} slippage on every spot and perpetual trade.`]);
  }
  const margin = {
    "covered-call": "Fully covered: one coin held for every call sold. A call that ends in the money is paid in cash; coins are sold to pay it when the cash runs out, so the coin count can shrink.",
    "cash-secured-put": "Fully cash-secured: strike × size kept in cash. No leverage, so no margin call.",
    "wheel": "Puts fully cash-secured. A put that ends in the money is treated as assigned: the coins are bought at the 08:00 price (cash-settled loss + a spot buy = paying the strike). A call in the money sells the coins.",
    "short-strangle": `On margin, after Deribit's standard margin (an approximation${gold ? "; Bybit's margin for gold options differs" : ""}): initial max(${pc(p.margin.initial, 0)} − OTM, ${pc(p.margin.initialMin, 0)}) × index + option price; maintenance ${pc(p.margin.maint, 1)} × index + option price per short option. Size = equity × ${p.notional} / price, cut to what the initial margin allows. Checked at 08:00 and at the perpetual's daily high and low; a breach closes everything (plus a ${pc(p.margin.liqPenalty, 1)} penalty) and stops the run.`,
    "iron-condor": `Collateral = the condor's maximum loss, so there is no margin call. Size = equity × ${p.notional} / price, capped so the maximum loss fits the equity.`,
    "funding-carry": `Spot coins plus a short perpetual of the same size. USD collateral for the short = ${pc(p.carry.collateral, 0)} of its notional, rebalanced back to that when it leaves ${pc(p.carry.low, 0)}–${pc(p.carry.high, 0)}. Liquidated if the collateral at the day's perpetual high falls below ${pc(p.margin.perpMaint, 1)} maintenance (plus a ${pc(p.margin.liqPenalty, 1)} penalty).${p.carry.filter === "funding" ? ` Filter: out of the market while the ${p.carry.filterDays}-day average funding is below 0.` : ""}`,
  }[s.id];
  out.push(["Margin and collateral", margin]);
  out.push(["Left out", "Interest on cash or stablecoins, coin-settled (inverse) contract effects, taxes, exchange and counterparty risk, and orders too large for the order book."]);
  out.push(["Use", "Paper research only: no orders are placed and this is not financial advice. Past results and simulations do not predict future returns."]);
  return out;
}

// ---------------------------------------------------------------------------------------------------------

function fmtPx(x) {
  return x >= 1000 ? Math.round(x).toLocaleString("en-US") : x.toFixed(2);
}
function fmtQty(q) {
  return q >= 100 ? q.toFixed(1) : q >= 1 ? q.toFixed(3) : q.toFixed(4);
}
