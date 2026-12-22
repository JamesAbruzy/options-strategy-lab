// The Strategy Lab page. Settings on the left, the report on the right. History comes from Deribit's public
// API (BTC, ETH) and Bybit's plus a static GVZ file (gold), via lab-data.js, cached in localStorage; runs happen
// in this tab (lab-engine.js), and the report object (lab-report.js) is drawn here with the DOM: textContent and
// setAttribute only, never HTML strings.

import {
  STRATEGIES, STRATEGY_BY_ID, normalizeParams, normalizeMc, runStrategy, computeMetrics, ivSensitivity, runForward,
  perpSummary, COIN_DEFAULTS,
} from "./lab-engine.js";
import { loadHistory, fetchPerpNow, loadPaper, browserCache, firstDate, COINS as DATA_COINS } from "./lab-data.js";
import { buildBacktestReport, buildForwardReport, buildPerpReport, buildPaperReport, renderHtml } from "./lab-report.js";

// v2 (2026-12-03): option model and spreads calibrated to real trades. Settings saved by v1 keep everything
// except the old model and spread values, which fall back to the new defaults.
const SAVE_KEY = "strategy-lab-v2";
const OLD_SAVE_KEY = "strategy-lab-v1";
const SVG_NS = "http://www.w3.org/2000/svg";
const COINS = ["BTC", "ETH", "XAU"];
const COIN_LABEL = { XAU: "XAUUSD" };
const venueOf = (coin) => DATA_COINS[coin]?.venue ?? "Deribit";
const ivIndexOf = (coin) => DATA_COINS[coin]?.ivIndex ?? "DVOL";
// A coin's own defaults for the model and the costs (the strategy, strikes and size are kept). Coins that share
// their defaults (BTC and ETH) keep the user's own model and costs.
const sameDefaults = (a, b) => JSON.stringify(COIN_DEFAULTS[a] ?? {}) === JSON.stringify(COIN_DEFAULTS[b] ?? {});
const forCoin = (params, coin) => (sameDefaults(params.coin ?? "BTC", coin)
  ? normalizeParams({ ...params, coin })
  : normalizeParams({ ...params, coin, fees: undefined, slip: undefined, model: undefined }));
const MODES = [
  ["backtest", "Backtest", "Run backtest"],
  ["forward", "Forward sim", "Run simulation"],
  ["perp", "Perp data", "Show perp data"],
  ["paper", "Paper trade", "Show paper trade"],
];
const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c);
  return e;
}

// ---------------------------------------------------------------------------------------------------------
// State, kept in localStorage (a per-browser convenience; the page works without it).

