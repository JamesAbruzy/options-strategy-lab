// The Strategy Dashboard page: shows dashboard-data.js (made by `node dashboard-build.mjs`). No network, no
// engine runs here. DOM built with textContent and setAttribute only, never HTML strings.

import { DASHBOARD } from "./dashboard-data.js";

const SAVE_KEY = "strategy-dash-v1";
const SVG_NS = "http://www.w3.org/2000/svg";
const $ = (id) => document.getElementById(id);
const VERDICT = { holds: "holds up", fragile: "fragile", loses: "loses" };
const KINDS = [["all", "All"], ["options", "Options"], ["carry", "Funding carry"]];
const COIN_LABEL = { XAU: "XAUUSD" };
const COIN_NAME = { XAU: "gold" };
const labelOf = (k) => COIN_LABEL[k] ?? k;
// Shown under the intro for one coin only. Plain text.
const COIN_NOTE = {
  XAU: "Gold (XAUUSD) runs on Bybit's PAXGUSDT gold token with CBOE's GVZ as the IV index, from 2022-03-15. Deribit " +
    "has no gold, so there is no carry A. On Saturday 2024-04-13 the token's mark and index briefly printed $3,287 while " +
    "gold sat near $2,360 (+39 %): the gold carry (CARRY B, a leveraged short perpetual) is liquidated there. The lab keeps " +
    "that wick: it is a real risk of a gold token on a crypto venue. 2022–2026 was a gold bull market, which flatters " +
    "put selling. The option model is set from one snapshot of Bybit's XAUT board, not years of trades like BTC and ETH.",
};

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
function svg(tag, attrs = {}) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

const ok = (x) => x != null && Number.isFinite(x);
const pct = (x, d = 1) => (ok(x) ? `${x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(d)} %` : "–");
const num = (x, d = 2) => (ok(x) ? `${x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}` : "–");
const tone = (x) => (ok(x) ? (x > 0 ? "good" : x < 0 ? "bad" : "") : "");

// ---------------------------------------------------------------------------------------------------------
// State (coin, filters) in localStorage: a per-browser convenience, the page works without it.

const coins = Object.keys(DASHBOARD.coins);
const state = { coin: coins[0], kind: "all", hideLosers: false };
try {
  const s = JSON.parse(localStorage.getItem(SAVE_KEY) ?? "null");
  if (s && typeof s === "object") {
    if (coins.includes(s.coin)) state.coin = s.coin;
    if (KINDS.some((k) => k[0] === s.kind)) state.kind = s.kind;
    state.hideLosers = s.hideLosers === true;
  }
} catch { /* ignore */ }
const save = () => { try { localStorage.setItem(SAVE_KEY, JSON.stringify(state)); } catch { /* ignore */ } };
const sorts = new Map();   // group id -> { col, dir }

// ---------------------------------------------------------------------------------------------------------
// Pieces.

function verdictChip(v) {
  const reasons = v.reasons?.length ? v.reasons.join("; ") : "passes every rule";
  return el("span", { class: `chip v-${v.verdict}`, title: reasons, text: VERDICT[v.verdict] ?? v.verdict });
}

