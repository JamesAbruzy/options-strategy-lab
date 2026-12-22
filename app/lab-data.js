// History loader for the Strategy Lab: Deribit's public API only (no key, no account). Works in the browser and
// in Node 22+ (global fetch and WebSocket). A cache keeps what was loaded, so a reload only asks for the days
// since the last one. Deribit's REST answers carry CORS headers except get_tradingview_chart_data, so that one
// call goes over Deribit's public WebSocket API (same JSON-RPC method; WebSockets are not subject to CORS).
//
// Sources, per coin:
//   get_delivery_prices           the daily delivery price (08:00 UTC): the index price options settle at
//   get_volatility_index_data     DVOL, daily candles (value at 00:00 UTC = the open), from 2021-03-24
//   get_tradingview_chart_data    the perpetual's 2-hour candles (WebSocket): the 08:00 UTC price and each day's range.
//                                 Not the daily candles: those start at 00:00 UTC before 2022-06-01 and 08:00 after.
//   get_funding_rate_history      hourly funding of the perpetual (and the index each hour), 30 days per call
//   get_book_summary_by_instrument the perpetual now: open interest, funding, mark price
//
// Gold (XAU) has no Deribit market, so it comes from Bybit's public v5 API (CORS open, no key) and CBOE's GVZ:
//   /v5/market/index-price-kline   PAXGUSDT index, 2-hour candles: the 08:00 UTC price (S) — PAXG is a gold token
//                                   (one troy ounce each) that trades all week, like the XAUT Bybit options settle on
//   /v5/market/mark-price-kline    the PAXGUSDT perpetual's mark price (what Bybit liquidates on), 2-hour candles:
//                                   its 08:00 price and each day's range. Not the last-trade candles: the thin
//                                   perpetual wicks further than its mark.
//   /v5/market/funding/history     its funding settlements (every 8 h)
//   /v5/market/tickers             the perpetual now: open interest, funding, mark price
//   lab-gvz.json                   GVZ daily closes (gvz-build.mjs), the IV index used in place of DVOL
//   lab-paper.json                 the server's paper trade, hourly (not part of this repo)

import { DAY_MS, HOUR_MS, dateOf, t0800 } from "./lab-math.js";

