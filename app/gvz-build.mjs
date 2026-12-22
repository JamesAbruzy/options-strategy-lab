// Builds lab-gvz.json: CBOE's GVZ (the 30-day implied volatility of gold, from GLD options) as daily closes, the
// IV index the lab uses for gold (XAU), like DVOL for BTC and ETH. CBOE's file has no CORS header and the lab's CSP
// allows only its own host, so the page reads this static copy. Re-run it (and redeploy lab-gvz.json) to bring the
// gold IV up to date: node gvz-build.mjs
// Source: https://cdn.cboe.com/api/global/us_indices/daily_prices/GVZ_History.csv (public, no key).
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL_CSV = "https://cdn.cboe.com/api/global/us_indices/daily_prices/GVZ_History.csv";
const FROM = "2022-01-01";   // gold's perpetual history (Bybit PAXGUSDT) starts 2022-03-14

// "MM/DD/YYYY,value" rows → [["YYYY-MM-DD", fraction], ...], oldest first. Rows that do not parse are skipped.
export function parseGvz(csv, from = FROM) {
  const out = new Map();
  for (const line of csv.split(/\r?\n/)) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4}),\s*([0-9.]+)\s*$/.exec(line.trim());
    if (!m) continue;
    const date = `${m[3]}-${m[1]}-${m[2]}`;
    const v = Number(m[4]);
    if (date < from || !Number.isFinite(v) || v < 1 || v > 300) continue;
    out.set(date, Math.round(v * 100) / 10000);
  }
  return [...out].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = await fetch(URL_CSV, { redirect: "follow" });
  if (!res.ok) throw new Error(`CBOE GVZ: HTTP ${res.status}`);
  const data = parseGvz(await res.text());
  if (data.length < 500) throw new Error(`CBOE GVZ: only ${data.length} rows, file not written`);
  const file = { source: "CBOE GVZ (daily close, ÷ 100)", built: new Date().toISOString(), from: data[0][0], to: data.at(-1)[0], data };
  writeFileSync(join(HERE, "lab-gvz.json"), JSON.stringify(file));
  console.log(`lab-gvz.json: ${data.length} days, ${file.from} to ${file.to}, last ${data.at(-1)[1]}`);
}
