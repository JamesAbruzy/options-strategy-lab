// Greeks Calculator page: one option, or the trade saved in the Builder, measured against price, IV and time.
// Live inputs from the same feeds as the Builder (Deribit for BTC and ETH, Bybit's XAUT options for gold); every
// input can be typed over. Shows first- and second-order Greeks, a chart of one Greek across prices (today and a
// later date) and a what-if table of the change in value for price moves × IV moves.
import { optionGreeksFull, tradeGreeks, scenarioGrid, niceTicks, decodeState } from "./options.js";
import { loadMarket, atmIv, COINS, ASSETS } from "./markets.js";

const REFRESH_MS = 30_000;
const STORE_KEY = "opt-greeks-v1";
const BUILDER_KEY = "opt-builder-v1"; // the Builder keeps its trade here (same site, same browser)
const SVG = "http://www.w3.org/2000/svg";
const DAY = 86_400_000;

// The what-if table's rows (futures price moves) and columns (IV moves, in points). Gold moves less.
const MOVES = { BTC: [-0.2, -0.1, -0.05, -0.02, 0, 0.02, 0.05, 0.1, 0.2], XAU: [-0.05, -0.03, -0.02, -0.01, 0, 0.01, 0.02, 0.03, 0.05] };
const IV_SHIFTS = { BTC: [-10, -5, 0, 5, 10], XAU: [-4, -2, 0, 2, 4] };
const movesFor = (c) => MOVES[c] || MOVES.BTC;
const shiftsFor = (c) => IV_SHIFTS[c] || IV_SHIFTS.BTC;

const METRICS = [
  { id: "pnl", label: "Value change" },
  { id: "delta", label: "Delta" },
  { id: "gamma", label: "Gamma" },
  { id: "theta", label: "Theta" },
  { id: "vega", label: "Vega" },
];

const $ = (id) => document.getElementById(id);

// ---------- tiny DOM helpers (text only, never HTML strings) ----------

function fill(node, attrs, kids) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid instanceof Node ? kid : String(kid));
  return node;
}
const el = (tag, attrs, ...kids) => fill(document.createElement(tag), attrs, kids);
const sv = (tag, attrs, ...kids) => fill(document.createElementNS(SVG, tag), attrs, kids);

// ---------- formatting ----------