export const API = "https://www.deribit.com/api/v2/public/";
export const WS_URL = "wss://www.deribit.com/ws/api/v2";
export const BYBIT_API = "https://api.bybit.com/v5/market/";
export const COINS = {
  BTC: { venue: "Deribit", index: "btc_usd", perp: "BTC-PERPETUAL", dvol: "BTC", ivIndex: "DVOL", first: "2021-03-24" },
  ETH: { venue: "Deribit", index: "eth_usd", perp: "ETH-PERPETUAL", dvol: "ETH", ivIndex: "DVOL", first: "2021-03-24" },
  XAU: { venue: "Bybit", symbol: "PAXGUSDT", ivIndex: "GVZ", first: "2022-03-15", unit: "oz" },
};
export const FIRST_DATE = "2021-03-24"; // first DVOL day
export const firstDate = (coin) => COINS[coin]?.first ?? FIRST_DATE;
export const GVZ_URL = "lab-gvz.json";
export const PAPER_URL = "lab-paper.json";
const GVZ_MAX_AGE_DAYS = 7;   // a gold day takes the last GVZ close before it, at most this many days old
export const CACHE_VERSION = 3;
const FRESH_MS = 6 * HOUR_MS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(fetchFn, method, params) {
  const url = API + method + "?" + new URLSearchParams(params).toString();
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchFn(url, { headers: { Accept: "application/json" } });
    } catch (e) {
      if (attempt < 2) { await sleep(800 * (attempt + 1)); continue; }
      throw new Error(`Deribit ${method}: network error (${e.message})`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`Deribit ${method}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`Deribit ${method}: ${j.error.message ?? "error"}`);
    await sleep(60); // stay far below the public rate limit
    return j.result;
  }
}

// One public JSON-RPC call over a short-lived WebSocket.
export function wsCall(method, params, { url = WS_URL, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket;
    if (!WS) { reject(new Error("WebSocket is not available here (Node 22+ needed)")); return; }
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch { /* closed */ } fn(v); };
    const ws = new WS(url);
    const timer = setTimeout(() => finish(reject, new Error(`Deribit ${method}: timed out`)), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: `public/${method}`, params }));
    ws.onmessage = (m) => {
      let j;
      try { j = JSON.parse(m.data); } catch { return; }
      if (j.id !== 1) return;
      if (j.error) finish(reject, new Error(`Deribit ${method}: ${j.error.message ?? "error"}`));
      else finish(resolve, j.result);
    };
    ws.onerror = () => finish(reject, new Error(`Deribit ${method}: connection failed`));
    ws.onclose = () => finish(reject, new Error(`Deribit ${method}: connection closed`));
  });
}

// date -> delivery price, back to `fromDate` (100 per call, newest first).
export async function fetchDelivery(fetchFn, coin, fromDate) {
  const out = new Map();
  for (let offset = 0; ; offset += 100) {
    const r = await call(fetchFn, "get_delivery_prices", { index_name: COINS[coin].index, offset, count: 100 });
    for (const row of r.data) if (row.date >= fromDate) out.set(row.date, row.delivery_price);
    if (!r.data.length || r.data.at(-1).date < fromDate || offset + 100 >= r.records_total) break;
  }
  return out;
}

// date -> DVOL open (value at 00:00 UTC), as a fraction.
export async function fetchDvol(fetchFn, coin, fromMs, toMs) {
  const out = new Map();
  let end = toMs;
  for (let i = 0; i < 50; i++) {
    const r = await call(fetchFn, "get_volatility_index_data", {
      currency: COINS[coin].dvol, start_timestamp: fromMs, end_timestamp: end, resolution: "1D",
    });
    for (const [ts, open] of r.data) out.set(dateOf(ts), open / 100);
    if (!r.continuation || r.continuation <= fromMs || r.continuation >= end) break;
    end = r.continuation;
  }
  return out;
}

// The 08:00 UTC day whose 24 h window [previous 08:00, this 08:00) holds a candle starting at ts.
export function candleDay(ts) {
  return dateOf((Math.floor((ts - 8 * HOUR_MS) / DAY_MS) + 1) * DAY_MS);
}

// date -> [perpetual price at that day's 08:00 (the open of the 08:00 candle) or null, high and low over the 24 h
// before it, number of 2-hour candles seen in that window]. Deribit returns at most 5001 candles per call, so
// the range goes in 400-day windows (4,800 candles).
export async function fetchPerpCandles(wsFn, coin, fromMs, toMs, onChunk) {
  const out = new Map();
  const span = 400 * DAY_MS;
  const total = Math.max(1, Math.ceil((toMs - fromMs) / span));
  let n = 0;
  const seen = new Set(); // windows share their end candle
  for (let a = fromMs; a < toMs; a += span) {
    const r = await wsFn("get_tradingview_chart_data", {
      instrument_name: COINS[coin].perp, start_timestamp: a, end_timestamp: Math.min(a + span, toMs), resolution: "120",
    });
    if (r.status !== "ok" && r.status !== "no_data") throw new Error(`Deribit chart data: ${r.status}`);
    (r.ticks ?? []).forEach((ts, i) => {
      if (seen.has(ts)) return;
      seen.add(ts);
      if (ts % DAY_MS === 8 * HOUR_MS) {
        const d = dateOf(ts);
        const cur = out.get(d) ?? [null, -Infinity, Infinity, 0];
        cur[0] = r.open[i];
        out.set(d, cur);
      }
      const w = candleDay(ts);
      const cur = out.get(w) ?? [null, -Infinity, Infinity, 0];
      cur[1] = Math.max(cur[1], r.high[i]);
      cur[2] = Math.min(cur[2], r.low[i]);
      cur[3] += 1;
      out.set(w, cur);
    });
    n++;
    if (onChunk) onChunk(n / total);
  }
  return out;
}

// The 08:00 UTC day whose 24 h window (previous 08:00, this 08:00] holds the hour ending at ts.
export function fundingDay(ts) {
  return dateOf(Math.ceil((ts - 8 * HOUR_MS) / DAY_MS) * DAY_MS);
}

// date -> [sum of hourly funding over the 24 h ending at that day's 08:00, number of hours seen, index price at
// 08:00 (the hourly row stamped 08:00) or null]. Up to `concurrency` 30-day windows are fetched at once.
export async function fetchFunding(fetchFn, coin, fromMs, toMs, onChunk, concurrency = 4) {
  const out = new Map();
  const chunks = [];
  for (let a = fromMs; a < toMs; a += 30 * DAY_MS) chunks.push([a, Math.min(a + 30 * DAY_MS, toMs)]);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const [a, b] = chunks[next++];
      const rows = await call(fetchFn, "get_funding_rate_history", { instrument_name: COINS[coin].perp, start_timestamp: a, end_timestamp: b });
      // Deribit returns hours with start < timestamp <= end, so back-to-back windows see each hour once.
      for (const row of rows) {
        const key = fundingDay(row.timestamp);
        const cur = out.get(key) ?? [0, 0, null];
        cur[0] += Number(row.interest_1h) || 0;
        cur[1] += 1;
        if (row.timestamp % DAY_MS === 8 * HOUR_MS && row.index_price > 0) cur[2] = row.index_price;
        out.set(key, cur);
      }
      done++;
      if (onChunk) onChunk(done / chunks.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return out;
}

export async function fetchPerpNow(fetchFn, coin) {
  if (COINS[coin]?.venue === "Bybit") return fetchBybitPerpNow(fetchFn, coin);
  const [r] = await call(fetchFn, "get_book_summary_by_instrument", { instrument_name: COINS[coin].perp });
  return {
    openInterestUsd: r.open_interest, mark: r.mark_price, index: r.estimated_delivery_price,
    funding8h: r.funding_8h, currentFunding: r.current_funding, volumeUsd: r.volume_usd, at: r.creation_timestamp,
  };
}

// Join the parts into days (see lab-engine.js for the fields). A day needs the delivery price; IV, perpetual,
// funding and the 08:00 index are filled in when known. Funding counts only when at least `minFunding` rows of
// the 24 hours were seen (Deribit: 20 of 24 hourly rows; Bybit: all 3 of its 8-hour settlements).
export function buildDays(parts, { first = FIRST_DATE, minFunding = 20 } = {}) {
  const { delivery, dvol, candles, funding } = parts;
  const dates = [...delivery.keys()].filter((d) => d >= first).sort();
  const days = [];
  for (const date of dates) {
    const t = t0800(date);
    const c = candles?.get(date);
    const full = c && c[3] >= 10;
    const f = funding?.get(date);
    days.push({
      date, t, S: delivery.get(date), iv: dvol.get(date) ?? null,
      perp: c && c[0] > 0 ? c[0] : null, perpHi: full ? c[1] : null, perpLo: full ? c[2] : null,
      fund: f && f[1] >= minFunding ? f[0] : null,
      idx: f && f[2] > 0 ? f[2] : null,
    });
  }
  return days;
}

const toEntries = (m) => [...m.entries()];
const fromEntries = (a) => new Map(Array.isArray(a) ? a : []);

// Load a coin's history. cache = { get(key) -> object | null, set(key, object) } or null. withFunding adds the
// hourly funding (about 70 calls the first time, a few after). onProgress(fraction, text) reports the steps.
export async function loadHistory(coin, { fetchFn = globalThis.fetch?.bind(globalThis), wsFn = wsCall, gvzFn = null, cache = null, withFunding = false, onProgress = null, now = Date.now() } = {}) {
  if (!COINS[coin]) throw new Error(`Unknown coin ${coin}`);
  if (COINS[coin].venue === "Bybit") return loadBybitHistory(coin, { fetchFn, gvzFn, cache, withFunding, onProgress, now });
  const key = `strategy-lab-v${CACHE_VERSION}-${coin}`;
  // Drop older versions of this coin's cache (about 300 KB each), so they never fill the browser's storage.
  for (let v = 1; v < CACHE_VERSION; v++) { try { cache?.remove?.(`strategy-lab-v${v}-${coin}`); } catch { /* ignore */ } }
  let saved = null;
  try { saved = cache?.get(key) ?? null; } catch { saved = null; }
  const ok = saved && saved.v === CACHE_VERSION;
  const parts = {
    delivery: fromEntries(ok ? saved.delivery : null), dvol: fromEntries(ok ? saved.dvol : null),
    candles: fromEntries(ok ? saved.candles : null), funding: fromEntries(ok ? saved.funding : null),
  };
  const fundingTo = ok && saved.fundingTo ? saved.fundingTo : 0;
  const fresh = ok && now - saved.savedAt < FRESH_MS;
  const firstMs = t0800(FIRST_DATE) - DAY_MS;
  const lastOf = (m) => [...m.keys()].sort().at(-1);
  const since = (m) => { const l = lastOf(m); return l ? t0800(l) - 3 * DAY_MS : firstMs; };
  const say = (f, text) => onProgress && onProgress(f, text);
  let changed = false;

  if (!fresh || !parts.delivery.size) {
    say(0.05, "index prices");
    const from = parts.delivery.size ? dateOf(since(parts.delivery)) : FIRST_DATE;
    for (const [k, v] of await fetchDelivery(fetchFn, coin, from)) parts.delivery.set(k, v);
    say(0.2, "implied volatility (DVOL)");
    for (const [k, v] of await fetchDvol(fetchFn, coin, parts.dvol.size ? since(parts.dvol) : firstMs, now)) parts.dvol.set(k, v);
    say(0.25, "perpetual prices");
    const got = await fetchPerpCandles(wsFn, coin, parts.candles.size ? since(parts.candles) : firstMs, now, (f) => say(0.25 + 0.1 * f, "perpetual prices"));
    // A refetch window starts part way into a day: keep whichever copy of that day saw more candles.
    for (const [k, v] of got) {
      const old = parts.candles.get(k);
      if (!old || v[3] >= old[3]) parts.candles.set(k, old && v[0] == null ? [old[0], ...v.slice(1)] : v);
    }
    changed = true;
  }
  let newFundingTo = fundingTo;
  if (withFunding && (!fundingTo || now - fundingTo > FRESH_MS)) {
    const from = fundingTo ? fundingTo - 2 * DAY_MS : firstMs;
    say(0.35, "funding history");
    const got = await fetchFunding(fetchFn, coin, from, now, (f) => say(0.35 + 0.6 * f, "funding history"));
    // Days at the start of a refetch window are partly covered by the new rows: replace them only if the new
    // count is at least as complete.
    for (const [k, v] of got) {
      const old = parts.funding.get(k);
      if (!old || v[1] >= old[1]) parts.funding.set(k, v);
    }
    newFundingTo = now;
    changed = true;
  }
  if (changed && cache) {
    try {
      cache.set(key, {
        v: CACHE_VERSION, savedAt: fresh ? saved.savedAt : now, fundingTo: newFundingTo,
        delivery: toEntries(parts.delivery), dvol: toEntries(parts.dvol), candles: toEntries(parts.candles), funding: toEntries(parts.funding),
      });
    } catch { /* storage full or blocked: run without the cache */ }
  }
  say(1, "ready");
  const days = buildDays(parts);
  return { coin, days, hasFunding: parts.funding.size > 0, from: days[0]?.date ?? null, to: days.at(-1)?.date ?? null };
}

// ---------------------------------------------------------------------------------------------------------
// Gold (XAU): Bybit's PAXGUSDT index and perpetual, CBOE's GVZ for the IV.

async function bybitCall(fetchFn, path, params) {
  const url = BYBIT_API + path + "?" + new URLSearchParams(params).toString();
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchFn(url, { headers: { Accept: "application/json" } });
    } catch (e) {
      if (attempt < 2) { await sleep(800 * (attempt + 1)); continue; }
      throw new Error(`Bybit ${path}: network error (${e.message})`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`Bybit ${path}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.retCode === 10006 && attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }  // rate limit
    if (j.retCode !== 0) throw new Error(`Bybit ${path}: ${j.retMsg || "error"}`);
    await sleep(60);
    return j.result ?? {};
  }
}

