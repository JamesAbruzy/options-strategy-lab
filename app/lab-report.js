// Reports for the Strategy Lab. build*Report() turn a run into one plain object (title, tiles, charts, tables,
// assumptions); the page draws that object with the DOM (lab-app.js), and renderHtml() / renderMarkdown() write
// it as a file (the page's download button and the CLI). Pure: no DOM, no network.

import { STRATEGY_BY_ID, SKIP_LABELS, assumptions, normalizeParams } from "./lab-engine.js";
import { lineChart, fanChart, barChart, thin } from "./lab-charts.js";
import { t0800 } from "./lab-math.js";

const MINUS = "−";
export const fmt = {
  usd(x, d = 0) {
    if (x == null || !Number.isFinite(x)) return "–";
    const s = Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    return `${x < 0 && Math.abs(x) >= 0.5 * 10 ** -d ? MINUS : ""}$${s}`;
  },
  pct(x, d = 1) {
    if (x == null || !Number.isFinite(x)) return "–";
    const s = Math.abs(x * 100).toFixed(d);
    return `${x < 0 && Number(s) !== 0 ? MINUS : ""}${s} %`;
  },
  num(x, d = 2) {
    if (x == null || !Number.isFinite(x)) return "–";
    return `${x < 0 ? MINUS : ""}${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  },
  px(x) {
    if (x == null || !Number.isFinite(x)) return "–";
    return x >= 1000 ? Math.round(x).toLocaleString("en-US") : x.toFixed(2);
  },
};
const tone = (x) => (x == null || !Number.isFinite(x) ? "" : x < 0 ? "bad" : x > 0 ? "good" : "");

function header(kind, coin, p, extra) {
  const s = STRATEGY_BY_ID[p.strategy];
  return { kind, coin, strategy: { id: s.id, name: s.name, blurb: s.blurb, group: s.group }, params: p, generatedAt: new Date().toISOString(), ...extra };
}

// ---------------------------------------------------------------------------------------------------------

export function buildBacktestReport({ coin, res, metrics: m, sensitivity = [] }) {
  const p = res.params;
  const isCarry = res.strategy.group === "perp";
  const r = header("backtest", coin, p, {
    title: `${res.strategy.name} on ${coin}: backtest`,
    subtitle: `${res.first} to ${res.last} · ${m.months} months (${m.fullMonths} full) · start ${fmt.usd(res.capital)} · ${isCarry ? "funding carry" : `${p.tenorDays}-day options`}`,
    period: { from: res.first, to: res.last },
  });
  r.tiles = [
    { label: "Average income per month", value: fmt.usd(m.avgIncome), note: `${fmt.pct(m.avgIncomePct, 2)} of equity · about ${fmt.pct(m.avgIncomePct * 12, 1)} a year`, tone: tone(m.avgIncome) },
    { label: "Months with positive income", value: fmt.pct(m.positiveIncomeShare, 0), note: m.worstIncomeMonth ? `worst: ${fmt.usd(m.worstIncomeMonth.income)} in ${m.worstIncomeMonth.month}` : "" },
    { label: "Worst month (total P&L)", value: m.worstMonth ? fmt.pct(m.worstMonth.ret) : "–", note: m.worstMonth ? `${m.worstMonth.month} · ${fmt.usd(m.worstMonth.pnl)}` : "", tone: tone(m.worstMonth?.ret) },
    { label: "Max drawdown", value: fmt.pct(m.maxDD), note: m.ddPeak ? `${m.ddPeak} → ${m.ddTrough}` : "", tone: m.maxDD < 0 ? "bad" : "" },
    { label: "Total return", value: fmt.pct(m.totalReturn), note: `${m.cagr != null ? `${fmt.pct(m.cagr)} a year · ` : ""}buy & hold ${m.buyHold ? fmt.pct(m.buyHold.ret) : "–"}`, tone: tone(m.totalReturn) },
    isCarry
      ? { label: "Worst day", value: fmt.pct(m.worstDay.ret, 2), note: m.worstDay.date ?? "", tone: tone(m.worstDay.ret) }
      : { label: "Worst cycle", value: m.worstCycle ? fmt.usd(m.worstCycle.pnl) : "–", note: m.worstCycle ? `opened ${m.worstCycle.open} · ${fmt.pct(m.worstCycle.pct)} of notional` : "", tone: tone(m.worstCycle?.pnl) },
    { label: "Liquidations", value: String(m.liquidations), note: res.stopped ? "the run stopped at the first one" : "none", tone: m.liquidations ? "bad" : "" },
    { label: "Sharpe (daily, ×√365)", value: m.sharpe == null ? "–" : fmt.num(m.sharpe), note: `volatility ${fmt.pct(m.vol)} a year` },
  ];
  const sk = p.skip ?? {};
  if (!isCarry && (sk.ivRise > 0 || sk.drop7 > 0 || sk.bigMove > 0 || sk.ivUnderRv > 0)) {
    const by = Object.entries(res.skipped?.byRule ?? {}).map(([k, n]) => `${n} ${SKIP_LABELS[k] ?? k}`).join(" · ");
    r.tiles.push({ label: "Opens skipped by the rules", value: String(res.skipped?.days ?? 0), note: by || "no day broke a rule" });
  }

  const eqPts = thin(res.equity.map((e) => ({ t: e.t, v: e.value })));
  const S0 = res.equity[0]?.S;
  const bhPts = S0 ? thin(res.equity.map((e) => ({ t: e.t, v: (res.capital * e.S) / S0 }))) : [];
  r.charts = [
    { title: "Income per month (cash basis)", note: "Premium in, settlement and fees out, plus funding. Faded bars are partial months.",
      spec: barChart({ rows: res.months.map((mo) => ({ label: mo.month, v: mo.income, muted: mo.partial })) }) },
    { title: "Equity", note: `Blue: the strategy, marked to the model each day. Grey: ${coin} bought and held with the same start money.`,
      spec: lineChart({ series: [{ points: bhPts, cls: "c-bench" }, { points: eqPts, cls: "c-main" }] }), legend: [["c-main", "Strategy"], ["c-bench", "Buy & hold"]] },
  ];

  const cols = [
    ["Month", (mo) => mo.month + (mo.partial ? " *" : "")],
    !isCarry && ["Premium in", (mo) => fmt.usd(mo.premium)],
    !isCarry && ["Settled / closed", (mo) => fmt.usd(mo.settlement)],
    ["Fees & costs", (mo) => fmt.usd(mo.fees)],
    isCarry && ["Funding", (mo) => fmt.usd(mo.funding)],
    ["Net income", (mo) => fmt.usd(mo.income)],
    ["Other P&L", (mo) => fmt.usd(mo.other)],
    ["Total P&L", (mo) => fmt.usd(mo.pnl)],
    ["Return", (mo) => fmt.pct(mo.ret, 2)],
    ["Equity at end", (mo) => fmt.usd(mo.endEquity)],
  ].filter(Boolean);
  r.tables = [{
    title: "Cashflow per month",
    note: `Net income = ${isCarry ? "funding − fees" : "premium − settlement − fees"} (cash basis). Other P&L = ${isCarry ? "the spot and perpetual legs (basis)" : res.strategy.id === "covered-call" || res.strategy.id === "wheel" ? "the coins' price move and open options marked to the model" : "open options marked to the model"}. * = partial month.`,
    columns: cols.map((c) => c[0]),
    rows: res.months.map((mo) => cols.map((c) => c[1](mo))),
    tones: res.months.map((mo) => cols.map((c) => (/income|P&L|Return/.test(c[0]) ? tone(c[0] === "Return" ? mo.ret : c[0] === "Net income" ? mo.income : c[0] === "Other P&L" ? mo.other : mo.pnl) : ""))),
  }];
  if (!isCarry && res.cycles.length) {
    const worst = res.cycles.filter((c) => c.pnl != null).sort((a, b) => a.pnl - b.pnl).slice(0, 10);
    r.tables.push({
      title: `Worst 10 of ${res.cycles.length} cycles`,
      note: "Each cycle: the options sold (and bought) on the open date, held to expiry.",
      columns: ["Opened", "Expiry", "Price → at expiry", "Strikes", "Size (coins)", "Premium", "Settled", "Fees", "P&L", "% of notional"],
      rows: worst.map((c) => [c.open, c.expiry + (c.note ? ` (${c.note})` : ""), `${fmt.px(c.S)} → ${fmt.px(c.sAtExpiry)}`,
        c.legs.map((l) => `${l.side < 0 ? "−" : "+"}${l.kind} ${fmt.px(l.K)}`).join(" "), fmt.num(c.qty, 3), fmt.usd(c.premium), fmt.usd(c.settlement), fmt.usd(c.fees), fmt.usd(c.pnl), fmt.pct(c.pnl / (c.qty * c.S), 2)]),
    });
  }
  if (sensitivity.length) {
    r.tables.push({
      title: "IV sensitivity (model risk)",
      note: `The same run with the ATM IV 5 % higher, and 5 % and 10 % lower. ${p.coin === "XAU" ? "The gold defaults come from one snapshot of Bybit's XAUT option board, not from trades" : "The defaults are calibrated to real Deribit trades"}, and a seller's own fills can come in below that: if the −5 % row turns a gain into a loss, the edge is too thin to trust.`,
      columns: ["IV vs model", "Avg income / month", "% of equity", "Total return", "Max drawdown", "Worst month", "Liquidations"],
      rows: sensitivity.map((s) => [s.factor === 1 ? "as modelled" : `${s.factor > 1 ? "+" : ""}${fmt.pct(s.factor - 1, 0)}`, fmt.usd(s.avgIncome), fmt.pct(s.avgIncomePct, 2), fmt.pct(s.totalReturn), fmt.pct(s.maxDD), fmt.pct(s.worstMonthRet), String(s.liquidations)]),
    });
  }
  r.events = summarizeEvents(res.events);
  r.assumptions = assumptions(p);
  r.data = { metrics: m, months: res.months, sensitivity, cycles: res.cycles.length, events: res.events };
  return r;
}