function fmtMoney(x, sign = false) {
  if (!Number.isFinite(x)) return "—";
  const a = Math.abs(x) < 0.005 ? 0 : Math.abs(x);
  const d = a >= 100 ? 0 : 2;
  const s = a.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${x < 0 && a > 0 ? "−" : sign && x > 0 && a > 0 ? "+" : ""}$${s}`;
}
// Money that can be tiny (vomma, far-from-the-money vega): more decimals below $1 so it doesn't read $0.00.
function fmtMoneyFine(x, sign = false) {
  const a = Math.abs(x);
  if (!Number.isFinite(x) || a >= 1 || a < 1e-6) return fmtMoney(x, sign);
  const d = Math.min(6, Math.ceil(-Math.log10(a)) + 2);
  return `${x < 0 ? "−" : sign ? "+" : ""}$${a.toFixed(d)}`;
}
const fmtPrice = (x) => "$" + x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 0 : 2 });
const fmtPlain = (x) => (x == null ? "–" : x.toLocaleString("en-US", { maximumFractionDigits: x >= 100 ? 0 : 2 }));
function fmtCompact(x) {
  const a = Math.abs(x);
  const s = a >= 1e6 ? `${+(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${+(a / 1e3).toFixed(1)}k` : a >= 1000 ? `${+(a / 1e3).toFixed(2)}k` : `${+a.toPrecision(3)}`;
  return `${x < 0 && a > 0 ? "−" : ""}${s}`;
}
// A signed number with enough decimals to show it (small second-order Greeks need more).
function fmtNum(x, dp = 3) {
  if (!Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  const d = a === 0 ? dp : Math.max(dp, Math.min(6, Math.ceil(-Math.log10(a)) + 1));
  const s = a.toFixed(d);
  return `${x < 0 && +s !== 0 ? "−" : x > 0 && +s !== 0 ? "+" : ""}${s}`;
}
const fmtPct = (m) => `${m > 0 ? "+" : m < 0 ? "−" : ""}${+(Math.abs(m) * 100).toFixed(1)}%`;
const fmtDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const fmtDays = (d) => (d < 1 ? `${Math.max(0, +(d * 24).toFixed(1))} h` : `${+d.toFixed(1)} day${+d.toFixed(1) === 1 ? "" : "s"}`);

// ---------- state ----------

const state = {
  mode: "one", // "one" option or the Builder's "trade"
  coin: "BTC",
  expiry: null,
  kind: "C",
  side: 1,
  strike: null,
  qty: 1,
  fwd: null, // a typed futures price, or null = live
  iv: null, // a typed IV (one option), or null = live
  days: null, // typed days left, or null = live
  ahead: 0, // look ahead: 0 = today .. 1 = expiry
  metric: "pnl",
  zoom: 1,
};
const markets = {};
let loadErr = null;
let notice = null;
let pending = null;
let trade = null; // the Builder's trade: { c, e, b, l: [...] } (decodeState), or null
let chartModel = null;

const market = () => markets[state.coin] || null;
const asset = () => ASSETS[state.coin];
const expiryObj = () => {
  const m = market();
  return m ? m.expiries.find((e) => e.code === state.expiry) || null : null;
};
const defaultExpiry = (m) => m.expiries.find((e) => e.expiry - Date.now() >= 6 * DAY) || m.expiries[m.expiries.length - 1];
const nearestStrike = (exp, x) => exp.strikes.reduce((b, k) => (Math.abs(k - x) < Math.abs(b - x) ? k : b), exp.strikes[0]);
const validNum = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

// ---------- the Builder's trade ----------

function readTrade() {
  try {
    const saved = JSON.parse(localStorage.getItem(BUILDER_KEY) || "null");
    return saved && typeof saved.s === "string" ? decodeState(saved.s) : null;
  } catch {
    return null;
  }
}

// ---------- inputs: live values, typed values, the legs they make ----------

function liveIv(exp, kind, strike) {
  const row = exp.rows.get(`${kind}:${strike}`);
  return row && row.iv > 0 ? row.iv : atmIv(exp);
}
const liveDays = (exp) => Math.max(0, (exp.expiry - Date.now()) / DAY);

// Everything the results need, or { why } when they can't be worked out yet.
function inputs() {
  const m = market();
  if (!m) return { why: loadErr ? "Live prices could not be loaded." : `Loading live prices from ${asset().source}…` };
  if (state.mode === "trade") {
    if (!trade) return { why: "No trade saved in the Builder yet. Build one there, then come back: it shows up here by itself." };
    if (!trade.l.length) return { why: "The trade saved in the Builder has no legs yet." };
    if (trade.c !== state.coin) return { why: "Loading your trade…" };
  }
  const exp = expiryObj();
  if (!exp) {
    if (state.mode === "trade") return { why: `Your Builder trade's expiry (${trade.e}) has ended. Open the Builder to move it to a live expiry.` };
    return { why: "Pick an expiry." };
  }
  const F = state.fwd ?? exp.F;
  const days = state.days ?? liveDays(exp);
  const T = days / 365;
  const basis = exp.F > 0 ? m.spot / exp.F : 1; // coin price / futures price, kept when F is typed over
  let legs;
  if (state.mode === "trade") {
    legs = trade.l.map((l) => (l.k === "U"
      ? { kind: "U", side: l.s, qty: l.q, entry: l.en }
      : { kind: l.k, side: l.s, qty: l.q, strike: l.x, premium: l.p, iv: l.vm === 1 ? l.iv : liveIv(exp, l.k, l.x) }));
  } else {
    const iv = state.iv ?? liveIv(exp, state.kind, state.strike);
    const premium = optionGreeksFull(state.kind, F, state.strike, T, iv / 100).price;
    legs = [{ kind: state.kind, side: state.side, qty: state.qty, strike: state.strike, premium, iv }];
  }
  return { m, exp, F, days, T, basis, legs };
}

// ---------- data ----------

async function refresh() {
  const coin = state.coin;
  if (pending) pending.abort();
  const ctrl = new AbortController();
  pending = ctrl;
  renderStatus();
  try {
    const m = await loadMarket(coin, ctrl.signal);
    if (ctrl.signal.aborted || coin !== state.coin) return;
    markets[coin] = m;
    loadErr = null;
    settleContract();
    renderAfterRefresh();
  } catch (err) {
    if (ctrl.signal.aborted) return;
    loadErr = (err && err.message) || "network error";
    renderStatus();
    renderBanner();
    renderResults();
  } finally {
    if (pending === ctrl) pending = null;
  }
}

// After new prices, a coin switch or a mode switch: the expiry and strike must be ones the market lists.
function settleContract() {
  const m = market();
  if (!m) return;
  if (state.mode === "trade") {
    if (trade) state.expiry = trade.e;
    return;
  }
  if (!m.expiries.some((e) => e.code === state.expiry)) {
    if (state.expiry) notice = `The ${state.expiry} expiry has ended. Moved to ${fmtDate(defaultExpiry(m).expiry)}.`;
    state.expiry = defaultExpiry(m).code;
    state.fwd = null;
    state.days = null;
  }
  const exp = expiryObj();
  if (!exp.strikes.includes(state.strike)) {
    state.strike = nearestStrike(exp, state.strike ?? exp.F);
    state.iv = null;
  }
}

function switchCoin(coin) {
  if (coin === state.coin || !COINS.includes(coin) || state.mode === "trade") return;
  state.coin = coin;
  state.expiry = null;
  state.strike = null;
  state.fwd = state.iv = state.days = null;
  state.zoom = 1;
  notice = null;
  settleContract();
  renderAll();
  refresh();
}

function setMode(mode) {
  if (mode !== "one" && mode !== "trade") return;
  state.mode = mode;
  state.fwd = state.iv = state.days = null;
  state.zoom = 1;
  notice = null;
  if (mode === "trade") {
    trade = readTrade();
    if (trade && trade.c !== state.coin) {
      state.coin = trade.c;
      state.expiry = trade.e;
      state.strike = null; // the old asset's strike means nothing on this one
      renderAll();
      refresh();
      return;
    }
  } else {
    state.expiry = null; // pick a default expiry for the coin again
  }
  settleContract();
  renderAll();
}

// ---------- rendering ----------

function renderStatus() {
  const m = market();
  $("spotName").textContent = asset().label;
  $("spotPrice").textContent = m ? fmtPrice(m.spot) : "…";
  $("live").classList.toggle("ok", !!m && !loadErr);
  $("live").classList.toggle("bad", !!loadErr);
  const ago = m ? Math.max(0, Math.round((Date.now() - m.time) / 1000)) : 0;
  const agoText = ago < 60 ? `${ago} s ago` : `${Math.round(ago / 60)} min ago`;
  $("liveText").textContent = loadErr ? (m ? `offline · prices from ${agoText}` : "offline") : m ? `live · ${agoText}` : "connecting";
}

function renderBanner() {
  $("banner").hidden = !loadErr && !notice;
  $("bannerText").textContent = loadErr ? `Could not reach ${asset().source} (${loadErr}).${market() ? " Showing the last prices." : ""}` : notice || "";
  $("retryBtn").hidden = !loadErr;
  $("dismissBtn").hidden = !!loadErr || !notice;
}

function renderCoins() {
  const lock = state.mode === "trade";
  $("coins").replaceChildren(...COINS.map((c) => el("button", {
    type: "button", role: "radio", "aria-checked": String(c === state.coin), disabled: lock && c !== state.coin,
    title: lock && c !== state.coin ? `Your Builder trade is in ${asset().label}` : c === "XAU" ? "Gold, from Bybit's XAUT options" : null,
    onclick: () => switchCoin(c),
  }, ASSETS[c].label)));
  $("qtyUnit").textContent = `(${asset().unit})`;
}

function renderSegs() {
  for (const b of $("mode").querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.mode === state.mode));
  for (const b of $("kind").querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.kind === state.kind));
  for (const b of $("side").querySelectorAll("button")) b.setAttribute("aria-checked", String(Number(b.dataset.side) === state.side));
  $("oneInputs").hidden = state.mode !== "one";
  $("tradeInputs").hidden = state.mode !== "trade";
  $("ivField").hidden = state.mode !== "one";
  $("metric").replaceChildren(...METRICS.map((x) => el("button", {
    type: "button", class: "chip", role: "radio", "aria-checked": String(x.id === state.metric),
    onclick: () => { state.metric = x.id; renderSegs(); renderChart(inputs()); persist(); },
  }, x.label)));
}