// date -> [open of that day's 08:00 candle or null, high and low over the 24 h before it, candles seen], from
// Bybit 2-hour candles (`path` = "mark-price-kline" for the perpetual, "index-price-kline" for the index), 1000
// per call.
export async function fetchBybitCandles(fetchFn, path, symbol, fromMs, toMs, onChunk) {
  const out = new Map();
  const span = 1000 * 2 * HOUR_MS;
  const total = Math.max(1, Math.ceil((toMs - fromMs) / span));
  const seen = new Set();
  let n = 0;
  for (let a = fromMs; a < toMs; a += span) {
    const r = await bybitCall(fetchFn, path, { category: "linear", symbol, interval: "120", start: a, end: Math.min(a + span - 1, toMs), limit: 1000 });
    for (const row of r.list ?? []) {
      const ts = Number(row[0]);
      const [o, h, l] = [Number(row[1]), Number(row[2]), Number(row[3])];
      if (!Number.isFinite(ts) || seen.has(ts) || !(o > 0 && h > 0 && l > 0)) continue;
      seen.add(ts);
      if (ts % DAY_MS === 8 * HOUR_MS) {
        const d = dateOf(ts);
        const cur = out.get(d) ?? [null, -Infinity, Infinity, 0];
        cur[0] = o;
        out.set(d, cur);
      }
      const w = candleDay(ts);
      const cur = out.get(w) ?? [null, -Infinity, Infinity, 0];
      cur[1] = Math.max(cur[1], h);
      cur[2] = Math.min(cur[2], l);
      cur[3] += 1;
      out.set(w, cur);
    }
    n++;
    if (onChunk) onChunk(n / total);
  }
  return out;
}