const state = { coin: "BTC", mode: "backtest", params: normalizeParams({}), mc: normalizeMc({}), from: "", to: "", sampleFrom: "" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
try {
  let s = JSON.parse(localStorage.getItem(SAVE_KEY) ?? "null");
  let migrated = false;
  if (!s) {
    s = JSON.parse(localStorage.getItem(OLD_SAVE_KEY) ?? "null");
    if (s?.params && typeof s.params === "object") { delete s.params.model; delete s.params.slip; }
    migrated = !!s;
  }
  if (s && typeof s === "object") {
    if (COINS.includes(s.coin)) state.coin = s.coin;
    if (MODES.some((m) => m[0] === s.mode)) state.mode = s.mode;
    const sp = s.params && typeof s.params === "object" ? s.params : {};
    // Saves from before gold have no coin in the params: they were BTC or ETH settings, which share defaults.
    state.params = (sp.coin ?? "BTC") === state.coin || (!sp.coin && state.coin !== "XAU")
      ? normalizeParams({ ...sp, coin: state.coin }) : forCoin(sp, state.coin);
    state.mc = normalizeMc(s.mc ?? {});
    for (const k of ["from", "to", "sampleFrom"]) if (typeof s[k] === "string" && DATE.test(s[k])) state[k] = s[k];
  }
  // Write v2 first, then drop v1: if the write fails, v1 stays for the next visit.
  if (migrated) localStorage.setItem(SAVE_KEY, JSON.stringify(state));
  localStorage.removeItem(OLD_SAVE_KEY);
} catch { /* fresh start */ }
function save() {
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(state)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------------------
// Settings fields. scale: shown value = stored value × scale (fractions shown as %, deltas as Δ × 100).

const S = (p) => STRATEGY_BY_ID[p.strategy];
const isGold = (p) => p.coin === "XAU";
const isOpt = (p) => S(p).group === "options";
const isShort = (p) => isOpt(p) && p.tenorDays < 7;   // the weekend factor applies to options under 7 days
const hasCall = (p) => S(p).legs.includes("call");
const hasPut = (p) => S(p).legs.includes("put");
const isCondor = (p) => p.strategy === "iron-condor";
const isCarry = (p) => p.strategy === "funding-carry";
const byDelta = (p) => p.strikeMode === "delta";
const usesSpot = (p) => ["covered-call", "wheel", "funding-carry"].includes(p.strategy);

const SETTINGS = [
  { path: ["capital"], label: "Start money", unit: "USD", scale: 1, step: 1000 },
  { path: ["tenorDays"], label: "Option life", type: "select", options: [[1, "1 day"], [2, "2 days"], [3, "3 days"], [7, "7 days"], [14, "14 days"], [30, "30 days"]], show: isOpt },
  { path: ["strikeMode"], label: "Pick strikes by", type: "seg", options: [["delta", "Delta"], ["pct", "% from price"]], show: isOpt },
  { path: ["callDelta"], label: "Call strike", unit: "Δ", scale: 100, step: 1, show: (p) => hasCall(p) && byDelta(p), hint: "20 Δ: about a 1 in 5 chance to end in the money" },
  { path: ["putDelta"], label: "Put strike", unit: "Δ", scale: 100, step: 1, show: (p) => hasPut(p) && byDelta(p) },
  { path: ["wingDelta"], label: "Wing strikes (bought)", unit: "Δ", scale: 100, step: 1, show: (p) => isCondor(p) && byDelta(p) },
  { path: ["callPct"], label: "Call strike", unit: "% above", scale: 100, step: 1, show: (p) => hasCall(p) && !byDelta(p) },
  { path: ["putPct"], label: "Put strike", unit: "% below", scale: 100, step: 1, show: (p) => hasPut(p) && !byDelta(p) },
  { path: ["wingPct"], label: "Wings", unit: "% beyond", scale: 100, step: 1, show: (p) => isCondor(p) && !byDelta(p) },
  { path: ["notional"], label: "Size", unit: "× equity", scale: 1, step: 0.1, show: (p) => p.strategy === "short-strangle" || isCondor(p), hint: (p) => `${isGold(p) ? "ounces" : "coins"} sold each cycle = equity × size ÷ price` },
  { path: ["openDays"], label: "Open new cycles on", type: "days", show: isOpt, hint: "UTC days, at 08:00; on other days the strategy waits. Tue + Fri was the best pair on BTC 2023–2026 (picked from that data)." },
  { path: ["skip", "ivRise"], label: "Skip if the IV index rose more than", unit: "% since yesterday", scale: 100, step: 1, show: isOpt, hint: "0 = off. 3 % was the one skip rule that helped in both halves on BTC and ETH." },
  { path: ["skip", "drop7"], label: "Skip after a 7-day drop worse than", unit: "%", scale: 100, step: 1, show: isOpt, hint: "0 = off" },
  { path: ["skip", "bigMove"], label: "Skip after a move bigger than", unit: "expected days", scale: 1, step: 0.5, show: isOpt, hint: "0 = off. One expected day = the IV ÷ √365." },
  { path: ["skip", "ivUnderRv"], label: "Skip when IV ÷ 7-day realized vol is below", unit: "×", scale: 1, step: 0.1, show: isOpt, hint: "0 = off; 1 = skip when IV is below what the price really did last week" },
  { path: ["carry", "collateral"], label: "Collateral for the short", unit: "% of it", scale: 100, step: 5, show: isCarry },
  { path: ["carry", "low"], label: "Rebalance below", unit: "%", scale: 100, step: 5, show: isCarry },
  { path: ["carry", "high"], label: "Rebalance above", unit: "%", scale: 100, step: 5, show: isCarry },
  { path: ["carry", "filter"], label: "Stay out while funding is negative", type: "check", on: "funding", off: "none", show: isCarry },
  { path: ["carry", "filterDays"], label: "Funding average over", unit: "days", scale: 1, step: 1, show: (p) => isCarry(p) && p.carry.filter === "funding" },
];

const COSTS = [
  { head: (p) => `Fees (assumed: check ${venueOf(p.coin)}'s fee page)` },
  { path: ["fees", "option"], label: "Option fee", unit: "% of index", scale: 100, step: 0.01, show: isOpt },
  { path: ["fees", "optionCap"], label: "Option fee cap", unit: "% of price", scale: 100, step: 0.5, show: isOpt },
  { path: ["fees", "delivery"], label: "Delivery fee (in the money)", unit: "% of index", scale: 100, step: 0.005, show: isOpt },
  { path: ["fees", "perp"], label: "Perpetual fee", unit: "%", scale: 100, step: 0.01, show: isCarry },
  { path: ["fees", "spot"], label: "Spot fee", unit: "%", scale: 100, step: 0.01, show: usesSpot },
  { head: "Spread and slippage" },
  { path: ["slip", "spread"], label: "Option half-spread at the money", unit: "% of price", scale: 100, step: 0.5, show: isOpt },
  { path: ["slip", "spreadOtm"], label: "Half-spread at 20 Δ", unit: "% of price", scale: 100, step: 0.5, show: isOpt },
  { path: ["slip", "spreadWing"], label: "Half-spread at 5 Δ and below", unit: "% of price", scale: 100, step: 0.5, show: isOpt, hint: (p) => `measured from ${isGold(p) ? "Bybit's XAUT quotes (one snapshot)" : "Deribit trades"}; straight lines between the three` },
  { path: ["slip", "minCoin"], label: "Minimum half-spread", unit: (p) => (isGold(p) ? "oz" : "coin"), scale: 1, step: 0.0001, show: isOpt },
  { path: ["slip", "perp"], label: "Spot / perp slippage", unit: "%", scale: 100, step: 0.01, show: usesSpot },
  { head: "Option price model", show: isOpt },
  { path: ["model", "ivScale"], label: "ATM IV", unit: (p) => `× ${ivIndexOf(p.coin)}`, scale: 1, step: 0.01, show: isOpt,
    hint: (p) => (isGold(p) ? "Bybit's XAUT board, 2026-12-03: weeklies at about 1.0 × GVZ (one snapshot)" : "real Deribit trades 2023–2026: about 0.9 (below 1 = options cheaper than the volatility index says)") },
  { path: ["model", "wkdScale"], label: "Weekday IV (options under a week)", unit: "× ATM IV", scale: 1, step: 0.01, show: isShort,
    hint: (p) => (isGold(p) ? "XAUT board: 1-day weekday options at about 0.94 × GVZ (GVZ counts weekends, gold rests on them)" : "1 for BTC and ETH: the ATM IV above is already a weekday's") },
  { path: ["model", "satScale"], label: "Saturday-open IV", unit: "× weekday", scale: 1, step: 0.01, show: isShort,
    hint: (p) => (isGold(p) ? "what PAXG really moves on a Saturday-open day: about 0.4 of a weekday (the board priced more in one thin snapshot)" : "real trades: about 0.5 for BTC, 0.6 for ETH") },
  { path: ["model", "sunScale"], label: "Sunday-open IV", unit: "× weekday", scale: 1, step: 0.01, show: isShort,
    hint: (p) => (isGold(p) ? "PAXG's real Sunday-open moves: about 0.8 of a weekday (gold reopens Sunday evening)" : "real trades: about 0.8") },
  { path: ["model", "skewPut"], label: "Put skew", unit: "% per σ", scale: 100, step: 1, show: isOpt },
  { path: ["model", "skewCall"], label: "Call skew", unit: "% per σ", scale: 100, step: 1, show: isOpt },
  { head: "Margin", show: (p) => p.strategy === "short-strangle" || isCarry(p) },
  { path: ["margin", "initial"], label: "Option initial margin", unit: "% of index", scale: 100, step: 0.5, show: (p) => p.strategy === "short-strangle" },
  { path: ["margin", "maint"], label: "Option maintenance", unit: "% of index", scale: 100, step: 0.5, show: (p) => p.strategy === "short-strangle" },
  { path: ["margin", "perpMaint"], label: "Perp maintenance", unit: "%", scale: 100, step: 0.1, show: isCarry },
  { path: ["margin", "liqPenalty"], label: "Liquidation penalty", unit: "%", scale: 100, step: 0.1, show: (p) => p.strategy === "short-strangle" || isCarry(p) },
];

const getAt = (obj, path) => path.reduce((o, k) => o?.[k], obj);
function setAt(obj, path, v) {
  if (path.length === 1) obj[path[0]] = v;
  else obj[path[0]] = { ...obj[path[0]], [path[1]]: v };
}
const shown = (v) => String(+Number(v).toPrecision(6));

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// A field's label, unit or hint may depend on the settings (the coin): a function of them.
const textOf = (x, p) => (typeof x === "function" ? x(p) : x);

function field(def, target, onChange) {
  const id = `f-${def.path.join("-")}`;
  const cur = getAt(target(), def.path);
  const unit = textOf(def.unit, target());
  const hint = textOf(def.hint, target());
  let control;
  if (def.type === "days") {
    // Seven toggles, Monday first; at least one day stays on.
    control = el("div", { class: "seg small days", role: "group", "aria-label": def.label },
      [1, 2, 3, 4, 5, 6, 0].map((d) => el("button", {
        type: "button", "aria-pressed": String(cur.includes(d)),
        onclick: () => {
          const next = cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d];
          if (next.length) onChange(def, next);
        },
      }, DAY_NAMES[d])));
  } else if (def.type === "select") {
    control = el("select", { id }, def.options.map(([v, l]) => el("option", { value: v, selected: String(v) === String(cur) }, l)));
    control.addEventListener("change", () => onChange(def, Number(control.value)));
  } else if (def.type === "seg") {
    control = el("div", { class: "seg small", role: "radiogroup", "aria-label": def.label },
      def.options.map(([v, l]) => el("button", { type: "button", role: "radio", "aria-checked": String(v === cur), onclick: () => onChange(def, v) }, l)));
  } else if (def.type === "check") {
    control = el("input", { id, type: "checkbox", checked: cur === def.on });
    control.addEventListener("change", () => onChange(def, control.checked ? def.on : def.off));
    return el("label", { class: "check" }, control, el("span", { text: def.label }));
  } else {
    control = el("input", { id, type: "number", step: def.step ?? "any", value: shown(cur * def.scale), inputmode: "decimal" });
    control.addEventListener("change", () => {
      const v = Number(control.value);
      onChange(def, Number.isFinite(v) && control.value.trim() !== "" ? v / def.scale : getAt(target(), def.path), control);
    });
  }
  return el("div", { class: "field" },
    el("label", { for: def.type === "seg" || def.type === "days" ? null : id, text: def.label }),
    el("div", { class: "control" }, control, unit ? el("span", { class: "unit", text: unit }) : null),
    hint ? el("p", { class: "hint", text: hint }) : null);
}

function onParam(def, value, input) {
  const p = structuredClone(state.params);
  setAt(p, def.path, value);
  state.params = normalizeParams(p);
  if (input) input.value = shown(getAt(state.params, def.path) * def.scale); // show the clamped value
  save();
  if (!input) renderSettings();
}

function renderSettings() {
  const p = state.params;
  $("settings").replaceChildren(...SETTINGS.filter((d) => !d.show || d.show(p)).map((d) => field(d, () => state.params, onParam)));
  const costs = [];
  for (const d of COSTS) {
    if (d.show && !d.show(p)) continue;
    if (d.head) costs.push(el("h3", { text: textOf(d.head, p) }));
    else costs.push(field(d, () => state.params, onParam));
  }
  $("costs").replaceChildren(...costs);
  for (const b of $("strategies").children) b.setAttribute("aria-checked", String(b.dataset.id === p.strategy));
  $("blurb").textContent = S(p).blurb;
}

// ---------------------------------------------------------------------------------------------------------
// Run settings (dates, Monte Carlo) and the mode switch.

function onMc(def, value, input) {
  state.mc = normalizeMc({ ...state.mc, [def.path[0]]: value });
  if (input) input.value = shown(state.mc[def.path[0]]);
  save();
  if (!input) renderMode();
}

function dateField(key, label, hint) {
  const today = new Date().toISOString().slice(0, 10);
  const input = el("input", { id: `d-${key}`, type: "date", min: firstDate(state.coin), max: today, value: state[key] });
  input.addEventListener("change", () => {
    state[key] = DATE.test(input.value) ? input.value : "";
    save();
  });
  return el("div", { class: "field" }, el("label", { for: `d-${key}`, text: label }), el("div", { class: "control" }, input), hint ? el("p", { class: "hint", text: hint }) : null);
}

function renderMode() {
  for (const b of $("modes").children) b.setAttribute("aria-checked", String(b.dataset.mode === state.mode));
  $("runBtn").textContent = MODES.find((m) => m[0] === state.mode)[2];
  const kids = [];
  if (state.mode === "backtest") {
    kids.push(dateField("from", "From", `empty = the first day with data (${firstDate(state.coin)})`), dateField("to", "To", "empty = today"));
  } else if (state.mode === "forward") {
    const mcDefs = [
      { path: ["paths"], label: "Paths", type: "select", options: [[100, "100"], [250, "250"], [500, "500"], [1000, "1,000"], [2000, "2,000"]] },
      { path: ["horizonDays"], label: "Horizon", type: "select", options: [[90, "3 months"], [180, "6 months"], [365, "1 year"], [730, "2 years"]] },
      { path: ["method"], label: "How real days are drawn", type: "seg", options: [["aligned", "Same weekday, scaled to IV"], ["raw", "Raw days"]],
        hint: state.mc.method === "aligned"
          ? "Weekends land on weekends, and each day's move is scaled to the path's IV, so an option seller's edge (IV against the move that follows) is kept."
          : "The old way: each real day's move as it was. It breaks the link between IV and the next move, so it understates a seller's edge in calm stretches." },
      { path: ["block"], label: "Block of real days", unit: "days", scale: 1, step: 1, hint: "longer blocks keep calm and wild stretches together" },
      { path: ["seed"], label: "Random seed", scale: 1, step: 1, hint: "same seed + same settings = same result" },
    ];
    for (const d of mcDefs) kids.push(field(d, () => state.mc, onMc));
    kids.push(dateField("sampleFrom", "Resample real days from", `empty = all history since ${firstDate(state.coin).slice(0, 4)}`));
  } else if (state.mode === "paper") {
    kids.push(el("p", { class: "hint", text: "Four paper books on the server: Derive's BTC and ETH funding carry (spot + short perp, and short perp + synthetic long), filled at Derive's real quotes every hour. No orders. The strategy, asset and settings above are not used." }));
  } else {
    kids.push(el("p", { class: "hint", text: state.coin === "XAU"
      ? "Funding and basis of Bybit's PAXGUSDT perpetual (a gold token), month by month, and its open interest now. The strategy above is not used."
      : "Funding and basis of the coin's Deribit perpetual, month by month, and its open interest now. The strategy above is not used." }));
  }
  $("modeFields").replaceChildren(...kids);
}

// ---------------------------------------------------------------------------------------------------------
// Status, errors, history.

function status(text, frac) {
  $("status").hidden = false;
  $("statusText").textContent = text;
  $("statusBar").style.width = `${Math.round(Math.min(Math.max(frac, 0), 1) * 100)}%`;
}
function showError(msg) {
  $("bannerText").textContent = msg;
  $("banner").hidden = false;
}

const histories = {};
async function getHistory(coin, withFunding, id) {
  const have = histories[coin];
  if (have && (have.hasFunding || !withFunding) && Date.now() - have.loadedAt < 30 * 60000) return have;
  const h = await loadHistory(coin, {
    cache: browserCache, withFunding,
    onProgress: (f, text) => { if (id === runId) status(`Loading ${coin} history from ${venueOf(coin)}: ${text}`, f * 0.8); },
  });
  // Only a load that asked for funding refreshed it; cached funding alone may be days old.
  histories[coin] = { ...h, hasFunding: withFunding, loadedAt: Date.now() };
  return histories[coin];
}

const between = (days, from, to) => days.filter((d) => (!from || d.date >= from) && (!to || d.date <= to));
const tick = () => new Promise((r) => setTimeout(r, 0));

let runId = 0;

async function run() {
  const id = ++runId;
  $("banner").hidden = true;
  $("runBtn").disabled = true;
  try {
    // Read every setting now: the buttons stay live while the history loads.
    const { coin, mode, from, to, sampleFrom, mc } = state;
    if (mode === "paper") {
      // The server's paper books: one small file, no history and no run here.
      status("Loading the paper trade", 0.3);
      const paper = await loadPaper();
      if (id !== runId) return;
      const pr = buildPaperReport({ paper });
      renderReport(pr);
      $("status").hidden = true;
      if (pr.warning) showError(pr.warning);
      return;
    }
    if (mode === "backtest" && from && to && from > to) throw new Error("“From” is after “To”.");
    const p = state.params.coin === coin ? state.params : forCoin(state.params, coin);
    const needFunding = mode === "perp" || isCarry(p);
    status(`Loading ${coin} history from ${venueOf(coin)}`, 0.02);
    const h = await getHistory(coin, needFunding, id);
    if (id !== runId) return;
    let report;
    if (mode === "backtest") {
      status("Running the backtest", 0.85);
      await tick();
      const days = between(h.days, from, to);
      const res = runStrategy(days, p);
      if (res.equity.length < 2) throw new Error("Not enough days with data in that date range.");
      report = buildBacktestReport({ coin, res, metrics: computeMetrics(res), sensitivity: ivSensitivity(days, p) });
    } else if (mode === "forward") {
      const fwd = await runForward(between(h.days, sampleFrom, ""), p, mc, (f) => {
        if (id === runId) status(`Simulating: ${Math.round(f * mc.paths)} of ${mc.paths} paths`, 0.8 + 0.2 * f);
      });
      report = buildForwardReport({ coin, fwd });
    } else {
      let now = null;
      try { now = await fetchPerpNow(globalThis.fetch.bind(globalThis), coin); } catch { now = null; }
      report = buildPerpReport({ coin, summary: perpSummary(h.days), now });
    }
    if (id !== runId) return;
    renderReport(report);
    $("status").hidden = true;
    // Gold's IV is a static file that ages: say so (perp data does not use the IV).
    if (h.warning && mode !== "perp") showError(h.warning);
  } catch (e) {
    if (id === runId) { $("status").hidden = true; $("report").replaceChildren(); showError(e.message || "Something went wrong."); $("banner").scrollIntoView({ block: "center" }); }
  } finally {
    if (id === runId) $("runBtn").disabled = false;
  }
}

// ---------------------------------------------------------------------------------------------------------
// The report.

function svgFrom(spec) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${spec.width} ${spec.height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", spec.aria);
  for (const e of spec.els) {
    const n = document.createElementNS(SVG_NS, e.tag);
    for (const [k, v] of Object.entries(e.attrs)) n.setAttribute(k, typeof v === "number" ? String(+v.toFixed(2)) : String(v));
    if (e.title) { const t = document.createElementNS(SVG_NS, "title"); t.textContent = e.title; n.append(t); }
    if (e.text != null) n.append(document.createTextNode(e.text));
    svg.append(n);
  }
  return svg;
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a", { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function fileBase(r) {
  if (r.kind === "paper") return `strategy-lab-${r.generatedAt.slice(0, 10)}-paper-trade`;
  return `strategy-lab-${r.generatedAt.slice(0, 10)}-${r.coin}-${r.kind === "perp" ? "perp-data" : `${r.strategy.id}-${r.kind}`}`;
}

function renderReport(r) {
  const head = el("div", { class: "panel report-head" },
    el("div", {},
      el("h2", { class: "plain", text: r.title }),
      el("p", { class: "sub", text: r.subtitle }),
      r.strategy && r.kind !== "perp" ? el("p", { class: "sub", text: r.strategy.blurb }) : null),
    el("div", { class: "dl" },
      el("button", { type: "button", class: "btn", onclick: () => download(`${fileBase(r)}.html`, renderHtml(r), "text/html") }, "Download report"),
      el("button", { type: "button", class: "btn ghost", onclick: () => download(`${fileBase(r)}.json`, JSON.stringify({ title: r.title, params: r.params, tiles: r.tiles, assumptions: r.assumptions, data: r.data }, null, 1), "application/json") }, "JSON")));
  const tiles = el("div", { class: "tiles" }, r.tiles.map((t) =>
    el("div", { class: "tile" }, el("div", { class: "t-label", text: t.label }), el("div", { class: `t-value num ${t.tone ?? ""}`, text: t.value }), t.note ? el("div", { class: "t-note", text: t.note }) : null)));
  const charts = r.charts.map((c) => el("section", { class: "panel chart" },
    el("h2", { class: "plain", text: c.title }),
    c.note ? el("p", { class: "note", text: c.note }) : null,
    c.legend ? el("div", { class: "legend" }, c.legend.map(([cls, l]) => el("span", {}, el("i", { class: cls }), l))) : null,
    svgFrom(c.spec)));
  const tables = r.tables.map((t) => el("section", { class: "panel" },
    el("h2", { class: "plain", text: t.title }),
    t.note ? el("p", { class: "note", text: t.note }) : null,
    el("div", { class: `table-wrap${t.rows.length > 14 ? " tall" : ""}` },
      el("table", {},
        el("thead", {}, el("tr", {}, t.columns.map((c) => el("th", { scope: "col", text: c })))),
        el("tbody", {}, t.rows.map((row, i) => el("tr", {}, row.map((v, j) => el("td", { class: t.tones?.[i]?.[j] || null, text: v })))))))));
  const events = r.events?.length ? el("section", { class: "panel" }, el("h2", { class: "plain", text: "Events" }), el("ul", { class: "events" }, r.events.map((e) => el("li", { text: e })))) : null;
  const assume = el("section", { class: "panel" }, el("h2", { class: "plain", text: "Assumptions" }),
    el("dl", { class: "assume" }, r.assumptions.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })])));
  $("report").replaceChildren(head, tiles, ...charts, ...tables, ...(events ? [events] : []), assume,
    el("p", { class: "foot", text: "Paper research only: no orders are placed and nothing here is financial advice. Past results and simulations do not predict future returns." }));
}