function sparkline(points) {
  const w = 96;
  const h = 28;
  const box = svg("svg", { class: "spark", viewBox: `0 0 ${w} ${h}`, role: "img",
    "aria-label": points.length ? `Equity from 1 to ${num(points.at(-1))} × the start` : "No equity data" });
  if (points.length < 2) return box;
  const lo = Math.min(1, ...points);
  const hi = Math.max(1, ...points);
  const y = (v) => (hi > lo ? h - 2 - ((v - lo) / (hi - lo)) * (h - 4) : h / 2);
  const x = (i) => 1 + (i * (w - 2)) / (points.length - 1);
  box.append(svg("line", { class: "s-base", x1: 0, x2: w, y1: y(1), y2: y(1) }));
  box.append(svg("polyline", { class: `s-line ${points.at(-1) >= 1 ? "s-up" : "s-down"}`,
    points: points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ") }));
  return box;
}

function tile(label, value, note, cls = "") {
  return el("div", { class: "tile" },
    el("div", { class: "t-label", text: label }),
    el("div", { class: `t-value ${cls}`, text: value }),
    note ? el("div", { class: "t-note", text: note }) : null);
}

// Columns of a group table: [key, header, value(v, g), text(v, g), tone, sortable].
const COLS = [
  ["id", "Variant", (v) => v.id, (v) => v.id, null, false, "l key"],
  ["settings", "Settings", (v) => v.settings, (v) => v.settings, null, false, "l settings"],
  ["cagr", "Return / yr", (v) => v.cagr, (v) => pct(v.cagr), tone, true],
  ["total", "Total", (v) => v.total, (v) => pct(v.total), tone, true],
  ["incomeMo", "Income / mo", (v) => v.incomeMo, (v) => pct(v.incomeMo, 2), tone, true],
  ["maxDD", "Max DD", (v) => v.maxDD, (v) => pct(v.maxDD), null, true],
  ["worstMonth", "Worst month", (v) => v.worstMonth, (v) => pct(v.worstMonth), null, true],
  ["cycles", "Cycles", (v) => v.cycles, (v, g) => (g.kind === "carry" ? "–" : String(v.cycles)), null, true],
  ["win", "Win %", (v) => v.win, (v) => pct(v.win, 0), null, true],
  ["stress", "IV −5 % / yr", (v) => v.stress?.cagr, (v) => pct(v.stress?.cagr), tone, true],
  ["train", "Train / yr", (v) => v.train?.yr, (v) => pct(v.train?.yr), tone, true],
  ["test", "Test / yr", (v) => v.test?.yr, (v) => pct(v.test?.yr), tone, true],
  ["score", "Score", (v) => v.score, (v) => num(v.score), null, true],
];

// Rows without a value always go last; ties keep the variant order.
function sortRows(g, rows) {
  const s = sorts.get(g.id);
  if (!s) return rows;
  const col = COLS.find((c) => c[0] === s.col);
  const order = new Map(g.variants.map((v, i) => [v.id, i]));
  return [...rows].sort((a, b) => {
    const x = col[2](a, g);
    const y = col[2](b, g);
    if (!ok(x) || !ok(y)) return (ok(x) ? 0 : 1) - (ok(y) ? 0 : 1) || order.get(a.id) - order.get(b.id);
    return (s.dir === "desc" ? y - x : x - y) || order.get(a.id) - order.get(b.id);
  });
}

function groupTable(g) {
  const s = sorts.get(g.id);
  const head = el("tr", {}, COLS.map(([key, label, , , , sortable, cls]) => {
    if (!sortable) return el("th", { class: cls?.includes("l") ? "l" : null, scope: "col", text: label });
    const dir = s?.col === key ? s.dir : null;
    return el("th", { scope: "col", "aria-sort": dir === "desc" ? "descending" : dir === "asc" ? "ascending" : null },
      el("button", { class: "sort", type: "button", "data-dir": dir, title: "Sort", text: label, onclick: () => {
        // First click: highest first; second: lowest first; third: back to the variant order.
        const cur = sorts.get(g.id);
        if (!cur || cur.col !== key) sorts.set(g.id, { col: key, dir: "desc" });
        else if (cur.dir === "desc") sorts.set(g.id, { col: key, dir: "asc" });
        else sorts.delete(g.id);
        // Redraw only this table, so open "Per year" / "Why not" panels stay open.
        document.getElementById(`g-${g.id}`)?.querySelector(":scope > .table-wrap")?.replaceWith(groupTable(g));
      } }));
  }), el("th", { scope: "col", text: "Equity" }), el("th", { class: "l", scope: "col", text: "Verdict" }));
  const rows = sortRows(g, g.variants.filter((v) => !(state.hideLosers && v.verdict === "loses")));
  const body = el("tbody", {}, rows.map((v) => el("tr", { class: v.id === g.best ? "best" : null },
    COLS.map(([, , value, text, tn, , cls]) => el("td", { class: [cls, tn ? tn(value(v, g)) : ""].filter(Boolean).join(" ") || null, text: text(v, g) })),
    el("td", {}, sparkline(v.spark ?? [])),
    el("td", { class: "l" }, verdictChip(v)))));
  if (!rows.length) body.append(el("tr", {}, el("td", { class: "l", colspan: COLS.length + 2, text: "Every variant in this group loses." })));
  return el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, head), body));
}

