// The assets the builder can trade and where each one's live option prices come from.
// BTC and ETH: Deribit. Gold (XAUUSD): Bybit's XAUT options, one XAUT = one troy ounce of gold.
import { loadMarket as loadDeribit } from "./deribit.js";
import { loadGold } from "./bybit.js";

// label = the button and headline name, name = in a sentence, unit = what one qty is,
// source = the exchange (for the footer and error lines), gammaStep = the $ move gamma is shown for.
export const ASSETS = {
  BTC: { label: "BTC", name: "BTC", unit: "BTC", add: "BTC", source: "Deribit", gammaStep: 1000 },
  ETH: { label: "ETH", name: "ETH", unit: "ETH", add: "ETH", source: "Deribit", gammaStep: 100 },
  XAU: { label: "XAUUSD", name: "gold", unit: "oz", add: "Gold", source: "Bybit", gammaStep: 10 },
};
export const COINS = Object.keys(ASSETS);

export function loadMarket(coin, signal) {
  if (!COINS.includes(coin)) return Promise.reject(new Error("unknown asset"));
  return coin === "XAU" ? loadGold(signal) : loadDeribit(coin, signal);
}

// IV of the strike nearest the forward that has one (average of its call and put when both do). With no IV
// anywhere: the expiry's own fallback (gold sets a lower one than the coins), else 50%.
export function atmIv(exp) {
  const byDistance = [...exp.strikes].sort((a, b) => Math.abs(a - exp.F) - Math.abs(b - exp.F));
  for (const k of byDistance) {
    const ivs = ["C", "P"].map((t) => exp.rows.get(`${t}:${k}`)?.iv).filter((v) => v > 0);
    if (ivs.length) return ivs.reduce((a, b) => a + b, 0) / ivs.length;
  }
  return exp.defaultIv > 0 ? exp.defaultIv : 50;
}