// date -> [sum of the funding settlements in (D-1 08:00, D 08:00], settlements seen, null], back to fromMs.
// Bybit answers 200 rows per call, newest first, so the calls page back by endTime.
export async function fetchBybitFunding(fetchFn, symbol, fromMs, toMs, onChunk) {
  const rows = new Map();
  const expected = Math.max(1, Math.ceil((toMs - fromMs) / (200 * 8 * HOUR_MS)));
  let end = toMs;
  for (let i = 0; i < 1000; i++) {
    const r = await bybitCall(fetchFn, "funding/history", { category: "linear", symbol, endTime: end, limit: 200 });
    const list = r.list ?? [];
    if (!list.length) break;
    let oldest = Infinity;
    for (const row of list) {
      const ts = Number(row.fundingRateTimestamp);
      const rate = Number(row.fundingRate);
      if (!Number.isFinite(ts)) continue;
      oldest = Math.min(oldest, ts);
      if (ts > fromMs && ts <= toMs && Number.isFinite(rate)) rows.set(ts, rate);
    }
    if (onChunk) onChunk(Math.min(1, (i + 1) / expected));
    if (!(oldest > fromMs) || oldest >= end) break;
    end = oldest - 1;
  }
  const out = new Map();
  for (const [ts, rate] of rows) {
    const k = fundingDay(ts);
    const cur = out.get(k) ?? [0, 0, null];
    cur[0] += rate;
    cur[1] += 1;
    out.set(k, cur);
  }
  return out;
}