// ---------------------------------------------------------------------------------------------------------
// Wiring.

function renderCoins() {
  $("coins").replaceChildren(...COINS.map((c) => el("button", {
    type: "button", role: "radio", "aria-checked": String(c === state.coin),
    // A coin switch brings that coin's own model and costs (gold's differ from Deribit's); strategy, strikes,
    // size, open days and skip rules stay.
    onclick: () => {
      if (c === state.coin) return;
      state.coin = c;
      state.params = forCoin(state.params, c);
      save();
      renderCoins();
      renderSettings();
      renderMode();
    },
  }, COIN_LABEL[c] ?? c)));
}

$("strategies").replaceChildren(...STRATEGIES.map((s) => {
  const b = el("button", { type: "button", class: "card", role: "radio", "aria-checked": "false", "aria-label": s.name, onclick: () => { state.params = normalizeParams({ ...state.params, strategy: s.id }); save(); renderSettings(); } },
    el("b", { text: s.name }), el("span", { class: "kind", text: s.group === "perp" ? "perpetual" : "options" }));
  b.dataset.id = s.id;
  return b;
}));
$("modes").replaceChildren(...MODES.map(([m, label]) => {
  const b = el("button", { type: "button", role: "radio", onclick: () => { state.mode = m; save(); renderMode(); } }, label);
  b.dataset.mode = m;
  return b;
}));
$("runBtn").addEventListener("click", run);
$("retryBtn").addEventListener("click", run);
$("dismissBtn").addEventListener("click", () => { $("banner").hidden = true; });
$("resetBtn").addEventListener("click", () => {
  state.params = normalizeParams({ strategy: state.params.strategy, coin: state.coin });
  state.mc = normalizeMc({});
  save();
  renderSettings();
  renderMode();
});
$("themeBtn").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("opt-theme", root.dataset.theme); } catch { /* ignore */ }
});

renderCoins();
renderSettings();
renderMode();