function summarizeEvents(events) {
  const out = [];
  const liq = events.filter((e) => e.type === "liquidation");
  for (const e of liq) out.push(`${e.date}: ${e.text}`);
  const counts = {};
  for (const e of events) if (e.type !== "liquidation") counts[e.type] = (counts[e.type] ?? 0) + 1;
  const names = { rebalance: "rebalances", skip: "skipped cycles (premium below the spread)", spot: "coin trades", open: "entries", close: "exits", nofund: "days without full funding data (counted as 0)" };
  for (const [k, n] of Object.entries(counts)) out.push(`${n} ${names[k] ?? k}`);
  const recent = events.filter((e) => e.type !== "liquidation").slice(-5);
  for (const e of recent) out.push(`${e.date}: ${e.text}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------

export function buildForwardReport({ coin, fwd }) {
  const p = fwd.params;
  const mc = fwd.mc;
  const r = header("forward", coin, p, {
    title: `${fwd.strategy.name} on ${coin}: forward simulation`,
    subtitle: `${mc.paths} paths × ${mc.horizonDays} days from ${fwd.start.date} (${coin} ${fmt.px(fwd.start.S)}, IV ${fmt.pct(fwd.start.iv, 0)}) · real days ${fwd.historyFrom} to ${fwd.historyTo} resampled in ${mc.block}-day blocks${mc.method === "aligned" ? " (same weekday, scaled to the path's IV)" : " (raw days)"} · seed ${mc.seed}`,
    period: { from: fwd.start.date, days: mc.horizonDays },
  });
  const mi = fwd.monthlyIncome;
  r.tiles = [
    { label: "Income per month (median)", value: fmt.usd(mi.p50), note: `5–95 %: ${fmt.usd(mi.p5)} to ${fmt.usd(mi.p95)}`, tone: tone(mi.p50) },
    { label: "Income per month, as % of equity", value: fmt.pct(fwd.monthlyIncomePct.p50, 2), note: `mean ${fmt.pct(fwd.monthlyIncomePct.mean, 2)}` },
    { label: `Return over ${mc.horizonDays} days (median)`, value: fmt.pct(fwd.totalReturn.p50), note: `5 %: ${fmt.pct(fwd.totalReturn.p5)} · 1 %: ${fmt.pct(fwd.totalReturn.p1)}`, tone: tone(fwd.totalReturn.p50) },
    { label: "Chance of a loss", value: fmt.pct(fwd.probLoss, 0), note: `over ${mc.horizonDays} days`, tone: fwd.probLoss > 0.25 ? "bad" : "" },
    { label: "Max drawdown (median path)", value: fmt.pct(fwd.maxDD.p50), note: `1 in 20 paths: ${fmt.pct(fwd.maxDD.p5)} or worse`, tone: "bad" },
    { label: "Worst month (median path)", value: fmt.pct(fwd.worstMonth.p50), note: `1 in 20 paths: ${fmt.pct(fwd.worstMonth.p5)} or worse`, tone: tone(fwd.worstMonth.p50) },
    { label: "Chance of a liquidation", value: fmt.pct(fwd.probLiquidation, 1), note: fwd.probLiquidation ? "paths that hit a margin call" : "no path hit one", tone: fwd.probLiquidation ? "bad" : "" },
  ];
  r.charts = [
    { title: "Equity: range of the simulated paths", note: "Dark band: middle half of the paths. Light band: 5 % to 95 %. Line: the median. Dashed: the start money.",
      spec: fanChart({ fan: fwd.fan.map((f) => ({ ...f, t: t0800(f.date) })), base: fwd.capital }) },
    { title: "Income per month ahead", note: "Bar: the median path's income that month. Line: 5 % to 95 % of paths. Faded: partial months.",
      spec: barChart({ rows: fwd.byMonth.map((b) => ({ label: b.label, v: b.p50, lo: b.p5, hi: b.p95, muted: b.partial })) }) },
  ];
  const q = (o, f) => ["p1", "p5", "p25", "p50", "p75", "p95"].filter((k) => k in o).map((k) => f(o[k]));
  r.tables = [{
    title: "Spread of outcomes",
    note: "Percentiles across paths: 5 % means 1 path in 20 did this badly or worse.",
    columns: ["", "1 %", "5 %", "25 %", "median", "75 %", "95 %"],
    rows: [
      ["Total return", ...q(fwd.totalReturn, (x) => fmt.pct(x))],
      ["Max drawdown", ...q(fwd.maxDD, (x) => fmt.pct(x))],
      ["Worst month", ...q(fwd.worstMonth, (x) => fmt.pct(x))],
      ["Income in a month", ...q(mi, (x) => fmt.usd(x))],
      ["Income in a month, % of equity", ...q(fwd.monthlyIncomePct, (x) => fmt.pct(x, 2))],
    ],
  }];
  r.assumptions = [
    ["Simulation", `Block bootstrap: each simulated day copies a real day's index return, IV change, funding, basis and intraday range, in blocks of ${mc.block} real days in a row (so calm and wild stretches and the link between price drops and IV spikes are kept). ${mc.method === "aligned"
      ? "Each block starts on a real day of the same UTC weekday as the simulated day it fills (weekends land on weekends), and each day's move and range are scaled by the path's IV ÷ that real day's IV, so a day keeps its \"move ÷ what the IV expected\" ratio, the edge an option seller lives on. "
      : "Raw days: each day's move is copied as it was, whatever the path's IV (this loses the link between the IV and the move that follows it, and so understates a seller's edge in calm stretches). "}IV is pulled back toward its long-run level by ${fmt.pct(mc.meanRev, 0)} of the gap per day and kept inside the history's range. The future is assumed to look like a reshuffle of the past.`],
    ...assumptions(p),
  ];
  r.events = [];
  r.data = { ...fwd, fan: thin(fwd.fan, 120) };
  return r;
}