// The option's pickers (one option) or the trade's legs (my trade).
function renderPickers() {
  const m = market();
  const exp = expiryObj();
  const busy = (id) => document.activeElement && document.activeElement.id === id;
  if (!busy("expiry")) {
    const sel = $("expiry");
    if (m) {
      sel.disabled = false;
      sel.replaceChildren(...m.expiries.map((e) => el("option", { value: e.code }, `${fmtDate(e.expiry)} · ${fmtDays(liveDays(e))}`)));
      sel.value = state.expiry || "";
    } else {
      sel.replaceChildren(el("option", null, "Loading…"));
      sel.disabled = true;
    }
  }
  if (!busy("strike")) {
    const sel = $("strike");
    if (exp) {
      sel.disabled = false;
      sel.replaceChildren(...exp.strikes.map((k) => el("option", { value: String(k) }, fmtPrice(k))));
      sel.value = String(state.strike);
    } else {
      sel.replaceChildren(el("option", null, "…"));
      sel.disabled = true;
    }
  }
  if (!busy("qty")) $("qty").value = String(state.qty);
  const row = exp ? exp.rows.get(`${state.kind}:${state.strike}`) : null;
  $("quote").textContent = row
    ? `${row.name} · bid ${fmtPlain(row.bid)} · mark ${fmtPlain(row.mark)} · ask ${fmtPlain(row.ask)} · IV ${row.iv > 0 ? row.iv.toFixed(1) + "%" : "–"}`
    : exp ? "No live quote for this contract." : "";

  // My trade: the legs, read only.
  const box = $("tradeLegs");
  if (state.mode === "trade") {
    if (!trade || !trade.l.length) box.replaceChildren(el("p", { class: "g-quote" }, "No trade saved in the Builder yet."));
    else {
      box.replaceChildren(el("p", { class: "g-quote" }, `${ASSETS[trade.c].label} · ${exp ? fmtDate(exp.expiry) : trade.e}`),
        ...trade.l.map((l) => el("div", { class: `g-leg ${l.s > 0 ? "long" : "short"}` },
          el("b", null, l.s > 0 ? "Buy" : "Sell"), ` ${+l.q.toFixed(3)} `,
          l.k === "U" ? `${ASSETS[trade.c].add} from ${fmtPrice(l.en)}` : `${l.k === "C" ? "call" : "put"} ${fmtPrice(l.x)} at ${fmtPlain(l.p)}`)));
    }
  }
}

