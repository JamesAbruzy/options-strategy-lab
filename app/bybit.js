// Live gold option prices from Bybit's public API (no key, read only): the XAUT options. XAUT is a token
// backed by one troy ounce of gold, so its options track XAUUSD (spot gold), priced and settled in USDT
// (taken as USD here). One request gives every option's mark, bid, ask, mark IV and its expiry's
// underlying (forward) price. Bybit sends numbers as strings, "0" when there is no quote.
import { parseInstrument } from "./options.js";

const URL = "https://api.bybit.com/v5/market/tickers?category=option&baseCoin=XAUT";

const num = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : NaN;
};
const price = (v) => (num(v) > 0 ? num(v) : null);

function median(xs) {
  const s = xs.filter((x) => x > 0).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
}

// -> { coin: "XAU", spot, time, expiries: [{ code, expiry, F, strikes, rows: Map("C:3800" -> quote) }] }
// Prices are USD per ounce.
export async function loadGold(signal) {
  const res = await fetch(URL, { signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`Bybit answered ${res.status}`);
  const body = await res.json();
  if (!body || body.retCode !== 0 || !body.result || !Array.isArray(body.result.list)) throw new Error("Bybit sent an unexpected answer");
  const now = Date.now();
  const byCode = new Map();
  const index = [];
  for (const row of body.result.list) {
    const ins = parseInstrument(row && row.symbol);
    if (!ins || ins.coin !== "XAUT" || ins.expiry <= now) continue;
    const under = price(row.underlyingPrice);
    index.push(price(row.indexPrice));
    let exp = byCode.get(ins.code);
    if (!exp) byCode.set(ins.code, (exp = { code: ins.code, expiry: ins.expiry, unders: [], rows: new Map() }));
    if (under) exp.unders.push(under);
    const iv = num(row.markIv);
    exp.rows.set(`${ins.kind}:${ins.strike}`, {
      name: row.symbol,
      kind: ins.kind,
      strike: ins.strike,
      mark: price(row.markPrice) ?? 0,
      bid: price(row.bid1Price),
      ask: price(row.ask1Price),
      iv: iv > 0 ? iv * 100 : null,
      oi: num(row.openInterest) > 0 ? num(row.openInterest) : 0,
    });
  }
  const spot = median(index);
  if (!(spot > 0)) throw new Error("no gold price");
  const expiries = [...byCode.values()]
    .map((e) => {
      const strikes = [...new Set([...e.rows.values()].map((r) => r.strike))].sort((a, b) => a - b);
      const F = median(e.unders);
      // defaultIv: used only if no strike of the expiry has an IV (gold trades far below the coins' vol).
      return { code: e.code, expiry: e.expiry, F: F > 0 ? F : spot, strikes, rows: e.rows, defaultIv: 20 };
    })
    .filter((e) => e.strikes.length > 0)
    .sort((a, b) => a.expiry - b.expiry);
  if (!expiries.length) throw new Error("no open gold options");
  return { coin: "XAU", spot, time: now, expiries };
}
