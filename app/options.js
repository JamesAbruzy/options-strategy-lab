// Options math for the builder: Black-76 pricing (r = 0, the forward as the underlying), payoff at
// expiry and on a date before it, max profit / loss, breakevens, the market-implied chance of profit,
// net Greeks, and the strategy presets. Pure: no DOM, no network, so `node --test` can load it.
//
// A leg is one of
//   { kind: "C" | "P", side: 1 | -1, qty, strike, premium, iv }   premium in USD per 1 coin, iv in %
//   { kind: "U", side: 1 | -1, qty, entry }                         the coin itself (spot or perp)
// side 1 = buy, -1 = sell. qty is in units of the asset: coins (one Deribit BTC or ETH option = 1 coin) or
// troy ounces of gold (one Bybit XAUT option = 1 XAUT = 1 oz).

export const YEAR_MS = 365 * 24 * 3600 * 1000;

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, |error| < 1.5e-7).
export function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// Black-76 price of one option on forward F. T in years, sigma as a fraction (0.55 = 55%).
export function optionPrice(kind, F, K, T, sigma) {
  if (!(F > 0) || !(K > 0)) return kind === "C" ? Math.max(F - K, 0) : Math.max(K - F, 0);
  if (!(T > 0) || !(sigma > 0)) return kind === "C" ? Math.max(F - K, 0) : Math.max(K - F, 0);
  const sd = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd;
  const d2 = d1 - sd;
  return kind === "C" ? F * normCdf(d1) - K * normCdf(d2) : K * normCdf(-d2) - F * normCdf(-d1);
}

