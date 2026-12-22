#!/usr/bin/env node
// The Strategy Lab from the shell. Same engine as the page.
//
//   node cli.mjs backtest --coin BTC --strategy covered-call [--from 2022-01-01] [--to 2025-12-31] [settings]
//   node cli.mjs forward  --coin ETH --strategy short-strangle [--paths 500 --horizon 365 --block 10 --seed 42]
//   node cli.mjs compare  --coin BTC [--strategies covered-call,wheel,iron-condor] [--from ...] [settings]
//   node cli.mjs perp     --coin BTC
//   node cli.mjs help
//
// Each run writes reports/<time>-<coin>-<strategy>-<mode>.{html,md,json} and prints the Markdown summary.
// Data comes from Deribit's public API (BTC, ETH) and Bybit's plus CBOE's GVZ (XAU = gold), no key, cached in
// data/ (gold's GVZ is lab-gvz.json, built by gvz-build.mjs). Paper research only: no orders.

import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHistory, fetchPerpNow, COINS } from "./lab-data.js";
import {
  runStrategy, computeMetrics, ivSensitivity, runForward, perpSummary, normalizeParams, normalizeMc,
  STRATEGIES, STRATEGY_BY_ID,
} from "./lab-engine.js";
import { buildBacktestReport, buildForwardReport, buildPerpReport, renderHtml, renderMarkdown, fmt } from "./lab-report.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data");

const fileCache = {
  get(key) {
    const f = join(DATA, `${key}.json`);
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  },
  set(key, value) {
    mkdirSync(DATA, { recursive: true });
    writeFileSync(join(DATA, `${key}.json`), JSON.stringify(value));
  },
  remove(key) {
    rmSync(join(DATA, `${key}.json`), { force: true });
  },
};

// --flag value → [path in the params object]. Fractions, not percent: --call-delta 0.2, --put-pct 0.1.
const FLAGS = {
  capital: ["capital"], tenor: ["tenorDays"], "strike-mode": ["strikeMode"],
  "call-delta": ["callDelta"], "put-delta": ["putDelta"], "wing-delta": ["wingDelta"],
  "call-pct": ["callPct"], "put-pct": ["putPct"], "wing-pct": ["wingPct"], notional: ["notional"],
  "iv-scale": ["model", "ivScale"], "skew-put": ["model", "skewPut"], "skew-call": ["model", "skewCall"],
  "wkd-scale": ["model", "wkdScale"], "sat-scale": ["model", "satScale"], "sun-scale": ["model", "sunScale"],
  "skip-iv-rise": ["skip", "ivRise"], "skip-drop7": ["skip", "drop7"], "skip-big-move": ["skip", "bigMove"],
  "skip-iv-under-rv": ["skip", "ivUnderRv"],
  spread: ["slip", "spread"], "spread-otm": ["slip", "spreadOtm"], "spread-wing": ["slip", "spreadWing"],
  "min-coin": ["slip", "minCoin"], slippage: ["slip", "perp"],
  "fee-option": ["fees", "option"], "fee-cap": ["fees", "optionCap"], "fee-delivery": ["fees", "delivery"],
  "fee-perp": ["fees", "perp"], "fee-spot": ["fees", "spot"],
  "margin-initial": ["margin", "initial"], "margin-maint": ["margin", "maint"], "perp-maint": ["margin", "perpMaint"],
  "liq-penalty": ["margin", "liqPenalty"],
  collateral: ["carry", "collateral"], "rebalance-low": ["carry", "low"], "rebalance-high": ["carry", "high"],
  filter: ["carry", "filter"], "filter-days": ["carry", "filterDays"],
};
const MC_FLAGS = { paths: "paths", horizon: "horizonDays", block: "block", seed: "seed", "mean-rev": "meanRev", method: "method" };
const OTHER = new Set(["coin", "strategy", "strategies", "from", "to", "out", "params", "json", "help", "open-days"]);

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const a = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (!tok.startsWith("--")) throw new Error(`Unexpected argument: ${tok}`);
    const key = tok.slice(2);
    const next = rest[i + 1];
    if (next == null || next.startsWith("--")) a[key] = true;
    else { a[key] = next; i++; }
  }
  for (const k of Object.keys(a)) if (!FLAGS[k] && !MC_FLAGS[k] && !OTHER.has(k)) throw new Error(`Unknown option --${k} (see: node cli.mjs help)`);
  return { cmd: cmd ?? "help", a };
}

// --params takes a params object or a report's JSON file (which holds one under "params").
function paramsFile(a) {
  if (!a.params) return {};
  const j = JSON.parse(readFileSync(resolve(String(a.params)), "utf8"));
  const base = j && typeof j.params === "object" ? j.params : j;
  return base && typeof base === "object" ? base : {};
}