// ---------------------------------------------------------------------------------------------------------

export function buildPerpReport({ coin, summary: s, now = null }) {
  const gold = coin === "XAU";
  const r = header("perp", coin, normalizeParams({ strategy: "funding-carry", coin }), {
    title: `${coin} perpetual: funding and basis`,
    subtitle: `${gold ? "Bybit PAXGUSDT (gold token)" : `Deribit ${coin}-PERPETUAL`}, daily funding ${s.from} to ${s.to}`,
    period: { from: s.from, to: s.to },
  });
  const t = s.trailing;
  const tile = (label, x) => ({ label, value: x ? fmt.pct(x.apr, 1) : "–", note: x ? `a year · ${fmt.pct(x.negShare, 0)} of days negative` : "", tone: tone(x?.apr) });
  r.tiles = [tile("Funding, last 7 days", t.d7), tile("Funding, last 30 days", t.d30), tile("Funding, last 90 days", t.d90), tile("Funding, last 365 days", t.d365),
    { label: "Basis now (perp vs index)", value: s.basisNow == null ? "–" : fmt.pct(s.basisNow, 3), note: "at the last 08:00 UTC" }];
  if (now) {
    r.tiles.push({ label: "Open interest now", value: fmt.usd(now.openInterestUsd), note: `24 h volume ${fmt.usd(now.volumeUsd)}` });
    r.tiles.push({ label: "Funding now (8 h rate)", value: fmt.pct(now.funding8h, 4), note: `≈ ${fmt.pct(now.funding8h * 3 * 365, 1)} a year` });
  }
  r.charts = [{ title: "Funding by month, as a yearly rate", note: "What a short perpetual was paid per year at each month's average funding.",
    spec: barChart({ rows: s.months.map((m) => ({ label: m.month, v: m.apr, muted: m.days < 25 })), aria: "Funding by month", yLabel: (v) => fmt.pct(v, 0) }) }];
  r.tables = [{
    title: "Funding and basis per month", note: `Basis = perpetual ${gold ? "mark " : ""}price / index − 1 at 08:00 UTC (the index from ${gold ? "Bybit's index candles" : "the hourly funding record"}), averaged over the month.`,
    columns: ["Month", "Funding (a year)", "Days negative", "Avg basis", "Days"],
    rows: [...s.months].reverse().map((m) => [m.month, fmt.pct(m.apr, 1), fmt.pct(m.negShare, 0), fmt.pct(m.basis, 3), String(m.days)]),
    newestFirst: true,
  }];
  r.assumptions = [["Data", gold
    ? "Bybit public API: the PAXGUSDT perpetual's 8-hour funding settlements summed per 24 h before 08:00 UTC; basis = its 08:00 UTC mark price against the 08:00 UTC PAXGUSDT index. Open interest is the current figure only."
    : "Deribit public API: hourly funding of the perpetual summed per 24 h before 08:00 UTC; basis = the perpetual's 08:00 UTC price against the 08:00 UTC index in the hourly funding record. Open interest is the current figure only: Deribit's public API has no open-interest history."]];
  r.events = [];
  r.data = { summary: s, now };
  return r;
}