// Greeks of one long option: delta, gamma (per $1), theta (USD per day), vega (USD per 1 vol point).
export function optionGreeks(kind, F, K, T, sigma) {
  if (!(T > 0) || !(sigma > 0) || !(F > 0) || !(K > 0)) {
    const itm = kind === "C" ? F > K : F < K;
    return { delta: itm ? (kind === "C" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
  }
  const sqT = Math.sqrt(T);
  const sd = sigma * sqT;
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd;
  const pdf = normPdf(d1);
  return {
    delta: kind === "C" ? normCdf(d1) : normCdf(d1) - 1,
    gamma: pdf / (F * sd),
    theta: -(F * pdf * sigma) / (2 * sqT) / 365,
    vega: (F * pdf * sqT) / 100,
  };
}

// P&L of one leg (USD) if the expiry's forward is at S with T years left (T <= 0 = at expiry, where the
// forward and the coin's price are the same). coinScale = coin price / forward before expiry, so a coin leg
// doesn't count the gap between the two (the basis) as profit.
export function legPnl(leg, S, T, coinScale = 1) {
  if (leg.kind === "U") return leg.side * leg.qty * (S * (T > 0 ? coinScale : 1) - leg.entry);
  const value = T > 0 ? optionPrice(leg.kind, S, leg.strike, T, leg.iv / 100) : (leg.kind === "C" ? Math.max(S - leg.strike, 0) : Math.max(leg.strike - S, 0));
  return leg.side * leg.qty * (value - leg.premium);
}

export function pnl(legs, S, T = 0, coinScale = 1) {
  let total = 0;
  for (const leg of legs) total += legPnl(leg, S, T, coinScale);
  return total;
}

// Money paid (> 0) or received (< 0) to open the options legs. The coin legs are not counted.
export function netPremium(legs) {
  let total = 0;
  for (const leg of legs) if (leg.kind !== "U") total += leg.side * leg.qty * leg.premium;
  return total;
}

// The payoff at expiry is straight between strikes, so its extremes and zeros are found exactly from
// the corner points: S = 0, each strike, and the slope above the highest strike.
function corners(legs) {
  const ks = [...new Set(legs.filter((l) => l.kind !== "U").map((l) => l.strike))].sort((a, b) => a - b);
  return [0, ...ks.filter((k) => k > 0)];
}

export function slopeAbove(legs) {
  let slope = 0;
  for (const leg of legs) if (leg.kind === "C" || leg.kind === "U") slope += leg.side * leg.qty;
  return slope;
}

const EPS = 1e-9;

export function payoffStats(legs) {
  if (!legs.length) return { maxProfit: 0, maxLoss: 0, unlimitedProfit: false, unlimitedLoss: false, breakevens: [], maxProfitAt: null, maxLossAt: null, maxProfitRange: [], maxLossRange: [] };
  const xs = corners(legs);
  const ys = xs.map((x) => pnl(legs, x, 0));
  const slope = slopeAbove(legs);
  let maxProfit = -Infinity, maxLoss = Infinity, maxProfitAt = null, maxLossAt = null;
  xs.forEach((x, i) => {
    if (ys[i] > maxProfit + EPS) { maxProfit = ys[i]; maxProfitAt = x; }
    if (ys[i] < maxLoss - EPS) { maxLoss = ys[i]; maxLossAt = x; }
  });
  const unlimitedProfit = slope > EPS;
  const unlimitedLoss = slope < -EPS;
  // Where the best and worst cases happen: a list of [from, to] stretches of price, to = Infinity when it
  // holds for every higher price.
  const rangeOf = (target, flatAbove) => {
    const at = xs.map((x, i) => i).filter((i) => Math.abs(ys[i] - target) <= 1e-7 * Math.max(1, Math.abs(target)));
    const out = [];
    for (const i of at) {
      const last = out[out.length - 1];
      if (last && last.end === i - 1) last.end = i;
      else out.push({ start: i, end: i });
    }
    return out.map(({ start, end }) => [xs[start], end === xs.length - 1 && flatAbove ? Infinity : xs[end]]);
  };
  const flat = Math.abs(slope) <= EPS;
  const maxProfitRange = unlimitedProfit ? [] : rangeOf(maxProfit, flat);
  const maxLossRange = unlimitedLoss ? [] : rangeOf(maxLoss, flat);
  // Zeros: every strike where the payoff is exactly 0 (both ends of a stretch flat on 0 count), a crossing
  // inside each straight piece, and one above the last strike when the line still slopes towards 0.
  const breakevens = [];
  const push = (x) => { if (x > 0 && !breakevens.some((b) => Math.abs(b - x) < 1e-6 * Math.max(1, x))) breakevens.push(x); };
  const zeroTol = (i) => EPS * Math.max(1, Math.abs(ys[i]), xs[i]);
  for (let i = 1; i < xs.length; i++) if (Math.abs(ys[i]) <= zeroTol(i)) push(xs[i]);
  for (let i = 0; i < xs.length - 1; i++) {
    const [x0, x1, y0, y1] = [xs[i], xs[i + 1], ys[i], ys[i + 1]];
    if (Math.abs(y0) > zeroTol(i) && Math.abs(y1) > zeroTol(i + 1) && y0 * y1 < 0) push(x0 + (x1 - x0) * (-y0 / (y1 - y0)));
  }
  const xl = xs[xs.length - 1], yl = ys[ys.length - 1];
  if (Math.abs(slope) > EPS && Math.abs(yl) > zeroTol(xs.length - 1) && yl * slope < 0) push(xl - yl / slope);
  breakevens.sort((a, b) => a - b);
  return { maxProfit, maxLoss, unlimitedProfit, unlimitedLoss, breakevens, maxProfitAt, maxLossAt, maxProfitRange, maxLossRange };
}

// P(S_T < x) for a driftless lognormal around the forward F.
export function probBelow(x, F, T, sigma) {
  if (x <= 0) return 0;
  if (!(T > 0) || !(sigma > 0)) return x > F ? 1 : 0;
  const sd = sigma * Math.sqrt(T);
  return normCdf((Math.log(x / F) + 0.5 * sd * sd) / sd);
}

// Market-implied chance that the position makes money at expiry (0..1).
export function chanceOfProfit(legs, F, T, sigma) {
  if (!legs.length) return null;
  const { breakevens } = payoffStats(legs);
  const edges = [0, ...breakevens, Infinity];
  let p = 0;
  for (let i = 0; i < edges.length - 1; i++) {
    const a = edges[i], b = edges[i + 1];
    const mid = b === Infinity ? Math.max(a * 1.5, a + 1) : (a + b) / 2;
    if (pnl(legs, mid, 0) > EPS) p += (b === Infinity ? 1 : probBelow(b, F, T, sigma)) - probBelow(a, F, T, sigma);
  }
  return Math.min(1, Math.max(0, p));
}

export function netGreeks(legs, S, T) {
  const g = { delta: 0, gamma: 0, theta: 0, vega: 0 };
  for (const leg of legs) {
    const k = leg.side * leg.qty;
    if (leg.kind === "U") { g.delta += k; continue; }
    const one = optionGreeks(leg.kind, S, leg.strike, T, leg.iv / 100);
    g.delta += k * one.delta; g.gamma += k * one.gamma; g.theta += k * one.theta; g.vega += k * one.vega;
  }
  return g;
}

// Price stretches [from, to] where the trade makes money at expiry (to = Infinity: every higher price).
export function profitZones(legs, breakevens = payoffStats(legs).breakevens) {
  const edges = [0, ...breakevens, Infinity];
  const zones = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const a = edges[i], b = edges[i + 1];
    const mid = b === Infinity ? Math.max(a * 1.5, a + 1) : (a + b) / 2;
    if (pnl(legs, mid, 0) > EPS) {
      const last = zones[zones.length - 1];
      if (last && last[1] === a) last[1] = b;
      else zones.push([a, b]);
    }
  }
  return zones;
}

// ---------- the 4 basic positions: every trade is built from them ----------

// Long = you pay the premium and get a right; short = you collect the premium and take on an obligation
// (and the exchange wants collateral for it). Thai names as used on TFEX.
export const BASICS = {
  "long-call": { name: "Long call", th: "ซื้อสิทธิซื้อ", long: true, role: "Right to buy", view: "up" },
  "short-call": { name: "Short call", th: "ขายสิทธิซื้อ", long: false, role: "Obligation to sell", view: "not-up" },
  "long-put": { name: "Long put", th: "ซื้อสิทธิขาย", long: true, role: "Right to sell", view: "down" },
  "short-put": { name: "Short put", th: "ขายสิทธิขาย", long: false, role: "Obligation to buy", view: "not-down" },
  "long-asset": { name: "Hold", th: "ถือสินทรัพย์", long: true, role: "Own it", view: "up" },
  "short-asset": { name: "Short", th: "ชอร์ตสินทรัพย์", long: false, role: "Owe it", view: "down" },
};

export const basicOf = (leg) => leg.kind === "U" ? (leg.side > 0 ? "long-asset" : "short-asset") : `${leg.side > 0 ? "long" : "short"}-${leg.kind === "C" ? "call" : "put"}`;

// What the price has to do for the trade to win at expiry, in the words of the 4 basics: up, not up,
// down, not down, plus the shapes only combinations make (a range, a target, a big move, avoiding a band).
// ref = the price now (the index, so "needs a rise of x%" is the move the index must make by expiry).
// A breakeven within 0.5% of ref counts as "needs a move".
export function tradeView(legs, ref, stats = payoffStats(legs)) {
  if (!legs.length) return { id: "empty" };
  const zones = profitZones(legs, stats.breakevens);
  const tol = 0.005 * ref;
  const near = (x) => Math.abs(x - ref) <= tol;
  // No price makes money: either it loses everywhere, or the best it can do is $0.
  if (!zones.length) return { id: stats.maxProfit >= -1e-9 ? "zero" : "none" };
  if (zones.length === 1) {
    const [a, b] = zones[0];
    if (a === 0 && b === Infinity) return { id: "any" };
    if (b === Infinity) return a > ref || near(a) ? { id: "up", at: a } : { id: "not-down", at: a };
    if (a === 0) return b < ref || near(b) ? { id: "down", at: b } : { id: "not-up", at: b };
    return a <= ref && ref <= b ? { id: "range", from: a, to: b } : { id: "target", from: a, to: b };
  }
  if (zones.length === 2 && zones[0][0] === 0 && zones[1][1] === Infinity) {
    const from = zones[0][1], to = zones[1][0];
    // A big move only when today's price sits in the losing band between the two winning stretches;
    // otherwise it already wins and only has to stay out of that band.
    return ref >= from - tol && ref <= to + tol ? { id: "move", from, to } : { id: "avoid", from, to };
  }
  return { id: "mixed" };
}

// The frame of a trade: its view, what each leg is, money paid for rights and collected for obligations,
// and where the risk sits. Everything the page says about a trade's shape comes from here.
export function frameTrade(legs, ref) {
  const stats = payoffStats(legs);
  const parts = legs.map((leg) => ({ leg, basic: basicOf(leg) }));
  let paid = 0, collected = 0, rightsQty = 0, obligationsQty = 0;
  for (const { leg } of parts) {
    if (leg.kind === "U") continue;
    if (leg.side > 0) { paid += leg.qty * leg.premium; rightsQty += leg.qty; } else { collected += leg.qty * leg.premium; obligationsQty += leg.qty; }
  }
  const rights = parts.filter((p) => p.leg.kind !== "U" && p.leg.side > 0).length;
  const obligations = parts.filter((p) => p.leg.kind !== "U" && p.leg.side < 0).length;
  const shortAsset = parts.some((p) => p.basic === "short-asset");
  // Above the top strike only calls and the asset move the payoff: net short calls = the sold calls are bare.
  const callSlope = legs.reduce((t, l) => t + (l.kind === "C" ? l.side * l.qty : 0), 0);
  let risk;
  if (!legs.length) risk = { id: "none" };
  else if (stats.unlimitedLoss) risk = { id: "unlimited", by: callSlope < -1e-9 ? "short-call" : "short-asset" };
  else if (stats.maxLoss >= -1e-9) risk = { id: "no-loss" };
  // "crash": the loss keeps growing all the way down to a price of 0 (nothing below it caps it).
  else if (stats.maxLossRange.length && stats.maxLossRange[0][0] === 0 && stats.maxLossRange[0][1] === 0) risk = { id: "crash", loss: -stats.maxLoss };
  else if (obligations) risk = { id: "covered", loss: -stats.maxLoss };
  else risk = { id: "capped", loss: -stats.maxLoss };
  return {
    view: tradeView(legs, ref, stats),
    parts,
    paid, collected, rights, obligations, rightsQty, obligationsQty,
    collateral: obligations > 0 || shortAsset,
    risk,
    stats,
  };
}

// ---------- exchange instrument names ----------

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

// Deribit "BTC-26DEC26-62000-C" or Bybit "XAUT-11DEC26-3800-P-USDT" -> { coin, code, expiry (ms, 08:00 UTC),
// strike, kind }. null when it isn't an option.
export function parseInstrument(name) {
  const m = /^([A-Z]+)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])(?:-USDT|-USDC)?$/.exec(String(name));
  if (!m || !(m[3] in MONTHS)) return null;
  const expiry = Date.UTC(2000 + Number(m[4]), MONTHS[m[3]], Number(m[2]), 8, 0, 0);
  return { coin: m[1], code: `${m[2]}${m[3]}${m[4]}`, expiry, strike: Number(m[5].replace("d", ".")), kind: m[6] };
}