async function fetchBybitPerpNow(fetchFn, coin) {
  const r = await bybitCall(fetchFn, "tickers", { category: "linear", symbol: COINS[coin].symbol });
  const t = r.list?.[0];
  if (!t) throw new Error("Bybit tickers: no data");
  const hours = Number(t.fundingIntervalHour) || 8;
  const rate = Number(t.fundingRate);
  return {
    openInterestUsd: Number(t.openInterestValue), mark: Number(t.markPrice), index: Number(t.indexPrice),
    funding8h: rate * (8 / hours), currentFunding: rate, volumeUsd: Number(t.turnover24h), at: Date.now(),
  };
}

// GVZ rows [[date, fraction], ...] -> date -> the last close before that day, at most GVZ_MAX_AGE_DAYS old
// (GVZ closes in the US afternoon, so a day's 08:00 UTC open sees the close of the trading day before).
export function gvzForDays(rows, dates) {
  const g = (Array.isArray(rows) ? rows : [])
    .filter((r) => Array.isArray(r) && /^\d{4}-\d{2}-\d{2}$/.test(r[0]) && Number(r[1]) > 0)
    .map((r) => [r[0], Number(r[1])])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out = new Map();
  let j = -1;
  for (const date of [...dates].sort()) {
    while (j + 1 < g.length && g[j + 1][0] < date) j++;
    if (j >= 0 && (t0800(date) - t0800(g[j][0])) / DAY_MS <= GVZ_MAX_AGE_DAYS) out.set(date, g[j][1]);
  }
  return out;
}

