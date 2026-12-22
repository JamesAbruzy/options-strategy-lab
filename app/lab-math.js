// Math for the Strategy Lab: the normal CDF and its inverse, Black-76 with r = 0, the IV model (DVOL plus a
// simple skew), picking a strike by delta, snapping it to a Deribit-like strike grid, a seeded random number
// generator and small statistics. Pure: no DOM, no network, so `node --test` and the CLI can load it.

export const DAY_MS = 86400000;
export const HOUR_MS = 3600000;
export const YEAR_MS = 365 * DAY_MS;

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, |error| < 1.5e-7), as in the Options Builder.
export function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

// Inverse normal CDF (Acklam's rational approximation, relative error < 1.2e-9).
export function normInv(p) {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export function intrinsic(kind, S, K) {
  return kind === "C" ? Math.max(S - K, 0) : Math.max(K - S, 0);
}

// Black-76 price of one option (USD per 1 coin) on forward F. T in years, sigma as a fraction (0.55 = 55 %).
export function black76(kind, F, K, T, sigma) {
  if (!(F > 0) || !(K > 0) || !(T > 0) || !(sigma > 0)) return intrinsic(kind, F, K);
  const sd = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd;
  const d2 = d1 - sd;
  return kind === "C" ? F * normCdf(d1) - K * normCdf(d2) : K * normCdf(-d2) - F * normCdf(-d1);
}

// Delta of one long option (call 0..1, put -1..0).
export function black76Delta(kind, F, K, T, sigma) {
  if (!(F > 0) || !(K > 0) || !(T > 0) || !(sigma > 0)) {
    const itm = kind === "C" ? F > K : F < K;
    return itm ? (kind === "C" ? 1 : -1) : 0;
  }
  const sd = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd;
  return kind === "C" ? normCdf(d1) : normCdf(d1) - 1;
}

// The IV used for strike K. The at-the-money level is DVOL × ivScale; strikes away from the forward get more:
// z = ln(K / F) / (ATM IV × √T) is the strike's distance in standard deviations, and the IV rises by skewPut
// (below the forward) or skewCall (above it) times |z|, with |z| capped at 3.
export function ivFor(model, atm, F, K, T) {
  const base = atm * model.ivScale;
  if (!(T > 0) || !(base > 0) || !(K > 0) || !(F > 0)) return base;
  const z = Math.log(K / F) / (base * Math.sqrt(T));
  const tilt = z < 0 ? model.skewPut * Math.min(-z, 3) : model.skewCall * Math.min(z, 3);
  return base * (1 + tilt);
}

// Weekend factor for short-dated options: Deribit trades show 1-day options opened on Saturday at about 0.56 of
// a weekday open's IV and on Sunday at about 0.80 (2023-2026, own calibration). The life
// [from, to) is cut into the 24 h windows that start at 08:00 UTC; a window opened on Saturday counts with
// variance weight (wkdScale × satScale)², one opened on Sunday with (wkdScale × sunScale)², any other with
// wkdScale² (wkdScale = 1 for BTC and ETH; gold's GVZ is a calendar-day index, so its weekdays get their own
// scale). Returns the factor on the ATM IV: √(weighted variance ÷ life). The engine applies it only to options
// with a life under 7 days: a weekly option always spans one weekend, and the 7-day calibration (ivScale)
// already holds it.
export function weekendFactor(model, from, to) {
  const wkd = model.wkdScale ?? 1;
  const sat = (model.satScale ?? 1) * wkd;
  const sun = (model.sunScale ?? 1) * wkd;
  if (!(to > from) || (sat === 1 && sun === 1 && wkd === 1)) return 1;
  let a = from;
  let w = 0;
  while (a < to) {
    const open = a - 8 * HOUR_MS;                         // the window's 08:00 day, shifted to start at 00:00
    const b = Math.min(Math.floor(open / DAY_MS) * DAY_MS + DAY_MS + 8 * HOUR_MS, to);
    const dow = new Date(open).getUTCDay();
    w += (b - a) * (dow === 6 ? sat * sat : dow === 0 ? sun * sun : wkd * wkd);
    a = b;
  }
  return Math.sqrt(w / (to - from));
}

// The strike whose delta is `absDelta` (0.2 = a 20-delta call or a -20-delta put), with the skewed IV.
// Solved by fixed-point iteration: K from the delta at the current IV, then the IV at that K, a few times.
export function strikeForDelta(kind, absDelta, F, T, atm, model) {
  const dl = Math.min(Math.max(absDelta, 0.001), 0.999);
  const d1 = kind === "C" ? normInv(dl) : normInv(1 - dl);
  let sigma = atm * model.ivScale;
  let K = F;
  for (let i = 0; i < 8; i++) {
    const sd = sigma * Math.sqrt(T);
    K = F * Math.exp(-d1 * sd + 0.5 * sd * sd);
    sigma = ivFor(model, atm, F, K, T);
  }
  return K;
}

// Strike spacing like Deribit's listed strikes: about 1.25 % of the price, rounded down to 1, 2, 2.5 or 5 × 10^n
// (BTC at $60,000 → $500 steps, ETH at $3,000 → $25 steps).
export function strikeStep(S) {
  const target = S * 0.0125;
  const p = 10 ** Math.floor(Math.log10(target));
  for (const m of [5, 2.5, 2, 1]) if (m * p <= target) return m * p;
  return p;
}

// Snap a strike onto the grid away from the price, so an out-of-the-money leg stays out of the money:
// calls round up, puts round down.
export function snapStrike(kind, K, S) {
  const st = strikeStep(S);
  const k = kind === "C" ? Math.ceil(K / st - 1e-9) * st : Math.floor(K / st + 1e-9) * st;
  return Math.max(st, round8(k));
}

export function round8(x) {
  return Math.round(x * 1e8) / 1e8;
}

// mulberry32: small, fast, seeded. Returns a function giving floats in [0, 1).
export function rng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(xs) {
  if (!xs.length) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function std(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
}

// Quantile of an already sorted array (linear between neighbours), q in [0, 1].
export function quantileSorted(sorted, q) {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * Math.min(Math.max(q, 0), 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function quantiles(xs, qs) {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return qs.map((q) => quantileSorted(s, q));
}

// "YYYY-MM-DD" of a UTC timestamp.
export function dateOf(t) {
  return new Date(t).toISOString().slice(0, 10);
}

// Timestamp of 08:00 UTC on a "YYYY-MM-DD" date: Deribit's daily expiry and delivery time.
export function t0800(date) {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d, 8);
}