// The typed-or-live inputs. A field the user is typing in is left alone.
function renderInputs() {
  const exp = expiryObj();
  const a = document.activeElement;
  const put = (id, typed, live, dp) => {
    const box = $(id);
    $(`${id}Reset`).hidden = typed == null;
    box.closest(".price-cell").classList.toggle("edited", typed != null);
    if (a === box) return;
    box.disabled = !exp;
    box.value = !exp ? "" : String(+(typed ?? live).toFixed(dp));
  };
  put("fwd", state.fwd, exp ? exp.F : 0, 2);
  put("iv", state.iv, exp ? liveIv(exp, state.kind, state.strike) : 0, 2);
  put("days", state.days, exp ? liveDays(exp) : 0, 2);
  $("fLabel").textContent = exp ? `Futures price $ · ${fmtDay(exp.expiry)}` : "Futures price $";
}

function renderAhead(c) {
  const r = $("ahead");
  r.value = String(Math.round(state.ahead * 1000));
  r.disabled = !c || !!c.why;
  let label = "Today";
  if (c && !c.why) {
    const d = state.ahead * c.days;
    label = state.ahead >= 0.999 ? "At expiry" : d > 0 ? `In ${fmtDays(d)} · ${fmtDay(Date.now() + d * DAY)}` : "Today";
  }
  $("aheadLabel").textContent = label;
  $("laterLabel").textContent = label === "Today" ? "Later (move the slider)" : label;
}
const aheadDays = (c) => state.ahead * c.days;

function renderSummary(c, g) {
  const box = $("summary");
  box.replaceChildren();
  if (c.why) { box.textContent = c.why; return; }
  const a = asset();
  const b = (t, cls) => el("b", cls ? { class: cls } : null, t);
  const when = `${fmtDay(c.exp.expiry)} (${fmtDays(c.days)} left)`;
  if (state.mode === "one") {
    const leg = c.legs[0];
    const row = c.exp.rows.get(`${leg.kind}:${leg.strike}`);
    const per = leg.premium;
    box.append(
      `${leg.side > 0 ? "Buy" : "Sell"} ${+leg.qty.toFixed(3)} ${a.unit} of the `, b(fmtPrice(leg.strike)), ` ${leg.kind === "C" ? "call" : "put"}, ${when}: model value `,
      b(fmtMoney(per)), ` per ${a.unit}`,
      ...(row && row.mark > 0 ? [" (market mark ", b(fmtMoney(row.mark)), ")"] : []),
      `, so the position is worth `, b(fmtMoney(leg.side * leg.qty * per, true)), ` at a futures price of ${fmtPrice(c.F)} and IV ${+leg.iv.toFixed(1)}%.`,
    );
  } else {
    const opt = c.legs.filter((l) => l.kind !== "U").length;
    box.append(`Your Builder trade: ${c.legs.length} leg${c.legs.length > 1 ? "s" : ""}${opt < c.legs.length ? " (with the coin)" : ""}, ${when}. `,
      "Value now against the leg prices the Builder last saved: ", b(fmtMoney(g.pnl, true), g.pnl > 0.005 ? "up" : g.pnl < -0.005 ? "down" : null),
      ` at a futures price of ${fmtPrice(c.F)}.`);
  }
}