// lab-gvz.json is a static copy, so it ages. A warning (or null) when its last close is more than
// GVZ_WARN_DAYS before `lastDate` (the last price day): gold days more than GVZ_MAX_AGE_DAYS past that close get
// no IV, and option runs leave them out.
const GVZ_WARN_DAYS = 4;
export function gvzWarning(gvzRows, lastDate) {
  const rows = Array.isArray(gvzRows) ? gvzRows.filter((r) => Array.isArray(r) && /^\d{4}-\d{2}-\d{2}$/.test(r[0])) : [];
  const gvzTo = rows.map((r) => r[0]).sort().at(-1);
  if (!gvzTo || !lastDate) return gvzTo ? null : "Gold's IV file (lab-gvz.json) has no data.";
  const age = Math.round((t0800(lastDate) - t0800(gvzTo)) / DAY_MS);
  if (age <= GVZ_WARN_DAYS) return null;
  return `Gold's IV file (lab-gvz.json, CBOE GVZ) ends ${gvzTo}, ${age} days before the last price day ${lastDate}. ` +
    (age > GVZ_MAX_AGE_DAYS ? `Option runs stop at the last day with an IV. ` : "") +
    "Refresh it with gvz-build.mjs and redeploy it.";
}

// The paper trade's view: four Derive carry books the server fills at real quotes every hour (paper only). The
// file sits next to the page, behind the same gate; the server checks and rebuilds it before it is served.
export async function loadPaper(fetchFn = globalThis.fetch?.bind(globalThis)) {
  const res = await fetchFn(PAPER_URL, { cache: "no-store" });
  if (res.status === 404) throw new Error("The paper trade has no data on this server yet (lab-paper.json is missing).");
  if (!res.ok) throw new Error(`Paper trade data: HTTP ${res.status}`);
  let j;
  try { j = await res.json(); } catch { throw new Error("The paper trade data could not be read (signed out of the site?). Reload the page and try again."); }
  if (!j || j.v !== 1 || !Number.isInteger(j.updated) || !Array.isArray(j.books) || !j.books.length
    || !j.series || typeof j.series !== "object" || !Array.isArray(j.events)) {
    throw new Error("The paper trade data is not in the shape this page knows.");
  }
  return j;
}