// ---------- presets ----------

// Each preset places its legs from the forward F and the expected move em = F * atmIv * sqrt(T).
// Offsets are in expected moves; pick() snaps them to real strikes of the expiry.
// `basic` = one of the 4 basic positions, also shown under "The 4 basics".
export const PRESETS = [
  { id: "long-call", view: "up", basic: "long-call", name: "Long call", risk: "limited", line: "Buy the right to buy. Profit if the price goes up; you can lose only what you pay.",
    legs: [{ kind: "C", side: 1, at: 0 }] },
  { id: "bull-call-spread", view: "up", name: "Bull call spread", risk: "limited", line: "Cheaper bet on a rise, profit capped at the upper strike.",
    legs: [{ kind: "C", side: 1, at: 0 }, { kind: "C", side: -1, at: 0.5 }] },
  { id: "bull-put-spread", view: "up", name: "Bull put spread", risk: "limited", line: "Get paid now; keep it if the price stays above the sold strike.",
    legs: [{ kind: "P", side: -1, at: -0.15 }, { kind: "P", side: 1, at: -0.65 }] },
  { id: "short-put", view: "up", basic: "short-put", name: "Short put", risk: "large", line: "Sell the right to sell. Get paid now; keep it if the price doesn't fall below the strike, or buy at the strike if it does.",
    legs: [{ kind: "P", side: -1, at: -0.4 }] },

  { id: "long-put", view: "down", basic: "long-put", name: "Long put", risk: "limited", line: "Buy the right to sell. Profit if the price falls, or insure what you hold; you can lose only what you pay.",
    legs: [{ kind: "P", side: 1, at: 0 }] },
  { id: "short-call", view: "down", basic: "short-call", name: "Short call", risk: "unlimited", line: "Sell the right to buy. Get paid now; keep it if the price doesn't rise above the strike. Loss is open if it shoots up.",
    legs: [{ kind: "C", side: -1, at: 0.4 }] },
  { id: "bear-put-spread", view: "down", name: "Bear put spread", risk: "limited", line: "Cheaper bet on a fall, profit capped at the lower strike.",
    legs: [{ kind: "P", side: 1, at: 0 }, { kind: "P", side: -1, at: -0.5 }] },
  { id: "bear-call-spread", view: "down", name: "Bear call spread", risk: "limited", line: "Get paid now; keep it if the price stays below the sold strike.",
    legs: [{ kind: "C", side: -1, at: 0.15 }, { kind: "C", side: 1, at: 0.65 }] },

  { id: "iron-condor", view: "flat", name: "Iron condor", risk: "limited", line: "Get paid if the price stays inside a range. Loss is capped.",
    legs: [{ kind: "P", side: 1, at: -1 }, { kind: "P", side: -1, at: -0.5 }, { kind: "C", side: -1, at: 0.5 }, { kind: "C", side: 1, at: 1 }] },
  { id: "butterfly", view: "flat", name: "Call butterfly", risk: "limited", line: "Cheap bet that the price ends near the middle strike.",
    symmetric: true, legs: [{ kind: "C", side: 1, at: -0.5 }, { kind: "C", side: -1, at: 0, qty: 2 }, { kind: "C", side: 1, at: 0.5 }] },
  { id: "short-strangle", view: "flat", name: "Sell a strangle", risk: "unlimited", line: "Get paid if the price stays between two strikes. Loss is open.",
    legs: [{ kind: "P", side: -1, at: -0.6 }, { kind: "C", side: -1, at: 0.6 }] },
  { id: "short-straddle", view: "flat", name: "Sell a straddle", risk: "unlimited", line: "Most income if the price ends right here. Loss is open.",
    legs: [{ kind: "P", side: -1, at: 0 }, { kind: "C", side: -1, at: 0 }] },

  { id: "long-straddle", view: "move", name: "Buy a straddle", risk: "limited", line: "Profit from a big move either way. Costs the most.",
    legs: [{ kind: "C", side: 1, at: 0 }, { kind: "P", side: 1, at: 0 }] },
  { id: "long-strangle", view: "move", name: "Buy a strangle", risk: "limited", line: "Cheaper bet on a big move either way; needs a bigger move.",
    legs: [{ kind: "P", side: 1, at: -0.5 }, { kind: "C", side: 1, at: 0.5 }] },

  { id: "covered-call", view: "hold", name: "Covered call", risk: "large", line: "Hold it and sell a call: earn income, give up the top.",
    legs: [{ kind: "U", side: 1 }, { kind: "C", side: -1, at: 0.6 }] },
  { id: "protective-put", view: "hold", name: "Protective put", risk: "limited", line: "Hold it and buy a put: insurance against a crash.",
    legs: [{ kind: "U", side: 1 }, { kind: "P", side: 1, at: -0.6 }] },
  { id: "collar", view: "hold", name: "Collar", risk: "limited", line: "Hold it; the sold call pays for the crash insurance.",
    legs: [{ kind: "U", side: 1 }, { kind: "P", side: 1, at: -0.6 }, { kind: "C", side: -1, at: 0.6 }] },
];