// Each Greek for the whole position, with what it means in money or in the asset.
function renderCards(c, g) {
  const first = $("first");
  const second = $("second");
  if (c.why) {
    first.replaceChildren();
    second.replaceChildren();
    return;
  }
  const a = asset();
  const step = a.gammaStep;
  const stepText = `$${step.toLocaleString("en-US")}`;
  const card = (name, th, value, help, title, cls) => el("div", { class: `panel g-card${cls ? " " + cls : ""}`, title },
    el("div", { class: "g-name" }, name, th ? el("span", { class: "th" }, th) : null),
    el("div", { class: "g-val" }, value),
    el("div", { class: "g-help" }, help));
  first.replaceChildren(
    card("Delta", "ทิศทาง", `${fmtNum(g.delta)} ${a.unit}`, `Moves like holding ${fmtNum(g.delta)} ${a.unit}: about ${fmtMoney(g.delta * step, true)} if ${a.name} rises ${stepText}.`, "Delta: value change per $1 rise in the futures price"),
    card("Gamma", "ความเร่งของเดลต้า", `${fmtNum(g.gamma * step)} ${a.unit}`, `How much delta changes if ${a.name} rises ${stepText}.`, "Gamma: change in delta per $1, shown per the move named"),
    card("Theta", "ค่าเวลา", `${fmtMoney(g.theta, true)} / day`, g.theta < 0 ? "Value lost each day as time passes, if nothing else moves." : "Value gained each day as time passes, if nothing else moves.", "Theta: value change per calendar day"),
    card("Vega", "ความผันผวน", fmtMoneyFine(g.vega, true), "Value change if IV rises 1 point (for example 50% → 51%).", "Vega: value change per 1 point of implied volatility"),
  );
  second.replaceChildren(
    card("Vanna", "เดลต้าตาม IV", `${fmtNum(g.vanna, 4)} ${a.unit}`, "How much delta changes if IV rises 1 point.", "Vanna: change in delta per 1 point of IV", "small"),
    card("Charm", "เดลต้าตามเวลา", `${fmtNum(g.charm, 4)} ${a.unit} / day`, "How much delta changes each day as time passes.", "Charm: change in delta per calendar day", "small"),
    card("Vomma", "เวก้าตาม IV", fmtMoneyFine(g.vomma, true), "How much vega changes if IV rises 1 point.", "Vomma (volga): change in vega per 1 point of IV", "small"),
  );
}

// The what-if table: value change from now for price moves (rows) × IV moves (columns), on the look-ahead date.
function renderGrid(c) {
  const table = $("grid");
  if (c.why) {
    table.replaceChildren();
    $("gridNote").textContent = "";
    return;
  }
  const at = { F: c.F, spot: c.F * c.basis, T: c.T };
  const days = aheadDays(c);
  const moves = movesFor(state.coin);
  const shifts = shiftsFor(state.coin);
  const base = scenarioGrid(c.legs, at, [0], [0], 0).rows[0].cells[0];
  const g = scenarioGrid(c.legs, at, moves, shifts, days);
  $("gridNote").textContent = `· change in value from now${days > 0 ? `, ${state.ahead >= 0.999 ? "at expiry" : `in ${fmtDays(days)}`}` : ", today"}`;
  const head = el("thead", null, el("tr", null,
    el("th", { scope: "col", class: "row-h" }, `${asset().name} futures`),
    ...shifts.map((v) => el("th", { scope: "col", class: v === 0 ? "now" : null }, v === 0 ? "IV now" : `IV ${v > 0 ? "+" : "−"}${Math.abs(v)}`))));
  const body = el("tbody", null, ...g.rows.map((r) => el("tr", { class: r.move === 0 ? "now" : null },
    el("th", { scope: "row", class: "row-h" }, el("span", { class: "mv" }, r.move === 0 ? "no move" : fmtPct(r.move)), el("span", { class: "px" }, fmtPrice(r.S))),
    ...r.cells.map((v, i) => {
      const d = v - base;
      const cls = `${d > 0.005 ? "up" : d < -0.005 ? "down" : ""}${r.move === 0 && shifts[i] === 0 ? " center" : ""}`;
      return el("td", { class: cls.trim() || null }, fmtMoney(d, true));
    }))));
  table.setAttribute("aria-label", "Change in value for futures price moves (rows) and IV moves (columns)");
  table.replaceChildren(head, body);
}

// ---------- chart: one Greek (or the value change) across futures prices, today and later ----------

function metricAt(c, S, Tn, base) {
  const scale = c.T > 0 ? 1 + (c.basis - 1) * Math.min(1, Tn / c.T) : 1;
  const g = tradeGreeks(c.legs, S, Tn, 0, scale);
  if (state.metric === "pnl") return g.pnl - base;
  if (state.metric === "gamma") return g.gamma * asset().gammaStep;
  return g[state.metric];
}
function fmtMetric(v) {
  const a = asset();
  if (state.metric === "pnl") return fmtMoney(v, true);
  if (state.metric === "vega") return fmtMoneyFine(v, true);
  if (state.metric === "theta") return `${fmtMoney(v, true)}/day`;
  return `${fmtNum(v)} ${a.unit}`;
}