// ---------------------------------------------------------------------------------------------------------
// The paper trade (lab-paper.json): the server's four Derive carry books, filled at real quotes every hour.

const HOUR = 3600000;
const SERIES_CLS = ["c-s1", "c-s2", "c-s3", "c-s4"];
const HOLDS = { spot: "spot held elsewhere + short Derive perp", synthetic: "short Derive perp + synthetic long" };
const utc = (t) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : "–");
const ago = (ms) => (ms < 2 * HOUR ? `${Math.max(0, Math.round(ms / 60000))} min ago` : ms < 48 * HOUR ? `${Math.round(ms / HOUR)} h ago` : `${Math.round(ms / (24 * HOUR))} days ago`);

function paperEvent(e) {
  switch (e.type) {
    case "opened": return `opened, capital ${fmt.usd(e.capital, 2)}${e.notional != null ? ` (notional ${fmt.usd(e.notional)})` : ""}`;
    case "synthetic": return `synthetic long at strike ${fmt.px(e.K)}, expiry ${utc(e.expiry).slice(0, 10)}${e.costOverForward != null ? ` (cost over the forward ${fmt.usd(e.costOverForward, 2)})` : ""}`;
    case "settled": return `${e.name ?? "an option"} settled at ${fmt.usd(e.value, 2)} a coin (Derive's index at the run)`;
    case "rebalance": return `rebalanced: collateral was ${fmt.pct(e.ratio, 0)} of the notional; size ${fmt.num(e.fromSize, 3)} → ${fmt.num(e.toSize, 3)}`;
    case "fundingFallback": return `no funding history from Derive: ${e.hours ?? "?"} h counted at the snapshot's rate`;
    case "liquidated": return `liquidated: Derive's maintenance check failed (surplus ${fmt.usd(e.mmSurplus)}); the book stops here`;
    case "marginCheckFailed": return "Derive's margin check did not answer this hour";
    case "error": return `an error${e.where ? ` (${e.where})` : ""}: this hour was skipped and the book kept as it was`;
    case "waiting": return `waiting: ${e.why ?? "no quote"}`;
    default: return e.type;
  }
}