// "basics" lists the 4 basic positions in the order long call, short call, long put, short put.
export const BASIC_ORDER = ["long-call", "short-call", "long-put", "short-put"];
export const VIEWS = [
  { id: "basics", label: "The 4 basics" },
  { id: "up", label: "Going up" },
  { id: "down", label: "Going down" },
  { id: "flat", label: "Staying flat" },
  { id: "move", label: "Big move" },
  { id: "hold", label: "I already hold it" },
];

export function presetsFor(view) {
  if (view === "basics") return BASIC_ORDER.map((b) => PRESETS.find((p) => p.basic === b));
  return PRESETS.filter((p) => p.view === view);
}

// Snap target prices to the strikes of one expiry, keeping the preset's order and never reusing a strike
// between legs that the preset put at different offsets. null when the expiry has too few strikes for that.
export function placeStrikes(offsets, F, em, strikes) {
  const ks = [...strikes].sort((a, b) => a - b);
  if (!ks.length) return null;
  const nearest = (x) => ks.reduce((best, k, i) => (Math.abs(k - x) < Math.abs(ks[best] - x) ? i : best), 0);
  const distinct = [...new Set(offsets)].sort((a, b) => a - b);
  const idx = new Map();
  // Offset 0 = the strike nearest the forward. Offsets above 0 go on strikes above it (or above the
  // forward when there is no 0 leg), offsets below 0 below it, each one step further out than the last.
  const zero = distinct.includes(0) ? nearest(F) : null;
  if (zero !== null) idx.set(0, zero);
  const firstAbove = ks.findIndex((k) => k > F);
  let floor = zero !== null ? zero + 1 : firstAbove === -1 ? ks.length - 1 : firstAbove;
  for (const off of distinct.filter((o) => o > 0)) {
    const i = Math.min(ks.length - 1, Math.max(nearest(F + off * em), floor));
    idx.set(off, i);
    floor = i + 1;
  }
  let lastBelow = -1;
  ks.forEach((k, i) => { if (k < F) lastBelow = i; });
  let ceil = zero !== null ? zero - 1 : Math.max(0, lastBelow);
  for (const off of distinct.filter((o) => o < 0).reverse()) {
    const i = Math.max(0, Math.min(nearest(F + off * em), ceil));
    idx.set(off, i);
    ceil = i - 1;
  }
  // At the edge of a short chain two offsets can be squeezed onto one strike: then there's no honest answer.
  const used = distinct.map((off) => idx.get(off));
  if (new Set(used).size !== used.length || used.some((i, n) => n > 0 && i <= used[n - 1])) return null;
  return offsets.map((off) => ks[idx.get(off)]);
}