function paramsFrom(a, strategy) {
  const p = { ...paramsFile(a), strategy, coin: coinOf(a) };
  // --open-days 2,5 (UTC weekdays, 0 = Sunday)
  if (a["open-days"] != null) {
    const raw = String(a["open-days"]).split(",").map((x) => x.trim()).filter(Boolean);
    if (!raw.length || raw.some((x) => !/^[0-6]$/.test(x))) throw new Error("--open-days must be weekday numbers 0-6 (0 = Sunday), comma-separated, e.g. 2,5");
    p.openDays = raw.map(Number);
  }
  for (const [flag, path] of Object.entries(FLAGS)) {
    if (a[flag] == null) continue;
    if (path.length === 1) p[path[0]] = a[flag];
    else p[path[0]] = { ...(p[path[0]] ?? {}), [path[1]]: a[flag] };
  }
  return normalizeParams(p);
}

function mcFrom(a) {
  const mc = {};
  for (const [flag, key] of Object.entries(MC_FLAGS)) if (a[flag] != null) mc[key] = a[flag];
  return normalizeMc(mc);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function inWindow(days, a) {
  for (const k of ["from", "to"]) if (a[k] != null && !DATE.test(String(a[k]))) throw new Error(`--${k} must be YYYY-MM-DD`);
  return days.filter((d) => (!a.from || d.date >= a.from) && (!a.to || d.date <= a.to));
}

function coinOf(a) {
  const coin = String(a.coin ?? "BTC").toUpperCase();
  if (!COINS[coin]) throw new Error(`--coin must be one of ${Object.keys(COINS).join(", ")}`);
  return coin;
}

function strategyOf(a) {
  const s = String(a.strategy ?? paramsFile(a).strategy ?? "covered-call");
  if (!STRATEGY_BY_ID[s]) throw new Error(`--strategy must be one of ${STRATEGIES.map((x) => x.id).join(", ")}`);
  return s;
}

function outDir(a) {
  const dir = resolve(HERE, String(a.out ?? "reports"));
  const rel = relative(HERE, dir);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("--out must be a folder inside strategy-lab/");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function stamp() {
  return new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
}

function save(a, name, report) {
  const dir = outDir(a);
  const base = join(dir, `${stamp()}-${name}`);
  writeFileSync(`${base}.html`, renderHtml(report));
  writeFileSync(`${base}.md`, renderMarkdown(report));
  writeFileSync(`${base}.json`, JSON.stringify({ title: report.title, subtitle: report.subtitle, params: report.params, tiles: report.tiles, assumptions: report.assumptions, data: report.data }, null, 1));
  return relative(HERE, base).replace(/\\/g, "/");
}

const progress = (f, text) => process.stderr.write(`\r${text ?? ""} ${Math.round(f * 100)} %      `);

async function history(coin, withFunding) {
  // Gold's IV index (GVZ) is the static lab-gvz.json next to this file (refresh it with gvz-build.mjs).
  const gvzFn = async () => JSON.parse(readFileSync(join(HERE, "lab-gvz.json"), "utf8")).data;
  const h = await loadHistory(coin, { cache: fileCache, withFunding, gvzFn, onProgress: progress });
  process.stderr.write("\n");
  if (h.warning) console.warn(`Warning: ${h.warning}`);
  return h;
}

async function cmdBacktest(a) {
  const coin = coinOf(a);
  const p = paramsFrom(a, strategyOf(a));
  const h = await history(coin, STRATEGY_BY_ID[p.strategy].group === "perp");
  const days = inWindow(h.days, a);
  const res = runStrategy(days, p);
  if (res.equity.length < 2) throw new Error("Not enough days in that window.");
  const report = buildBacktestReport({ coin, res, metrics: computeMetrics(res), sensitivity: ivSensitivity(days, p) });
  const file = save(a, `${coin}-${p.strategy}-backtest`, report);
  print(a, report, file);
}

async function cmdForward(a) {
  const coin = coinOf(a);
  const p = paramsFrom(a, strategyOf(a));
  const h = await history(coin, STRATEGY_BY_ID[p.strategy].group === "perp");
  const fwd = await runForward(inWindow(h.days, a), p, mcFrom(a), (f) => progress(f, "Simulating"));
  process.stderr.write("\n");
  const report = buildForwardReport({ coin, fwd });
  const file = save(a, `${coin}-${p.strategy}-forward`, report);
  print(a, report, file);
}

async function cmdPerp(a) {
  const coin = coinOf(a);
  const h = await history(coin, true);
  let now = null;
  try { now = await fetchPerpNow(globalThis.fetch, coin); } catch { now = null; }
  const report = buildPerpReport({ coin, summary: perpSummary(inWindow(h.days, a)), now });
  const file = save(a, `${coin}-perp-data`, report);
  print(a, report, file);
}

async function cmdCompare(a) {
  const coin = coinOf(a);
  const ids = a.strategies ? String(a.strategies).split(",").map((s) => s.trim()) : STRATEGIES.map((s) => s.id);
  for (const id of ids) if (!STRATEGY_BY_ID[id]) throw new Error(`Unknown strategy ${id}`);
  const h = await history(coin, ids.some((id) => STRATEGY_BY_ID[id].group === "perp"));
  const days = inWindow(h.days, a);
  const rows = [];
  for (const id of ids) {
    const p = paramsFrom(a, id);
    const res = runStrategy(days, p);
    const m = computeMetrics(res);
    rows.push({ strategy: id, from: res.first, to: res.last, m });
  }
  const cols = ["Strategy", "From", "To", "Avg income / month", "% of equity", "Positive months", "Worst month", "Max drawdown", "Total return", "Buy & hold", "Liquidations"];
  const lines = [`# ${coin}: strategies compared (backtest)`, "", "Same settings for every strategy; each starts on its first day with data (funding carry needs funding history).", "",
    `| ${cols.join(" | ")} |`, `|${cols.map(() => " --- ").join("|")}|`];
  for (const r of rows) {
    const m = r.m;
    lines.push(`| ${[STRATEGY_BY_ID[r.strategy].name, r.from, r.to, fmt.usd(m.avgIncome), fmt.pct(m.avgIncomePct, 2), fmt.pct(m.positiveIncomeShare, 0), m.worstMonth ? `${fmt.pct(m.worstMonth.ret)} (${m.worstMonth.month})` : "–", fmt.pct(m.maxDD), fmt.pct(m.totalReturn), m.buyHold ? fmt.pct(m.buyHold.ret) : "–", m.liquidations].join(" | ")} |`);
  }
  lines.push("", "_Paper research only: modelled option prices (DVOL × a scale calibrated to real Deribit trades, plus skew), assumed fees. Not financial advice._", "");
  const dir = outDir(a);
  const base = join(dir, `${stamp()}-${coin}-compare`);
  writeFileSync(`${base}.md`, lines.join("\n"));
  writeFileSync(`${base}.json`, JSON.stringify(rows, null, 1));
  if (a.json) console.log(JSON.stringify({ files: relative(HERE, base).replace(/\\/g, "/"), rows }));
  else console.log(`${lines.join("\n")}\nFiles: ${relative(HERE, base).replace(/\\/g, "/")}.{md,json}`);
}

function print(a, report, file) {
  if (a.json) { console.log(JSON.stringify({ files: file, title: report.title, tiles: report.tiles })); return; }
  console.log(`# ${report.title}\n${report.subtitle}\n`);
  for (const t of report.tiles) console.log(`- ${t.label}: ${t.value}${t.note ? ` (${t.note})` : ""}`);
  console.log(`\nFiles: ${file}.{html,md,json}`);
}

function help() {
  console.log(`Strategy Lab CLI (paper research only; Deribit, Bybit and CBOE public data, no key)

Commands: backtest | forward | compare | perp | help
  --coin ${Object.keys(COINS).join("|")}        --strategy ${STRATEGIES.map((s) => s.id).join("|")}
  --from / --to YYYY-MM-DD  history window (forward: the days it resamples)
  --strategies a,b,c        (compare) which strategies, default all
  --out reports             output folder inside strategy-lab/
  --params file.json        start from a saved params object
  --open-days 2,5           option strategies: UTC weekdays a cycle may open on (0 = Sunday)
  --json                    print a JSON summary instead of Markdown

Settings (fractions, not percent):
  ${Object.keys(FLAGS).map((k) => `--${k}`).join("  ")}
Forward simulation (--method aligned|raw, default aligned):
  ${Object.keys(MC_FLAGS).map((k) => `--${k}`).join("  ")}
Defaults: ${JSON.stringify(normalizeParams({}))}`);
}

const COMMANDS = { backtest: cmdBacktest, forward: cmdForward, perp: cmdPerp, compare: cmdCompare };

try {
  const { cmd, a } = parseArgs(process.argv.slice(2));
  if (cmd === "help" || a.help || !COMMANDS[cmd]) help();
  else await COMMANDS[cmd](a);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exitCode = 1;
}