export function buildPaperReport({ paper, now = Date.now() }) {
  const books = paper.books;
  const opened = books.map((b) => b.openedT).filter(Number.isFinite);
  const since = opened.length ? Math.min(...opened) : null;
  const age = now - paper.updated;
  const stat = (b) => {
    const pnl = b.equity != null && b.capital != null ? b.equity - b.capital : null;
    const ret = pnl != null && b.capital ? pnl / b.capital : null;
    const yr = ret != null && b.hours >= 24 ? (ret * 8760) / b.hours : null;
    return { pnl, ret, yr };
  };
  const r = {
    kind: "paper", coin: "BTC+ETH", strategy: null, params: null, generatedAt: new Date(now).toISOString(),
    title: "Paper trade: funding carry on Derive",
    subtitle: `${books.length} paper books${since ? ` since ${utc(since)} UTC` : ""} · updated ${utc(paper.updated)} UTC (${ago(age)}) · filled at Derive's real quotes every hour, real hourly funding`,
    period: { from: since ? utc(since).slice(0, 10) : null, to: utc(paper.updated).slice(0, 10) },
  };
  if (age > 2.5 * HOUR) r.warning = `The paper trade was last updated ${ago(age)}: the hourly job on the server may have stopped.`;

  r.tiles = books.map((b) => {
    const s = stat(b);
    if (b.openedT == null) return { label: `${b.id} · ${b.kind === "spot" ? "spot + short perp" : "synthetic + short perp"}`, value: "–", note: "waiting: not opened yet" };
    return {
      label: `${b.id} · ${b.kind === "spot" ? "spot + short perp" : "synthetic + short perp"}`,
      value: fmt.usd(s.pnl, 2),
      note: `${fmt.pct(s.ret, 2)} on ${fmt.usd(b.capital)}${s.yr != null ? ` · ${fmt.pct(s.yr, 1)} a year` : " · a year from 24 h on"}${b.status === "liquidated" ? " · LIQUIDATED" : ""}`,
      tone: b.status === "liquidated" ? "bad" : tone(s.pnl),
    };
  });
  const byCoin = {};
  for (const b of books) if (b.fundingNow != null && !(b.coin in byCoin)) byCoin[b.coin] = b.fundingNow * 8760;
  const coins = Object.keys(byCoin);
  if (coins.length) r.tiles.push({ label: "Derive funding now (a year)", value: coins.map((c) => `${c} ${fmt.pct(byCoin[c], 1)}`).join(" · "), note: "what a short perp is paid at this hour's rate" });
  const supply = books.find((b) => b.supplyApy != null)?.supplyApy;
  if (supply != null) r.tiles.push({ label: "USDC supply rate on Derive", value: fmt.pct(supply, 2), note: "earned on the collateral (PRIME)" });

  const lines = (f) => books.map((b, i) => ({
    cls: SERIES_CLS[i % SERIES_CLS.length],
    points: thin((paper.series?.[b.id] ?? []).map((p) => ({ t: p[0], v: f(b, p) })).filter((p) => Number.isFinite(p.v)), 600),
  }));
  const legend = books.map((b, i) => [SERIES_CLS[i % SERIES_CLS.length], b.id]);
  r.charts = [
    { title: "Return since open", note: "Equity (everything at Derive's marks) against each book's capital, hour by hour. The synthetic books start lower: the option spreads are paid on the way in.",
      spec: lineChart({ series: lines((b, p) => (b.capital ? (p[1] - b.capital) / b.capital : NaN)), yLabel: (v) => fmt.pct(v, 2), aria: "Return since open, by book" }), legend },
    { title: "Funding and interest collected", note: "The income the carry is for: funding paid to the short perp plus the interest on the collateral, summed since the open (fees not taken off).",
      spec: lineChart({ series: lines((b, p) => p[2] + p[3]), yLabel: (v) => fmt.usd(v, 2), aria: "Funding and interest collected, by book" }), legend },
  ];

  r.tables = [{
    title: "Books now",
    note: "Equity marks everything at Derive's marks; close-now value is what closing everything at the bid / ask would leave after fees. Margin surplus is Derive's own check (initial / maintenance): below 0 maintenance = liquidated. \"A year\" is simple (return × 8,760 ÷ hours), from 24 hours on.",
    columns: ["Book", "Holds", "Opened (UTC)", "Hours", "Capital", "Equity", "P&L", "Return", "A year", "Funding", "Interest", "Fees", "Close-now value", "Margin surplus (IM / MM)", "Status"],
    rows: books.map((b) => {
      const s = stat(b);
      return [b.id, HOLDS[b.kind] ?? b.kind, utc(b.openedT), b.hours == null ? "–" : fmt.num(b.hours, 0), fmt.usd(b.capital, 2), fmt.usd(b.equity, 2), fmt.usd(s.pnl, 2),
        fmt.pct(s.ret, 3), fmt.pct(s.yr, 1), fmt.usd(b.funding, 2), fmt.usd(b.interest, 2), fmt.usd(b.fees, 2), fmt.usd(b.closeValue, 2),
        `${fmt.usd(b.imSurplus)} / ${fmt.usd(b.mmSurplus)}`, b.status];
    }),
    tones: books.map((b) => { const s = stat(b); return ["", "", "", "", "", "", tone(s.pnl), tone(s.ret), tone(s.yr), tone(b.funding), "", "", "", tone(b.mmSurplus != null && b.mmSurplus < 0 ? -1 : 0), b.status === "liquidated" ? "bad" : ""]; }),
  }, {
    title: "Positions",
    note: "Size 0.1 BTC or 2 ETH a book. Perp negative = short. The synthetic's options are Derive's own (call bought, put sold, same strike and expiry).",
    columns: ["Book", "Perp", "Spot", "Options", "Funding now (a year)"],
    rows: books.map((b) => [b.id, fmt.num(b.perpQty, 3), b.kind === "spot" ? fmt.num(b.spotQty, 3) : "–", b.options?.length ? b.options.join(", ") : "–", fmt.pct(b.fundingNow == null ? null : b.fundingNow * 8760, 1)]),
  }];
  r.events = [...paper.events].sort((a, b) => b.t - a.t).map((e) => `${utc(e.t)} UTC · ${e.book === "-" ? "all books" : e.book}: ${paperEvent(e)}`);
  r.assumptions = [
    ["Paper only", "No account, no key, no orders. Every fill is the top of Derive's order book in the server's hourly snapshot, with Derive's fees (perp 0.03 % + $0.01; options 0.03 % of the index, at most 12.5 % of the price, + $0.50). Spot is bought elsewhere at Derive's index + 0.1 %."],
    ["Funding", "Derive's real hourly funding history on the short perp; an hour Derive publishes late is counted the next hour. When the history does not answer, the snapshot's rate is used (shown in the events)."],
    ["Collateral", "USDC on Derive, earning Derive's USDC supply rate. Spot books: 50 % of the notional, put back to 50 % when it leaves 25–100 %. Synthetic books: 25 %."],
    ["Synthetic long", "Shortest expiry with at least 10 days left; the strike within ±10 % of the forward whose call-minus-put costs least over it. Rolled 26 hours before expiry (closed at the bid / ask, reopened). A missed roll settles at Derive's index, not the exact settlement price."],
    ["Margin", "Derive's own margin check every hour (public get_margin on simulated positions: standard margin for the spot books, portfolio margin for the synthetic ones). A maintenance surplus below 0 marks the book liquidated and stops it."],
    ["Not modelled", "Depth beyond the top of the book (bigger trades are flagged in the server's ledger), exchange and smart-contract risk, deposit and withdrawal costs, taxes. A few weeks of hours say little about a year."],
  ];
  r.data = paper;
  return r;
}