// Move a trade's strikes onto another expiry's list. Each distinct wanted strike goes to a listed one, as near
// as it can while keeping their order and keeping them apart, so a spread stays a spread and two legs never
// fall onto one strike (least total distance, by dynamic programming). Strikes that are listed stay put.
// With fewer listed strikes than wanted ones, each goes to its nearest and some share one (shared: true).
// -> { at: Map(wanted -> listed), shared }
export function snapStrikes(wanted, strikes) {
  const t = [...new Set(wanted)].sort((a, b) => a - b);
  const s = [...strikes].sort((a, b) => a - b);
  const at = new Map();
  if (!s.length || !t.length) return { at, shared: false };
  const listed = new Set(s);
  if (t.every((x) => listed.has(x))) {
    for (const x of t) at.set(x, x);
    return { at, shared: false };
  }
  if (t.length > s.length) {
    for (const x of t) at.set(x, s.reduce((b, k) => (Math.abs(k - x) < Math.abs(b - x) ? k : b), s[0]));
    return { at, shared: true };
  }
  const m = t.length, n = s.length;
  // cost[i][j]: least total distance with t[0..i] placed and t[i] on s[j]; from[i][j]: where t[i-1] went.
  const cost = [s.map((k) => Math.abs(k - t[0]))];
  const from = [s.map(() => -1)];
  for (let i = 1; i < m; i++) {
    const row = Array(n).fill(Infinity);
    const back = Array(n).fill(-1);
    let best = Infinity, bestJ = -1;
    for (let j = 1; j < n; j++) {
      if (cost[i - 1][j - 1] < best) { best = cost[i - 1][j - 1]; bestJ = j - 1; }
      if (best < Infinity) { row[j] = best + Math.abs(s[j] - t[i]); back[j] = bestJ; }
    }
    cost.push(row);
    from.push(back);
  }
  let j = cost[m - 1].reduce((b, c, k, arr) => (c < arr[b] ? k : b), 0);
  for (let i = m - 1; i >= 0; i--) {
    at.set(t[i], s[j]);
    j = from[i][j];
  }
  return { at, shared: false };
}

