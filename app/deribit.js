// Live option prices from Deribit's public API (no key, read only). One request per coin gives every
// option's mark, bid, ask, mark IV and the underlying (forward) price of its expiry.
import { parseInstrument } from "./options.js";

const API = "https://www.deribit.com/api/v2/public";
const COINS = ["BTC", "ETH"];

async function getJson(url, signal) {
  const res = await fetch(url, { signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`Deribit answered ${res.status}`);
  const body = await res.json();
  if (!body || !("result" in body)) throw new Error("Deribit sent an unexpected answer");
  return body.result;
}

const finite = (v) => typeof v === "number" && Number.isFinite(v);

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
}

// -> { coin, spot, time, expiries: [{ code, expiry, F, strikes, rows: Map("C:62000" -> quote) }] }
// A quote's prices are in USD per coin: the coin price times the expiry's underlying price.
export async function loadMarket(coin, signal) {
  if (!COINS.includes(coin)) throw new Error("unknown coin");
  const [book, index] = await Promise.all([
    getJson(`${API}/get_book_summary_by_currency?currency=${coin}&kind=option`, signal),
    getJson(`${API}/get_index_price?index_name=${coin.toLowerCase()}_usd`, signal),
  ]);
  const spot = Number(index && index.index_price);
  if (!(spot > 0)) throw new Error("no index price");
  const now = Date.now();
  const byCode = new Map();
  for (const row of Array.isArray(book) ? book : []) {
    const ins = parseInstrument(row.instrument_name);
    if (!ins || ins.coin !== coin || ins.expiry <= now) continue;
    const under = finite(row.underlying_price) && row.underlying_price > 0 ? row.underlying_price : spot;
    const usd = (p) => (finite(p) && p > 0 ? p * under : null);
    let exp = byCode.get(ins.code);
    if (!exp) byCode.set(ins.code, (exp = { code: ins.code, expiry: ins.expiry, unders: [], rows: new Map() }));
    exp.unders.push(under);
    exp.rows.set(`${ins.kind}:${ins.strike}`, {
      name: row.instrument_name,
      kind: ins.kind,
      strike: ins.strike,
      mark: usd(row.mark_price) ?? 0,
      bid: usd(row.bid_price),
      ask: usd(row.ask_price),
      iv: finite(row.mark_iv) ? row.mark_iv : null,
      oi: finite(row.open_interest) ? row.open_interest : 0,
    });
  }
  const expiries = [...byCode.values()]
    .map((e) => {
      const strikes = [...new Set([...e.rows.values()].map((r) => r.strike))].sort((a, b) => a - b);
      return { code: e.code, expiry: e.expiry, F: median(e.unders), strikes, rows: e.rows };
    })
    .filter((e) => e.strikes.length > 0)
    .sort((a, b) => a.expiry - b.expiry);
  if (!expiries.length) throw new Error("no open options");
  return { coin, spot, time: now, expiries };
}