function yearsTable(g) {
  const years = [...new Set(g.variants.flatMap((v) => Object.keys(v.years ?? {})))].sort();
  const first = DASHBOARD.coins[state.coin].from;
  const last = DASHBOARD.coins[state.coin].to;
  const label = (y) => (first?.startsWith(y) ? `${y} (from ${first.slice(5)})` : last?.startsWith(y) ? `${y} (to ${last.slice(5)})` : y);
  return el("div", { class: "table-wrap" }, el("table", {},
    el("thead", {}, el("tr", {}, el("th", { class: "l", scope: "col", text: "Variant" }), years.map((y) => el("th", { scope: "col", text: label(y) })))),
    el("tbody", {}, g.variants.map((v) => el("tr", {},
      el("td", { class: "l key", text: v.id }),
      years.map((y) => el("td", { class: tone(v.years?.[y]) || null, text: pct(v.years?.[y]) })))))));
}

function reasonsList(g) {
  const bad = g.variants.filter((v) => v.reasons?.length);
  if (!bad.length) return el("p", { class: "note", text: "Every variant here passes every rule." });
  return el("ul", { class: "reasons" }, bad.map((v) => el("li", {}, el("b", { text: v.id }), ` ${VERDICT[v.verdict]}: ${v.reasons.join("; ")}`)));
}

// ---------------------------------------------------------------------------------------------------------
// Sections.

function renderIntro() {
  const r = DASHBOARD.rules;
  $("rulesText").replaceChildren(
    el("b", { text: "Holds up" }), ` = at least ${pct(r.minCagr, 0)} a year, a max drawdown no deeper than ${pct(r.maxDD, 0)}, ` +
    `a gain both up to ${r.trainTo} (train) and after it (test), and, for options, still a gain with IV ${pct(r.stressIv - 1, 0)} ` +
    "(a seller's real fills can sit below the model). ",
    el("b", { text: "Fragile" }), " = a gain that fails a rule (hover the verdict for which). ",
    el("b", { text: "Loses" }), " = no gain, or a liquidation stopped the run. ",
    el("b", { text: "Score" }), ` = return a year ÷ max(|max drawdown|, ${pct(r.scoreFloorDD, 0)}); ★ = the best score in its group.`);
  const c = DASHBOARD.coins[state.coin];
  // Data built before 2026-12-03 has one engine for every coin; newer data has one per coin.
  const e = c.engine ?? DASHBOARD.engine;
  const m = e.model;
  const sl = e.slip;
  const ivIndex = e.ivIndex ?? "DVOL";
  const wkd = m.wkdScale != null && m.wkdScale !== 1 ? `weekdays × ${m.wkdScale}, ` : "";
  $("builtText").textContent = `Built ${DASHBOARD.built}. ${labelOf(state.coin)}: ${c.from} to ${c.to}` +
    `${e.venue ? ` (${e.venue})` : ""}. Model: ATM IV = ${ivIndex} × ${m.ivScale}, ` +
    `day by day for options under 7 days (${wkd}Saturday × ${m.satScale}, Sunday × ${m.sunScale}), half-spread ${pct(sl.spread)} / ${pct(sl.spreadOtm)} / ${pct(sl.spreadWing)} ` +
    "at the money / 20 Δ / 5 Δ. Each venue's own fee assumption.";
  const note = COIN_NOTE[state.coin];
  $("coinNote").textContent = note ?? "";
  $("coinNote").hidden = !note;
}

function allVariants() {
  return DASHBOARD.coins[state.coin].groups.flatMap((g) => g.variants.map((v) => ({ v, g })));
}

function renderTiles() {
  const c = DASHBOARD.coins[state.coin];
  const all = allVariants();
  const ranked = all.filter((x) => x.v.score != null).sort((a, b) => b.v.score - a.v.score);
  const bestOpt = ranked.find((x) => x.g.kind === "options");
  const holds = all.filter((x) => x.v.verdict === "holds").length;
  const best = ranked[0];
  $("tiles").replaceChildren(
    tile("Variants tested", String(all.length), `${c.groups.length} groups on ${labelOf(state.coin)}`),
    tile("Hold up", `${holds} of ${all.length}`, `${all.filter((x) => x.v.verdict === "loses").length} lose`, holds ? "good" : "bad"),
    best ? tile("Best score", `${best.v.key}`, `${pct(best.v.cagr)} a year, max DD ${pct(best.v.maxDD)}`) : null,
    bestOpt ? tile("Best options variant", bestOpt.v.key, `${pct(bestOpt.v.cagr)} a year, max DD ${pct(bestOpt.v.maxDD)}, IV −5 %: ${pct(bestOpt.v.stress?.cagr)} a year`) : null,
    c.hold ? tile(`Holding ${COIN_NAME[state.coin] ?? state.coin}`, pct(c.hold.cagr) + " / yr", `${pct(c.hold.total)} total, max DD ${pct(c.hold.maxDD)}`, tone(c.hold.cagr)) : null);
}