// For offsets -a, 0, +a (a butterfly): the middle on the strike nearest F and both wings the same distance
// from it, the listed width nearest a × em. null when no width is listed on both sides.
export function symmetricStrikes(offsets, F, em, strikes) {
  const ks = [...strikes].sort((a, b) => a - b);
  if (!ks.length) return null;
  const mid = ks.reduce((b, k) => (Math.abs(k - F) < Math.abs(b - F) ? k : b), ks[0]);
  const a = Math.max(...offsets.map(Math.abs));
  const set = new Set(ks);
  const widths = ks.filter((k) => k > mid && set.has(2 * mid - k)).map((k) => k - mid);
  if (!a || !widths.length) return null;
  const w = widths.reduce((b, x) => (Math.abs(x - a * em) < Math.abs(b - a * em) ? x : b), widths[0]);
  return offsets.map((off) => (off === 0 ? mid : off < 0 ? mid - w : mid + w));
}

// Build a preset's legs. chain = { F, T, strikes: number[], quote(kind, strike) -> {premium, iv} | null,
// atmIv (%) }. Returns the legs, or null when the expiry has too few strikes for this preset.
export function buildPreset(preset, chain, qty = 1) {
  if (!chain.strikes.length) return null;
  const sigma = chain.atmIv / 100;
  const em = Math.max(chain.F * sigma * Math.sqrt(Math.max(chain.T, 1 / 365)), chain.F * 0.01);
  const optLegs = preset.legs.filter((l) => l.kind !== "U");
  const strikes = (preset.symmetric && symmetricStrikes(optLegs.map((l) => l.at), chain.F, em, chain.strikes))
    || placeStrikes(optLegs.map((l) => l.at), chain.F, em, chain.strikes);
  if (!strikes) return null;
  let j = 0;
  return preset.legs.map((l) => {
    const q = qty * (l.qty || 1);
    if (l.kind === "U") return { kind: "U", side: l.side, qty: q, entry: round2(chain.spot ?? chain.F) };
    const strike = strikes[j++];
    const quote = chain.quote(l.kind, strike, l.side) || { premium: optionPrice(l.kind, chain.F, strike, chain.T, sigma), iv: chain.atmIv };
    return { kind: l.kind, side: l.side, qty: q, strike, premium: round2(quote.premium), iv: round2(quote.iv) };
  });
}