// ---------------------------------------------------------------------------------------------------------
// Files.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

export function svgString(spec) {
  const els = spec.els.map((e) => {
    const attrs = Object.entries(e.attrs).map(([k, v]) => ` ${esc(k)}="${esc(typeof v === "number" ? +v.toFixed(2) : v)}"`).join("");
    const inner = (e.title ? `<title>${esc(e.title)}</title>` : "") + esc(e.text ?? "");
    return `<${e.tag}${attrs}>${inner}</${e.tag}>`;
  }).join("");
  return `<svg viewBox="0 0 ${spec.width} ${spec.height}" role="img" aria-label="${esc(spec.aria)}">${els}</svg>`;
}

const CSS = `
:root{--bg:#f4f5f7;--panel:#fff;--border:#e3e6ea;--text:#111418;--muted:#6b7280;--primary:#1f6feb;--good:#15803d;--bad:#b91c1c;--grid:#eceef1;--zero:#9aa1aa;--bench:#9aa1aa;--band1:rgb(31 111 235/.12);--band2:rgb(31 111 235/.24)}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--panel:#161a20;--border:#262b33;--text:#e6e8eb;--muted:#9aa3ae;--primary:#60a5fa;--good:#22c55e;--bad:#ef4444;--grid:#20252d;--zero:#5b6470;--bench:#5b6470;--band1:rgb(96 165 250/.14);--band2:rgb(96 165 250/.28)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 40px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 6px}.sub,.note{color:var(--muted);font-size:13px;margin:0 0 10px}
.panel{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px;margin:14px 0;overflow-x:auto}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin:16px 0}.tile{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px}
.tile .l{color:var(--muted);font-size:12px}.tile .v{font:600 20px ui-monospace,Menlo,Consolas,monospace}.tile .n{color:var(--muted);font-size:12px}.good{color:var(--good)}.bad{color:var(--bad)}
table{border-collapse:collapse;width:100%;font-size:12.5px}th,td{padding:5px 8px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}th:first-child,td:first-child{text-align:left}th{color:var(--muted);font-weight:600}
td{font-family:ui-monospace,Menlo,Consolas,monospace}svg{width:100%;height:auto;display:block}.c-grid{stroke:var(--grid)}.c-zero{stroke:var(--zero)}.c-tick{fill:var(--muted);font-size:11px}
.c-line{stroke-width:1.8}.c-main{stroke:var(--primary)}.c-bench{stroke:var(--bench)}.c-pos{fill:var(--good)}.c-neg{fill:var(--bad)}.c-muted{opacity:.45}.c-whisker{stroke:var(--text);opacity:.55}
.c-band-outer{fill:var(--band1)}.c-band-inner{fill:var(--band2)}.c-base{stroke:var(--muted);stroke-dasharray:4 4}dl{margin:0}dt{font-weight:600;margin-top:8px}dd{margin:2px 0 0;color:var(--muted)}ul{margin:0;padding-left:18px}
.legend{display:flex;gap:14px;font-size:12px;color:var(--muted);margin-bottom:4px}.legend i{display:inline-block;width:14px;height:3px;vertical-align:middle;margin-right:5px;background:var(--primary)}.legend i.c-bench{background:var(--bench)}
.c-s1{stroke:var(--primary)}.c-s2{stroke:#c2410c}.c-s3{stroke:#0f766e}.c-s4{stroke:#7c3aed}.legend i.c-s2{background:#c2410c}.legend i.c-s3{background:#0f766e}.legend i.c-s4{background:#7c3aed}
`;