async function defaultGvz(fetchFn) {
  const res = await fetchFn(GVZ_URL, { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).data;
}

// Gold's history, same day shape as Deribit's: S = idx = the PAXGUSDT index at 08:00 UTC (the open of its 08:00
// 2-hour candle), iv = GVZ, perp/perpHi/perpLo from the perpetual's candles, fund = its settlements of the day.
async function loadBybitHistory(coin, { fetchFn, gvzFn, cache, withFunding, onProgress, now }) {
  const c = COINS[coin];
  const key = `strategy-lab-v${CACHE_VERSION}-${coin}`;
  let saved = null;
  try { saved = cache?.get(key) ?? null; } catch { saved = null; }
  const ok = saved && saved.v === CACHE_VERSION && saved.venue === "Bybit" && saved.perpSrc === "mark";
  const parts = { index: fromEntries(ok ? saved.index : null), candles: fromEntries(ok ? saved.candles : null), funding: fromEntries(ok ? saved.funding : null) };
  const fundingTo = ok && saved.fundingTo ? saved.fundingTo : 0;
  const fresh = ok && now - saved.savedAt < FRESH_MS;
  const firstMs = t0800(c.first) - DAY_MS;
  const lastOf = (m) => [...m.keys()].sort().at(-1);
  const since = (m) => { const l = lastOf(m); return l ? t0800(l) - 3 * DAY_MS : firstMs; };
  const say = (f, text) => onProgress && onProgress(f, text);
  let changed = false;

  if (!fresh || !parts.index.size) {
    say(0.05, "gold index prices");
    const ix = await fetchBybitCandles(fetchFn, "index-price-kline", c.symbol, parts.index.size ? since(parts.index) : firstMs, now, (f) => say(0.05 + 0.15 * f, "gold index prices"));
    for (const [k, v] of ix) if (v[0] > 0) parts.index.set(k, v[0]);
    say(0.2, "perpetual prices");
    const got = await fetchBybitCandles(fetchFn, "mark-price-kline", c.symbol, parts.candles.size ? since(parts.candles) : firstMs, now, (f) => say(0.2 + 0.15 * f, "perpetual prices"));
    for (const [k, v] of got) {
      const old = parts.candles.get(k);
      if (!old || v[3] >= old[3]) parts.candles.set(k, old && v[0] == null ? [old[0], ...v.slice(1)] : v);
    }
    changed = true;
  }
  let newFundingTo = fundingTo;
  if (withFunding && (!fundingTo || now - fundingTo > FRESH_MS)) {
    const from = fundingTo ? fundingTo - 2 * DAY_MS : firstMs;
    say(0.35, "funding history");
    const got = await fetchBybitFunding(fetchFn, c.symbol, from, now, (f) => say(0.35 + 0.5 * f, "funding history"));
    for (const [k, v] of got) {
      const old = parts.funding.get(k);
      if (!old || v[1] >= old[1]) parts.funding.set(k, v);
    }
    newFundingTo = now;
    changed = true;
  }
  if (changed && cache) {
    try {
      cache.set(key, {
        v: CACHE_VERSION, venue: "Bybit", perpSrc: "mark", savedAt: fresh ? saved.savedAt : now, fundingTo: newFundingTo,
        index: toEntries(parts.index), candles: toEntries(parts.candles), funding: toEntries(parts.funding),
      });
    } catch { /* storage full or blocked: run without the cache */ }
  }
  say(0.9, `gold implied volatility (${c.ivIndex})`);
  let gvz;
  try {
    gvz = await (gvzFn ? gvzFn() : defaultGvz(fetchFn));
  } catch (e) {
    throw new Error(`Gold IV (${c.ivIndex}): could not load ${GVZ_URL} (${e.message}). Run "npm run gold-data" once to download it.`);
  }
  say(1, "ready");
  const days = bybitCoinDays(coin, parts, gvz);
  const to = days.at(-1)?.date ?? null;
  return { coin, days, hasFunding: parts.funding.size > 0, from: days[0]?.date ?? null, to, warning: gvzWarning(gvz, to) };
}

// A Bybit coin's days from its parts (Maps, or the cache's entry arrays) and the GVZ rows. Used by the loader and,
// offline, by dashboard-build.mjs on the CLI cache.
export function bybitCoinDays(coin, parts, gvz) {
  const m = (x) => (x instanceof Map ? x : fromEntries(x));
  const index = m(parts.index);
  const days = buildDays({ delivery: index, dvol: gvzForDays(gvz, index.keys()), candles: m(parts.candles), funding: m(parts.funding) },
    { first: firstDate(coin), minFunding: 3 });
  for (const d of days) d.idx = d.S;
  return days;
}

// A cache in the browser's localStorage (each read and write may throw in a private window).
export const browserCache = {
  get(key) { try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : null; } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};