export function round2(x) {
  return Math.round(x * 100) / 100;
}

// ---------- the Greeks calculator ----------

// Value and Greeks of one long option (Black-76, r = 0, on forward F; T in years, sigma a fraction), first and
// second order, in trader units: delta per $1 of F, gamma = change in delta per $1, theta and charm per calendar
// day (time passing), vega per 1 IV point, vanna = change in delta per 1 IV point, vomma = change in vega per
// 1 IV point. With no time or vol left: the value at expiry, delta 0 / ±1, the rest 0.
export function optionGreeksFull(kind, F, K, T, sigma) {
  const price = optionPrice(kind, F, K, T, sigma);
  if (!(T > 0) || !(sigma > 0) || !(F > 0) || !(K > 0)) {
    const itm = kind === "C" ? F > K : F < K;
    return { price, delta: itm ? (kind === "C" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0, vanna: 0, charm: 0, vomma: 0 };
  }
  const sqT = Math.sqrt(T);
  const sd = sigma * sqT;
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd;
  const d2 = d1 - sd;
  const pdf = normPdf(d1);
  const vega1 = F * pdf * sqT; // per 1.00 of vol
  return {
    price,
    delta: kind === "C" ? normCdf(d1) : normCdf(d1) - 1,
    gamma: pdf / (F * sd),
    theta: -(F * pdf * sigma) / (2 * sqT) / 365,
    vega: vega1 / 100,
    vanna: (-pdf * d2) / sigma / 100,
    charm: (pdf * d2) / (2 * T) / 365,
    vomma: (vega1 * d1 * d2) / sigma / 10000,
  };
}

export const GREEK_KEYS = ["delta", "gamma", "theta", "vega", "vanna", "charm", "vomma"];

// Every leg's IV moved by dIv points (never below 0.1 %). Coin legs have no IV.
export const shiftIv = (legs, dIv) => (dIv ? legs.map((l) => (l.kind === "U" ? l : { ...l, iv: Math.max(0.1, l.iv + dIv) })) : legs);

// The whole trade if the forward is at S, every IV moved by dIv points, T years left (T <= 0: at expiry):
// its P&L against the legs' prices (pnl) and its Greeks, each leg × side × qty. A coin leg is delta only
// (coinScale = coin price / forward, as in pnl).
export function tradeGreeks(legs, S, T, dIv = 0, coinScale = 1) {
  const ls = shiftIv(legs, dIv);
  const g = { pnl: pnl(ls, S, T, coinScale) };
  for (const k of GREEK_KEYS) g[k] = 0;
  for (const leg of ls) {
    const n = leg.side * leg.qty;
    if (leg.kind === "U") {
      g.delta += n * (T > 0 ? coinScale : 1);
      continue;
    }
    const x = optionGreeksFull(leg.kind, S, leg.strike, T, leg.iv / 100);
    for (const k of GREEK_KEYS) g[k] += n * x[k];
  }
  return g;
}

// What-if grid: P&L of the trade for each forward move (fractions, 0.05 = +5 %) × IV shift (points), `days`
// calendar days from now. at = { F, spot, T } today (T in years). Coin legs are valued at the coin price, which
// meets the forward at expiry (the same rule as the Builder's chart).
export function scenarioGrid(legs, at, moves, ivShifts, days = 0) {
  const Tn = Math.max(0, at.T - days / 365);
  const scale = at.T > 0 && at.F > 0 && at.spot > 0 ? 1 + (at.spot / at.F - 1) * Math.min(1, Tn / at.T) : 1;
  return {
    T: Tn,
    rows: moves.map((m) => {
      const S = at.F * (1 + m);
      return { move: m, S, cells: ivShifts.map((v) => pnl(shiftIv(legs, v), S, Tn, scale)) };
    }),
  };
}

// ---------- the live options chain ----------

// One expiry's chain: a row per strike, the call on the left and the put on the right, each side with its
// bid, mark, ask, IV, delta (Black-76 at that strike's own IV, on the expiry's forward) and open interest.
// exp = { F, strikes, rows: Map("C:95000" -> { name, bid, mark, ask, iv, oi }) }, T in years.
// near > 0 keeps that many strikes on each side of the forward (0: every strike).
// fwdAt = index of the first row at or above the forward (rows.length when the forward is above them all).
export function chainRows(exp, T, near = 0) {
  const all = exp.strikes;
  const first = all.findIndex((k) => k >= exp.F);
  const pivot = first === -1 ? all.length : first;
  const lo = near > 0 ? Math.max(0, pivot - near) : 0;
  const hi = near > 0 ? Math.min(all.length, pivot + near) : all.length;
  const side = (kind, k) => {
    const r = exp.rows.get(`${kind}:${k}`);
    if (!r) return null;
    const iv = r.iv > 0 ? r.iv : null;
    return {
      name: r.name, bid: r.bid ?? null, mark: r.mark ?? null, ask: r.ask ?? null, iv, oi: r.oi > 0 ? r.oi : 0,
      delta: iv ? optionGreeks(kind, exp.F, k, T, iv / 100).delta : null,
    };
  };
  const rows = all.slice(lo, hi).map((k) => ({ strike: k, call: side("C", k), put: side("P", k), callItm: k < exp.F, putItm: k > exp.F }));
  return { rows, fwdAt: pivot - lo, hidden: all.length - rows.length };
}

// A contract clicked in the chain joins the trade the way an order would: the same contract on the same side
// adds to that leg, on the other side it takes away (and a leg that reaches 0 goes); anything else is a new
// leg. New legs come back without an id, price or IV (the page fills those from the live quote).
// -> the new legs, or null when a new leg is needed but the trade already has maxLegs legs.
export function addChainLeg(legs, { kind, side, strike, qty }, maxLegs = 8) {
  const i = legs.findIndex((l) => l.kind === kind && l.strike === strike);
  if (i === -1) {
    if (legs.length >= maxLegs) return null;
    return [...legs, { kind, side, qty, strike, premium: 0, iv: 0, editedPremium: false, editedIv: false }];
  }
  const leg = legs[i];
  const net = Math.round((leg.side * leg.qty + side * qty) * 1000) / 1000;
  if (Math.abs(net) < 0.0005) return legs.filter((_, j) => j !== i);
  const newSide = net > 0 ? 1 : -1;
  const flipped = newSide !== leg.side;
  // A typed price belonged to the old side (the ask for a buy, the bid for a sell): drop it when the side flips.
  const next = { ...leg, side: newSide, qty: Math.min(100000, Math.abs(net)), ...(flipped ? { editedPremium: false, editedIv: false } : {}) };
  return legs.map((l, j) => (j === i ? next : l));
}

// A shape for a preset's small picture: its payoff on a made-up chain (F = 100, strikes 50..150 step 1,
// 60% vol, 30 days), as points from 60 to 140.
export function presetShape(preset, n = 40) {
  const strikes = Array.from({ length: 101 }, (_, i) => 50 + i);
  const chain = { F: 100, spot: 100, T: 30 / 365, atmIv: 60, strikes, quote: () => null };
  const legs = buildPreset(preset, chain);
  return Array.from({ length: n + 1 }, (_, i) => {
    const x = 60 + (80 * i) / n;
    return [x, pnl(legs, x, 0)];
  });
}

// Nice round steps for an axis: about `count` ticks between lo and hi.
export function niceTicks(lo, hi, count = 6) {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.round(v / step) * step || 0);
  return out;
}