export function renderHtml(r) {
  const tiles = r.tiles.map((t) => `<div class="tile"><div class="l">${esc(t.label)}</div><div class="v ${esc(t.tone ?? "")}">${esc(t.value)}</div><div class="n">${esc(t.note ?? "")}</div></div>`).join("");
  const charts = r.charts.map((c) => `<section class="panel"><h2>${esc(c.title)}</h2>${c.note ? `<p class="note">${esc(c.note)}</p>` : ""}${c.legend ? `<div class="legend">${c.legend.map(([cls, l]) => `<span><i class="${esc(cls)}"></i>${esc(l)}</span>`).join("")}</div>` : ""}${svgString(c.spec)}</section>`).join("");
  const tables = r.tables.map((t) => `<section class="panel"><h2>${esc(t.title)}</h2>${t.note ? `<p class="note">${esc(t.note)}</p>` : ""}<table><thead><tr>${t.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${t.rows.map((row, i) => `<tr>${row.map((v, j) => `<td class="${esc(t.tones?.[i]?.[j] ?? "")}">${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></section>`).join("");
  const events = r.events?.length ? `<section class="panel"><h2>Events</h2><ul>${r.events.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></section>` : "";
  const assume = `<section class="panel"><h2>Assumptions</h2><dl>${r.assumptions.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></section>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(r.title)}</title><style>${CSS}</style></head><body><main><h1>${esc(r.title)}</h1><p class="sub">${esc(r.subtitle)}</p>${r.strategy && r.kind !== "perp" ? `<p class="sub">${esc(r.strategy.blurb)}</p>` : ""}<div class="tiles">${tiles}</div>${charts}${tables}${events}${assume}<p class="note">Made by the Strategy Lab on ${esc(r.generatedAt.slice(0, 16).replace("T", " "))} UTC. Paper research only: no orders, not financial advice.</p></main></body></html>`;
}

const mdCell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderMarkdown(r, { maxRows = 40 } = {}) {
  const out = [`# ${r.title}`, "", r.subtitle, ""];
  if (r.strategy && r.kind !== "perp") out.push(r.strategy.blurb, "");
  for (const t of r.tiles) out.push(`- **${t.label}:** ${t.value}${t.note ? ` (${t.note})` : ""}`);
  for (const t of r.tables) {
    out.push("", `## ${t.title}`, "");
    if (t.note) out.push(t.note, "");
    // Keep the most recent rows: the tail, or the head of a table listed newest first.
    const cut = t.rows.length > maxRows;
    const rows = !cut ? t.rows : t.newestFirst ? t.rows.slice(0, maxRows) : t.rows.slice(-maxRows);
    if (cut) out.push(`(latest ${maxRows} of ${t.rows.length} rows; the HTML and JSON files have all of them)`, "");
    out.push(`| ${t.columns.map(mdCell).join(" | ")} |`, `|${t.columns.map(() => " --- ").join("|")}|`);
    for (const row of rows) out.push(`| ${row.map(mdCell).join(" | ")} |`);
  }
  if (r.events?.length) { out.push("", "## Events", ""); for (const e of r.events) out.push(`- ${e}`); }
  out.push("", "## Assumptions", "");
  for (const [k, v] of r.assumptions) out.push(`- **${k}:** ${v}`);
  out.push("", `_Strategy Lab, ${r.generatedAt.slice(0, 16).replace("T", " ")} UTC. Paper research only: no orders, not financial advice._`, "");
  return out.join("\n");
}