function renderChart(c) {
  const svg = $("chart");
  const wrap = $("chartWrap");
  const W = Math.max(280, Math.round(wrap.clientWidth || 600));
  const H = Math.round(Math.min(400, Math.max(240, W * 0.42)));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("height", String(H));
  svg.replaceChildren();
  chartModel = null;
  hideTip();
  if (!c || c.why) {
    svg.append(sv("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "axis-label" }, c && c.why ? "Nothing to chart yet" : "Waiting for live prices…"));
    return;
  }
  const F = c.F;
  const ks = [...new Set(c.legs.filter((l) => l.kind !== "U").map((l) => l.strike))];
  const iv = c.legs.find((l) => l.kind !== "U")?.iv ?? atmIv(c.exp);
  const em = F * (iv / 100) * Math.sqrt(Math.max(c.T, 1 / 365));
  const half = Math.max(2.5 * em, 1.25 * Math.max(0, ...ks.map((k) => Math.abs(k - F))), 0.04 * F) * state.zoom;
  const lo = Math.max(F * 0.01, F - half);
  const hi = F + half;
  const N = Math.min(400, Math.max(120, Math.round(W / 2.5)));
  const xs = Array.from({ length: N + 1 }, (_, i) => lo + ((hi - lo) * i) / N);
  const later = Math.max(0, c.T - aheadDays(c) / 365);
  const showLater = state.ahead > 0;
  const base = metricAt(c, F, c.T, 0) * (state.metric === "pnl" ? 1 : 0);
  const y1 = xs.map((x) => metricAt(c, x, c.T, base));
  const y2 = showLater ? xs.map((x) => metricAt(c, x, later, base)) : [];
  let yMin = Math.min(0, ...y1, ...y2);
  let yMax = Math.max(0, ...y1, ...y2);
  if (yMax - yMin < 1e-9) { yMax += 1; yMin -= 1; }
  const pad = (yMax - yMin) * 0.08;
  yMin -= pad;
  yMax += pad;
  const m = { l: 62, r: 12, t: 22, b: 28 };
  const X = (x) => m.l + ((x - lo) / (hi - lo)) * (W - m.l - m.r);
  const Y = (y) => m.t + ((yMax - y) / (yMax - yMin)) * (H - m.t - m.b);
  const path = (ys) => xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");

  for (const v of niceTicks(yMin, yMax, 6)) {
    svg.append(sv("line", { class: "grid", x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }));
    svg.append(sv("text", { x: m.l - 6, y: Y(v) + 4, "text-anchor": "end" }, fmtCompact(v)));
  }
  for (const v of niceTicks(lo, hi, Math.max(3, Math.floor(W / 120)))) {
    if (v < lo || v > hi) continue;
    svg.append(sv("line", { class: "grid", x1: X(v), x2: X(v), y1: m.t, y2: H - m.b }));
    svg.append(sv("text", { x: X(v), y: H - m.b + 16, "text-anchor": "middle" }, fmtCompact(v)));
  }
  const y0 = Y(0);
  if (state.metric === "pnl") {
    const area = `M${X(xs[0])},${y0}${xs.map((x, i) => `L${X(x).toFixed(1)},${Y(y1[i]).toFixed(1)}`).join("")}L${X(xs[xs.length - 1])},${y0}Z`;
    svg.append(
      sv("defs", null,
        sv("clipPath", { id: "gClipUp" }, sv("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: Math.max(0, y0) })),
        sv("clipPath", { id: "gClipDown" }, sv("rect", { x: m.l, y: y0, width: W - m.l - m.r, height: Math.max(0, H - y0) }))),
      sv("path", { class: "area-up", d: area, "clip-path": "url(#gClipUp)" }),
      sv("path", { class: "area-down", d: area, "clip-path": "url(#gClipDown)" }));
  }
  svg.append(sv("line", { class: "zero", x1: m.l, x2: W - m.r, y1: y0, y2: y0 }));
  for (const k of ks) {
    if (k < lo || k > hi) continue;
    const x = X(k);
    svg.append(sv("path", { class: "strike", d: `M${x - 4},${H - m.b}L${x + 4},${H - m.b}L${x},${H - m.b - 6}Z` }, sv("title", null, `Strike ${fmtPrice(k)}`)));
  }
  if (showLater) svg.append(sv("path", { class: "now", d: path(y2) }));
  svg.append(sv("path", { class: "exp", d: path(y1) }));
  const xF = X(F);
  svg.append(sv("line", { class: "spot-line", x1: xF, x2: xF, y1: m.t - 6, y2: H - m.b }));
  const right = xF > W - 120;
  svg.append(sv("text", { class: "spot-text", x: xF + (right ? -6 : 6), y: m.t - 8, "text-anchor": right ? "end" : "start" }, `Now ${fmtPrice(F)}`));
  const hover = sv("g", { id: "hover", display: "none" },
    sv("line", { class: "cross", id: "crossLine", x1: 0, x2: 0, y1: m.t, y2: H - m.b }),
    showLater ? sv("circle", { class: "dot-now", id: "dotLater", r: 4.5, cx: 0, cy: 0 }) : null,
    sv("circle", { class: "dot-exp", id: "dotToday", r: 4.5, cx: 0, cy: 0 }));
  svg.append(hover, sv("rect", { class: "hit", x: m.l, y: 0, width: W - m.l - m.r, height: H }));
  const label = METRICS.find((x) => x.id === state.metric).label;
  svg.setAttribute("aria-label", `${label} for ${asset().name} futures prices from ${fmtPrice(lo)} to ${fmtPrice(hi)}`);
  chartModel = { c, X, Y, lo, hi, m, W, H, later, showLater, base };
}

function hideTip() {
  $("tip").hidden = true;
  const g = document.getElementById("hover");
  if (g) g.setAttribute("display", "none");
}

function onChartMove(e) {
  const cm = chartModel;
  if (!cm) return;
  const r = $("chart").getBoundingClientRect();
  const sx = ((e.clientX - r.left) * cm.W) / r.width;
  if (sx < cm.m.l || sx > cm.W - cm.m.r) return hideTip();
  const price = cm.lo + ((sx - cm.m.l) / (cm.W - cm.m.l - cm.m.r)) * (cm.hi - cm.lo);
  const v1 = metricAt(cm.c, price, cm.c.T, cm.base);
  const v2 = cm.showLater ? metricAt(cm.c, price, cm.later, cm.base) : null;
  document.getElementById("hover").setAttribute("display", "inline");
  for (const id of ["crossLine"]) { const n = document.getElementById(id); n.setAttribute("x1", sx); n.setAttribute("x2", sx); }
  const d1 = document.getElementById("dotToday");
  d1.setAttribute("cx", sx);
  d1.setAttribute("cy", cm.Y(v1));
  const d2 = document.getElementById("dotLater");
  if (d2 && v2 != null) { d2.setAttribute("cx", sx); d2.setAttribute("cy", cm.Y(v2)); }
  const tip = $("tip");
  tip.replaceChildren(
    el("div", { class: "t-head" }, `${asset().label} futures at ${fmtPrice(price)}`),
    el("div", { class: "t-row" }, el("span", null, "Today"), el("b", null, fmtMetric(v1))),
    ...(v2 != null ? [el("div", { class: "t-row" }, el("span", null, $("aheadLabel").textContent), el("b", null, fmtMetric(v2)))] : []));
  tip.hidden = false;
  const px = (sx / cm.W) * r.width;
  const w = tip.offsetWidth;
  tip.style.left = `${px + 14 + w > r.width ? Math.max(0, px - 14 - w) : px + 14}px`;
  tip.style.top = "8px";
}

// ---------- putting it together ----------

function renderResults() {
  const c = inputs();
  const g = c.why ? null : tradeGreeks(c.legs, c.F, c.T, 0, c.basis);
  renderAhead(c);
  renderSummary(c, g);
  renderCards(c, g);
  renderChart(c);
  renderGrid(c);
}

function renderAll() {
  renderStatus();
  renderBanner();
  renderCoins();
  renderSegs();
  renderPickers();
  renderInputs();
  renderResults();
  persist();
}

function renderAfterRefresh() {
  renderStatus();
  renderBanner();
  renderCoins();
  renderPickers();
  renderInputs();
  renderResults();
}

// ---------- saving ----------

function persist() {
  const s = { mode: state.mode, coin: state.coin, expiry: state.expiry, kind: state.kind, side: state.side, strike: state.strike, qty: state.qty, metric: state.metric };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

function restore() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); } catch { s = null; }
  if (s && typeof s === "object") {
    if (COINS.includes(s.coin)) state.coin = s.coin;
    if (typeof s.expiry === "string" && /^\d{1,2}[A-Z]{3}\d{2}$/.test(s.expiry)) state.expiry = s.expiry;
    if (s.kind === "C" || s.kind === "P") state.kind = s.kind;
    if (s.side === 1 || s.side === -1) state.side = s.side;
    if (validNum(s.strike, 0.001, 1e9)) state.strike = s.strike;
    if (validNum(s.qty, 0.001, 100000)) state.qty = s.qty;
    if (METRICS.some((x) => x.id === s.metric)) state.metric = s.metric;
    if (s.mode === "trade") state.mode = "trade";
  }
  // Opened from the Builder's "Greeks of this trade" link.
  // The flag is dropped from the address so a reload keeps whatever mode was picked later.
  if (new URLSearchParams(location.search).get("from") === "builder") {
    state.mode = "trade";
    try { history.replaceState(null, "", location.pathname); } catch { /* ignore */ }
  }
  if (state.mode === "trade") {
    trade = readTrade();
    if (trade) {
      if (trade.c !== state.coin) state.strike = null;
      state.coin = trade.c;
      state.expiry = trade.e;
    }
  }
}

// ---------- wiring ----------

function wire() {
  $("mode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-mode]");
    if (b && b.dataset.mode !== state.mode) setMode(b.dataset.mode);
  });
  $("kind").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-kind]");
    if (!b) return;
    state.kind = b.dataset.kind === "P" ? "P" : "C";
    state.iv = null;
    renderAll();
  });
  $("side").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-side]");
    if (!b) return;
    state.side = Number(b.dataset.side) < 0 ? -1 : 1;
    renderAll();
  });
  $("expiry").addEventListener("change", (e) => {
    const m = market();
    if (!m || !m.expiries.some((x) => x.code === e.target.value)) return;
    state.expiry = e.target.value;
    state.fwd = state.days = state.iv = null;
    state.ahead = 0;
    notice = null;
    settleContract();
    renderAll();
  });
  $("strike").addEventListener("change", (e) => {
    const exp = expiryObj();
    const k = Number(e.target.value);
    if (!exp || !exp.strikes.includes(k)) return;
    state.strike = k;
    state.iv = null;
    renderAll();
  });
  $("qty").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    if (validNum(v, 0.001, 100000)) { state.qty = v; renderResults(); persist(); }
  });
  $("qty").addEventListener("change", (e) => { if (!validNum(Number(e.target.value), 0.001, 100000)) e.target.value = String(state.qty); });
  const typed = (id, key, lo, hi) => {
    $(id).addEventListener("input", (e) => {
      const v = Number(e.target.value);
      if (e.target.value !== "" && validNum(v, lo, hi)) { state[key] = v; renderInputs(); renderResults(); }
    });
    $(id).addEventListener("change", () => renderInputs());
    $(`${id}Reset`).addEventListener("click", () => { state[key] = null; renderInputs(); renderResults(); });
  };
  typed("fwd", "fwd", 0.01, 1e9);
  typed("iv", "iv", 0.1, 1000);
  typed("days", "days", 0, 2000);
  $("ahead").addEventListener("input", (e) => {
    state.ahead = Number(e.target.value) / 1000;
    const c = inputs();
    renderAhead(c);
    renderChart(c);
    renderGrid(c);
  });
  $("zoomIn").addEventListener("click", () => { state.zoom = Math.max(0.25, state.zoom / 1.5); renderChart(inputs()); });
  $("zoomOut").addEventListener("click", () => { state.zoom = Math.min(8, state.zoom * 1.5); renderChart(inputs()); });
  $("retryBtn").addEventListener("click", () => refresh());
  $("dismissBtn").addEventListener("click", () => { notice = null; renderBanner(); });
  $("themeBtn").addEventListener("click", () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try { localStorage.setItem("opt-theme", root.dataset.theme); } catch { /* ignore */ }
  });
  const svg = $("chart");
  svg.addEventListener("pointermove", onChartMove);
  svg.addEventListener("pointerdown", onChartMove);
  svg.addEventListener("pointerleave", hideTip);
  let raf = 0;
  new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => renderChart(inputs())); }).observe($("chartWrap"));
  // The Builder saved a new trade (in another tab): follow it.
  window.addEventListener("storage", (e) => {
    if (e.key !== BUILDER_KEY || state.mode !== "trade") return;
    const before = trade;
    trade = readTrade();
    // A typed futures price or days left belongs to one asset and expiry: drop it when the trade moves.
    if (trade && (!before || trade.c !== before.c || trade.e !== before.e)) {
      state.fwd = state.days = null;
      state.ahead = 0;
    }
    if (trade && trade.c !== state.coin) {
      state.coin = trade.c;
      state.expiry = trade.e;
      state.strike = null;
      state.zoom = 1;
      renderAll();
      refresh();
      return;
    }
    settleContract();
    renderAll();
  });
  setInterval(renderStatus, 1000);
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    const m = market();
    if (!document.hidden && (!m || Date.now() - m.time > REFRESH_MS)) refresh();
  });
}

restore();
wire();
renderAll();
refresh();