// ---------- sharing a strategy in the link ----------

export function encodeState(state) {
  const json = JSON.stringify(state);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const num = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

// Read a shared strategy back, checking every field. Anything odd gives null.
export function decodeState(text) {
  try {
    if (typeof text !== "string" || text.length > 4000) return null;
    const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const s = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (!s || typeof s !== "object") return null;
    if (s.c !== "BTC" && s.c !== "ETH" && s.c !== "XAU") return null;
    if (typeof s.e !== "string" || !/^\d{1,2}[A-Z]{3}\d{2}$/.test(s.e)) return null;
    if (!Array.isArray(s.l) || s.l.length > 8) return null;
    const legs = [];
    for (const l of s.l) {
      if (!l || typeof l !== "object") return null;
      if (l.k !== "C" && l.k !== "P" && l.k !== "U") return null;
      if (l.s !== 1 && l.s !== -1) return null;
      if (!num(l.q, 0.001, 100000)) return null;
      if (l.k === "U") {
        if (!num(l.en, 0, 1e9)) return null;
        legs.push({ k: "U", s: l.s, q: l.q, en: l.en, m: l.m === 1 ? 1 : 0 });
      } else {
        if (!num(l.x, 0.001, 1e9) || !num(l.p, 0, 1e9) || !num(l.iv, 0, 1000)) return null;
        legs.push({ k: l.k, s: l.s, q: l.q, x: l.x, p: l.p, iv: l.iv, m: l.m === 1 ? 1 : 0, vm: l.vm === 1 ? 1 : 0 });
      }
    }
    return { c: s.c, e: s.e, l: legs, b: s.b === 1 ? 1 : 0 };
  } catch {
    return null;
  }
}