function renderBoard() {
  const rows = allVariants().filter((x) => x.v.score != null).sort((a, b) => b.v.score - a.v.score).slice(0, 15);
  const head = ["#", "Variant", "Settings", "Return / yr", "Max DD", "Score", "IV −5 % / yr", "Train / yr", "Test / yr", "Equity", "Verdict"];
  $("board").replaceChildren(el("table", {},
    el("thead", {}, el("tr", {}, head.map((h, i) => el("th", { scope: "col", class: i === 1 || i === 2 || i === 10 ? "l" : null, text: h })))),
    el("tbody", {}, rows.map(({ v, g }, i) => el("tr", {},
      el("td", { class: "rank", text: String(i + 1) }),
      el("td", { class: "l key" }, el("a", { class: "nav-link", href: `#g-${g.id}`, text: v.key })),
      el("td", { class: "l settings", text: `${g.name}: ${v.settings}` }),
      el("td", { class: tone(v.cagr) || null, text: pct(v.cagr) }),
      el("td", { text: pct(v.maxDD) }),
      el("td", { text: num(v.score) }),
      el("td", { class: tone(v.stress?.cagr) || null, text: pct(v.stress?.cagr) }),
      el("td", { class: tone(v.train?.yr) || null, text: pct(v.train?.yr) }),
      el("td", { class: tone(v.test?.yr) || null, text: pct(v.test?.yr) }),
      el("td", {}, sparkline(v.spark ?? [])),
      el("td", { class: "l" }, verdictChip(v)))))));
}

function renderFilters() {
  $("kinds").replaceChildren(...KINDS.map(([k, label]) => el("button", {
    type: "button", role: "radio", "aria-checked": String(state.kind === k), text: label,
    onclick: () => { state.kind = k; save(); renderFilters(); renderGroups(); },
  })));
  $("hideLosers").checked = state.hideLosers;
  const groups = DASHBOARD.coins[state.coin].groups.filter((g) => state.kind === "all" || g.kind === state.kind);
  $("jump").replaceChildren(...groups.map((g) => el("a", { href: `#g-${g.id}`, title: g.name, text: g.id })));
}

function renderGroups() {
  const c = DASHBOARD.coins[state.coin];
  const groups = c.groups.filter((g) => state.kind === "all" || g.kind === state.kind);
  $("groups").replaceChildren(...groups.map((g) => {
    const holds = g.variants.filter((v) => v.verdict === "holds").length;
    return el("section", { class: "panel", id: `g-${g.id}`, "aria-label": g.name },
      el("div", { class: "group-head" }, el("h2", { class: "plain", text: g.name }), el("span", { class: "code", text: g.id }),
        el("span", { class: `chip ${holds ? "v-holds" : "v-loses"}`, text: `${holds} of ${g.variants.length} hold up` })),
      el("p", { class: "legend-line", text: g.blurb }),
      el("p", { class: "legend-line" }, el("b", { text: "Letters: " }), Object.entries(g.letters).map(([k, x]) => `${k} = ${x}`).join(" · ")),
      el("p", { class: "legend-line" }, el("b", { text: "Numbers: " }), Object.entries(g.numbers).map(([k, x]) => `${k} = ${x}`).join(" · ")),
      g.kind === "options" && c.hold
        ? el("p", { class: "legend-line", text: `Holding ${COIN_NAME[state.coin] ?? state.coin} over the same days: ${pct(c.hold.cagr)} a year, max drawdown ${pct(c.hold.maxDD)}.` })
        : null,
      groupTable(g),
      el("details", { class: "more" }, el("summary", { text: "Per year" }), yearsTable(g)),
      el("details", { class: "more" }, el("summary", { text: "Why not “holds up”" }), reasonsList(g)));
  }));
}

function renderCoins() {
  $("coins").replaceChildren(...coins.map((k) => el("button", {
    type: "button", role: "radio", "aria-checked": String(state.coin === k), text: labelOf(k),
    onclick: () => { state.coin = k; save(); renderAll(); },
  })));
}

function renderAll() {
  renderCoins();
  renderIntro();
  renderTiles();
  renderBoard();
  renderFilters();
  renderGroups();
}

$("hideLosers").addEventListener("change", (e) => { state.hideLosers = e.target.checked; save(); renderGroups(); });
$("themeBtn").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("opt-theme", root.dataset.theme); } catch { /* ignore */ }
});
renderAll();
