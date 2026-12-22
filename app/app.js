// Options Builder page: pick a view, a strategy and an expiry; the legs fill in from live prices (Deribit for
// BTC and ETH, Bybit's XAUT options for gold); the trade frame, the chart and the numbers follow every change.
import {
  PRESETS, VIEWS, BASICS, YEAR_MS, pnl, netPremium, payoffStats, chanceOfProfit, netGreeks, buildPreset,
  presetShape, presetsFor, frameTrade, niceTicks, encodeState, decodeState, round2, chainRows, addChainLeg, snapStrikes,
} from "./options.js";
import { loadMarket, atmIv, COINS, ASSETS } from "./markets.js";

const REFRESH_MS = 30_000;
const STORE_KEY = "opt-builder-v1";
const MAX_LEGS = 8;
const CHAIN_NEAR = 10; // "Near the price" shows this many strikes on each side of the forward
const SVG = "http://www.w3.org/2000/svg";
const DAY = 86_400_000;

const $ = (id) => document.getElementById(id);

// ---------- tiny DOM helpers (text only, never HTML strings) ----------

function fill(node, attrs, kids) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "value") node.value = v;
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
const fmtPrice = (x) => "$" + x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 0 : 2 });
const fmtPlain = (x) => (x == null ? "–" : x.toLocaleString("en-US", { maximumFractionDigits: x >= 100 ? 0 : 2 }));
function fmtCompact(x) {
  const a = Math.abs(x);
  const s = a >= 1e6 ? `${+(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${+(a / 1e3).toFixed(1)}k` : a >= 1000 ? `${+(a / 1e3).toFixed(2)}k` : `${+a.toFixed(a >= 10 ? 0 : 2)}`;
  return `${x < 0 && a > 0 ? "−" : ""}$${s}`;
}
const fmtSigned = (x, dp = 2) => `${x < 0 ? "−" : x > 0 ? "+" : ""}${Math.abs(x).toFixed(dp)}`;
const fmtDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const fmtDayTime = (ms) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
function leftLabel(target, from = Date.now()) {
  const d = (target - from) / DAY;
  if (d < 1) return `${Math.max(1, Math.round(d * 24))} h`;
  const n = Math.round(d);
  return `${n} day${n === 1 ? "" : "s"}`;
}

// ---------- state ----------

const state = {
  coin: "BTC", // a key of ASSETS: "BTC", "ETH" or "XAU" (gold)
  expiry: null, // expiry code, e.g. "26DEC26"
  legs: [], // option: {id, kind, side, qty, strike, premium, iv, editedPremium, editedIv}; coin: {id, kind: "U", side, qty, entry, editedEntry}
  book: false, // false: mark prices; true: buy at the ask, sell at the bid
  view: "basics",
  presetId: "long-call", // set while the legs are an untouched preset (a new expiry rebuilds it)
  size: 1,
  dateFrac: 0, // 0 = today, 1 = expiry
  zoom: 1,
  chainAll: false, // the chain shows every strike (true) or the ones near the price
};
const markets = {};
let loadErr = null;
let notice = null; // a one-off message for the banner (an expiry that ended, a strategy that doesn't fit)
let pending = null;
let nextId = 1;
let restored = null;
let chartModel = null;

const market = () => markets[state.coin] || null;
const asset = () => ASSETS[state.coin];
function expiryObj() {
  const m = market();
  return m ? m.expiries.find((e) => e.code === state.expiry) || null : null;
}
const yearsLeft = (exp, at = Date.now()) => Math.max(0, (exp.expiry - at) / YEAR_MS);
const defaultExpiry = (m) => m.expiries.find((e) => e.expiry - Date.now() >= 6 * DAY) || m.expiries[m.expiries.length - 1];
const nearestStrike = (exp, x) => exp.strikes.reduce((b, k) => (Math.abs(k - x) < Math.abs(b - x) ? k : b), exp.strikes[0]);

// The price a leg would trade at. In bid/ask mode a missing side is flagged: nobody to buy from (keeps the
// mark so the leg can still be studied), or nobody to sell to (counts 0: you would receive nothing).
function quoteFor(exp, kind, strike, side) {
  const row = exp.rows.get(`${kind}:${strike}`);
  if (!row) return null;
  let premium = row.mark;
  let missing = null;
  if (state.book) {
    const p = side > 0 ? row.ask : row.bid;
    if (p != null) premium = p;
    else if (side > 0) missing = "no ask: nobody is selling";
    else { missing = "no bid: nobody is buying"; premium = 0; }
  }
  return { premium, iv: row.iv ?? atmIv(exp), row, missing };
}

// Coin price / forward, shrinking to 1 at expiry: a coin leg is valued at the coin's price, not the forward.
function coinScale(exp, T) {
  const T0 = yearsLeft(exp);
  const m = market();
  if (!m || !(T0 > 0) || !(exp.F > 0)) return 1;
  return 1 + (m.spot / exp.F - 1) * Math.min(1, T / T0);
}

const chainFor = (exp) => ({
  F: exp.F, spot: market().spot, T: yearsLeft(exp), atmIv: atmIv(exp), strikes: exp.strikes,
  quote: (kind, strike, side) => quoteFor(exp, kind, strike, side),
});

// Every value the user hasn't typed follows the market. Each option leg keeps the strike it was given (home):
// on an expiry that doesn't list it, it goes to the nearest listed strike that keeps the trade's shape
// (snapStrikes: order kept, no two legs pushed onto one strike), and back home where it is listed again.
// -> true when the expiry lists too few strikes and some legs had to share one.
function syncLegs() {
  const exp = expiryObj();
  const m = market();
  if (!exp) return false;
  const snap = snapStrikes(state.legs.filter((l) => l.kind !== "U").map((l) => l.home ?? l.strike), exp.strikes);
  for (const leg of state.legs) {
    if (leg.kind === "U") {
      if (!leg.editedEntry) leg.entry = round2(m.spot);
      continue;
    }
    if (leg.home == null) leg.home = leg.strike;
    leg.strike = snap.at.get(leg.home) ?? leg.strike;
    const q = quoteFor(exp, leg.kind, leg.strike, leg.side);
    if (!q) continue;
    if (!leg.editedPremium) leg.premium = round2(q.premium);
    if (!leg.editedIv) leg.iv = round2(q.iv);
  }
  return snap.shared;
}

function applyPreset(id) {
  const preset = PRESETS.find((p) => p.id === id);
  const exp = expiryObj();
  if (!preset || !exp) return;
  const legs = buildPreset(preset, chainFor(exp), state.size);
  if (!legs) {
    notice = `The ${fmtDate(exp.expiry)} expiry doesn't list enough strikes for a ${preset.name.toLowerCase()}. Pick another expiry.`;
    renderBanner();
    return false;
  }
  state.presetId = id;
  if (!presetsFor(state.view).includes(preset)) state.view = preset.view;
  state.legs = legs.map((l) => ({ ...l, id: nextId++, home: l.strike }));
  state.dateFrac = 0;
  renderAll();
  return true;
}

function applyRestored() {
  const r = restored;
  restored = null;
  const m = market();
  const found = m.expiries.find((e) => e.code === r.e);
  const exp = found || defaultExpiry(m);
  state.expiry = exp.code;
  state.book = r.b === 1;
  // Typed prices belong to the old contracts: when the expiry has ended they are dropped with it.
  state.legs = r.l.map((l) =>
    l.k === "U"
      ? { id: nextId++, kind: "U", side: l.s, qty: l.q, entry: l.en, editedEntry: l.m === 1 }
      : { id: nextId++, kind: l.k, side: l.s, qty: l.q, strike: l.x, home: l.x, premium: l.p, iv: l.iv, editedPremium: !!found && l.m === 1, editedIv: !!found && l.vm === 1 },
  );
  if (!found) {
    state.presetId = null;
    notice = `The saved trade's expiry (${r.e}) has ended. It was moved to ${fmtDate(exp.expiry)} at live prices.`;
  }
  syncLegs();
}

// The open expiry ended while the page was open: move on, say so, drop typed prices.
function expiryEnded(m, oldCode) {
  const exp = defaultExpiry(m);
  state.expiry = exp.code;
  state.dateFrac = 0;
  for (const leg of state.legs) { leg.editedPremium = false; leg.editedIv = false; }
  notice = `The ${oldCode} expiry has ended. Moved to ${fmtDate(exp.expiry)}.`;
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
    if (restored && restored.c === coin) {
      applyRestored();
      renderAll();
    } else if (!state.expiry || !m.expiries.some((e) => e.code === state.expiry)) {
      if (state.expiry) expiryEnded(m, state.expiry);
      else state.expiry = defaultExpiry(m).code;
      if (!state.presetId || !applyPreset(state.presetId)) {
        syncLegs();
        renderAll();
      }
    } else {
      // A routine refresh: new prices in place, without rebuilding a field or list the user is in.
      syncLegs();
      renderAfterRefresh();
    }
  } catch (err) {
    if (ctrl.signal.aborted) return;
    loadErr = (err && err.message) || "network error";
    renderStatus();
    renderBanner();
    renderStory(calc());
  } finally {
    if (pending === ctrl) pending = null;
  }
}

function switchCoin(coin) {
  if (coin === state.coin || !COINS.includes(coin)) return;
  state.coin = coin;
  state.expiry = null;
  state.dateFrac = 0;
  state.zoom = 1;
  restored = null;
  notice = null;
  setChainNote("");
  state.legs = [];
  const m = market();
  if (m) state.expiry = defaultExpiry(m).code;
  if (!m || !state.presetId || !applyPreset(state.presetId)) renderAll();
  refresh();
}

// ---------- results ----------

function calc() {
  const exp = expiryObj();
  if (!exp || !state.legs.length) return null;
  const legs = state.legs;
  const T = yearsLeft(exp);
  return {
    exp, legs, T,
    stats: payoffStats(legs),
    chance: chanceOfProfit(legs, exp.F, T, atmIv(exp) / 100),
    cost: netPremium(legs),
    greeks: netGreeks(legs, exp.F, T),
  };
}

// stretches = [[from, to], …] from payoffStats; one or two of them get a short "if …" line.
function whereText(stretches) {
  const c = asset().name;
  const one = ([a, b]) => {
    if (b === Infinity) return `≥ ${fmtPrice(a)}`;
    if (a === 0 && b === 0) return "falls to $0";
    if (a === 0) return `≤ ${fmtPrice(b)}`;
    if (a === b) return `ends at ${fmtPrice(a)}`;
    return `is ${fmtPrice(a)}–${fmtPrice(b)}`;
  };
  if (!stretches || !stretches.length || stretches.length > 2) return "";
  return `if ${c} ${stretches.map(one).join(" or ")}`;
}

// What the price has to do for the trade to win, in the words of the 4 basics (TFEX's Thai terms beside).
const VIEW_TEXT = {
  up: { en: "Up", th: "ขึ้น" },
  "not-down": { en: "Not down", th: "ไม่ลง · ออกข้างหรือขึ้น" },
  down: { en: "Down", th: "ลง" },
  "not-up": { en: "Not up", th: "ไม่ขึ้น · ออกข้างหรือลง" },
  range: { en: "Stays in a range", th: "ออกข้าง" },
  target: { en: "Ends near a target", th: "ไปจบที่เป้า" },
  move: { en: "Big move", th: "เหวี่ยงแรง ทางไหนก็ได้" },
  avoid: { en: "Stays out of a band", th: "ไม่จบในช่วงกลาง" },
  any: { en: "Wins anywhere", th: "" },
  zero: { en: "Breaks even at best", th: "" },
  none: { en: "Can't win", th: "" },
  mixed: { en: "Mixed", th: "" },
};
const pctText = (x) => `${(Math.abs(x) * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0)}%`;

// The frame every trade gets: what it bets on, which of the 4 basics it is made of, what the long side
// pays and the short side collects (and owes), and where the risk sits.
function renderStory(c) {
  const box = $("story");
  box.replaceChildren();
  const a = asset();
  if (!market()) {
    box.textContent = loadErr ? "Live prices could not be loaded yet." : `Loading live prices from ${a.source}…`;
    return;
  }
  if (!c) {
    box.textContent = "Pick a strategy on the left, or add a call or a put below.";
    return;
  }
  const b = (text, cls) => el("b", cls ? { class: cls } : null, text);
  // Moves are measured from today's index price (the header's price): at expiry the payoff depends on the
  // index, so "needs a rise of 3%" means the index has to rise 3% from now.
  const S = market().spot;
  const when = fmtDay(c.exp.expiry);
  const f = frameTrade(c.legs, S);
  const v = f.view;
  const rel = (x) => (x - S) / S;

  // 1. The bet.
  const vt = VIEW_TEXT[v.id] || VIEW_TEXT.mixed;
  const line = [];
  const fromNow = ` from today's ${fmtPrice(S)}`;
  if (v.id === "up") line.push(`Wins if ${a.name} is above `, b(fmtPrice(v.at)), ` on ${when}`, rel(v.at) >= 0.0005 ? ` — needs a rise of ${pctText(rel(v.at))}${fromNow}.` : ` — about today's ${fmtPrice(S)}.`);
  else if (v.id === "not-down") line.push(`Wins if ${a.name} stays above `, b(fmtPrice(v.at)), ` on ${when} — it can fall ${pctText(rel(v.at))}${fromNow} and still win.`);
  else if (v.id === "down") line.push(`Wins if ${a.name} is below `, b(fmtPrice(v.at)), ` on ${when}`, rel(v.at) <= -0.0005 ? ` — needs a fall of ${pctText(rel(v.at))}${fromNow}.` : ` — about today's ${fmtPrice(S)}.`);
  else if (v.id === "not-up") line.push(`Wins if ${a.name} stays below `, b(fmtPrice(v.at)), ` on ${when} — it can rise ${pctText(rel(v.at))}${fromNow} and still win.`);
  else if (v.id === "range") line.push(`Wins if ${a.name} ends between `, b(fmtPrice(v.from)), " and ", b(fmtPrice(v.to)), ` on ${when} — a fall of up to ${pctText(rel(v.from))} or a rise of up to ${pctText(rel(v.to))}${fromNow}.`);
  else if (v.id === "target") line.push(`Wins if ${a.name} ends between `, b(fmtPrice(v.from)), " and ", b(fmtPrice(v.to)), ` on ${when} — needs a ${v.from > S ? "rise" : "fall"} of ${pctText(rel(v.from > S ? v.from : v.to))}${fromNow} to get there.`);
  else if (v.id === "move") line.push(`Wins if ${a.name} ends below `, b(fmtPrice(v.from)), " or above ", b(fmtPrice(v.to)), ` on ${when} — needs a fall of ${pctText(rel(v.from))} or a rise of ${pctText(rel(v.to))}${fromNow}.`);
  else if (v.id === "avoid") line.push(`Wins unless ${a.name} ends between `, b(fmtPrice(v.from)), " and ", b(fmtPrice(v.to)), ` on ${when}. It wins at today's price.`);
  else if (v.id === "any") line.push(`Makes money at any price on ${when}.`);
  else if (v.id === "zero") line.push(`Can't make money on ${when}: at best it ends at $0.`);
  else if (v.id === "none") line.push(`Loses money at every price on ${when}.`);
  else line.push(`Wins in the green parts of the chart on ${when}.`);
  const viewRow = el("div", { class: "f-view" },
    el("span", { class: "f-badge" }, vt.en, vt.th ? el("span", { class: "th" }, vt.th) : null),
    el("span", { class: "f-line" }, ...line));

  // 2. Made of: each leg as one of the 4 basics.
  const roleText = (leg) => {
    if (leg.kind === "U") return `${leg.side > 0 ? "own" : "owe"} ${+leg.qty.toFixed(3)} ${a.unit} from ${fmtPrice(leg.entry)}`;
    const what = leg.side > 0 ? "right to" : "must";
    const act = (leg.kind === "C") === (leg.side > 0) ? "buy" : "sell";
    return `${what} ${act} at ${fmtPrice(leg.strike)}${leg.side < 0 ? " if exercised" : ""}${leg.qty !== 1 ? ` · ×${+leg.qty.toFixed(3)}` : ""}`;
  };
  const parts = el("div", { class: "f-parts" }, el("span", { class: "f-label" }, "Made of"),
    ...f.parts.map(({ leg, basic }) => {
      const info = BASICS[basic];
      const name = leg.kind === "U" ? `${leg.side > 0 ? "Hold" : "Short"} ${a.name}` : info.name;
      return el("span", { class: `f-part ${info.long ? "long" : "short"}` },
        el("b", null, name), el("span", { class: "th" }, info.th), el("span", { class: "f-role" }, roleText(leg)));
    }));

  // 3. Long side pays for rights; short side collects for obligations and needs collateral.
  const sides = el("div", { class: "f-sides" });
  // "2 bought options", plus the total size when it isn't one unit per option ("1 sold option, 2 oz").
  const count = (n, q, word) => `${n} ${word} option${n > 1 ? "s" : ""}${Math.abs(q - n) > 1e-9 ? `, ${+q.toFixed(3)} ${a.unit}` : ""}`;
  if (f.rights) {
    const n = f.rights;
    const many = n > 1 || f.rightsQty > 1;
    sides.append(el("div", { class: "f-side long" },
      el("div", { class: "f-h" }, "Long side ", el("span", { class: "th" }, "ฝั่ง Long")),
      el("div", null, "You pay ", b(fmtMoney(f.paid)), ` for ${count(n, f.rightsQty, "bought")}: rights, not duties. If the price doesn't go your way ${many ? "they" : "it"} can expire worth $0. No collateral needed.`)));
  }
  if (f.obligations) {
    const n = f.obligations;
    const many = n > 1 || f.obligationsQty > 1;
    const sold = new Set(c.legs.filter((l) => l.kind !== "U" && l.side < 0).map((l) => l.kind));
    const mustDo = sold.size > 1 ? "buy (put) or sell (call)" : sold.has("P") ? "buy" : "sell";
    sides.append(el("div", { class: "f-side short" },
      el("div", { class: "f-h" }, "Short side ", el("span", { class: "th" }, "ฝั่ง Short")),
      el("div", null, "You collect ", b(fmtMoney(f.collected), "up"), ` now for ${count(n, f.obligationsQty, "sold")}: duties, not rights. If exercised you must ${mustDo} at the strike. ${a.source} holds collateral (margin) while ${many ? "they are" : "it is"} open.`)));
  } else if (f.collateral) {
    sides.append(el("div", { class: "f-side short" },
      el("div", { class: "f-h" }, "Short side ", el("span", { class: "th" }, "ฝั่ง Short")),
      el("div", null, `Shorting ${a.name} needs collateral (margin) while it is open.`)));
  }

  // 4. Where the risk sits.
  const r = f.risk;
  const optionsOnly = !c.legs.some((l) => l.kind === "U");
  // What caps the loss: with the asset held, a bought put caps its fall (a collar's sold call is covered by the
  // asset itself); short the asset, a bought call caps its rise; options only, the bought legs cap the sold ones.
  const has = (kind, side) => c.legs.some((l) => l.kind === kind && l.side === side);
  const capReason = has("U", 1) && has("P", 1) ? ` — the bought put caps the fall of the ${a.name} you hold.`
    : has("U", -1) && has("C", 1) ? " — the bought call caps the rise against your short."
      : null;
  let risk;
  if (r.id === "unlimited") risk = [b("No limit", "down word"), r.by === "short-call" ? ` — a sold call with nothing bought above it loses more the higher ${a.name} goes.` : ` if ${a.name} keeps rising.`];
  else if (r.id === "crash") risk = [b("Large", "warn word"), ` — the loss grows as ${a.name} falls: `, b(fmtMoney(r.loss), "down"), " if it went to $0."];
  else if (r.id === "covered") risk = [b("Capped", "up word"), " at ", b(fmtMoney(r.loss), "down"), capReason || " — the bought legs cap the sold ones."];
  else if (r.id === "capped") risk = [b("Capped", "up word"), " at ", b(fmtMoney(r.loss), "down"), capReason || (optionsOnly ? " — never more than the premium you paid." : ".")];
  else if (r.id === "no-loss") risk = [b("None", "up word"), ` — no loss at any price on ${when}.`];
  else risk = ["—"];
  const riskRow = el("div", { class: "f-risk" }, el("span", { class: "f-label" }, "Risk"), el("span", null, ...risk));

  box.append(viewRow, parts);
  if (sides.childElementCount) box.append(sides);
  box.append(riskRow);
}

function stat(label, value, sub, cls) {
  return el("div", { class: "panel stat" },
    el("div", { class: "label" }, label),
    el("div", { class: `value${cls ? " " + cls : ""}` }, value),
    el("div", { class: "sub" }, sub || " "));
}

function renderStats(c) {
  const box = $("stats");
  if (!c) {
    box.replaceChildren(stat("Cost", "—"), stat("Max profit", "—"), stat("Max loss", "—"), stat("Breakeven", "—"), stat("Chance of profit", "—"));
    return;
  }
  const s = c.stats;
  const coinLeg = c.legs.find((l) => l.kind === "U");
  const coinNote = coinLeg ? `options only; ${asset().name} from ${fmtPrice(coinLeg.entry)}` : null;
  const costCard = c.cost > 0.005 ? stat("You pay now", fmtMoney(c.cost), coinNote || "net debit")
    : c.cost < -0.005 ? stat("You receive now", fmtMoney(-c.cost), coinNote || "net credit", "up")
      : stat("Options cost", "$0", coinNote || "");
  const maxP = s.unlimitedProfit ? stat("Max profit", "No cap", `if ${asset().name} keeps rising`, "up")
    : stat("Max profit", s.maxProfit > 0.005 ? fmtMoney(s.maxProfit) : "None", s.maxProfit > 0.005 ? whereText(s.maxProfitRange) : "at expiry", s.maxProfit > 0.005 ? "up" : "");
  const maxL = s.unlimitedLoss ? stat("Max loss", "No limit", `if ${asset().name} keeps rising`, "down")
    : stat("Max loss", s.maxLoss < -0.005 ? fmtMoney(s.maxLoss) : "None", s.maxLoss < -0.005 ? whereText(s.maxLossRange) : "at expiry", s.maxLoss < -0.005 ? "down" : "");
  const be = stat("Breakeven", s.breakevens.length ? s.breakevens.map(fmtPrice).join(" / ") : "—", `${asset().name} price on ${fmtDay(c.exp.expiry)}`);
  const ch = stat("Chance of profit", c.chance == null ? "—" : `${Math.round(c.chance * 100)}%`, "implied by option prices");
  box.replaceChildren(costCard, maxP, maxL, be, ch);
}

function renderGreeks(c) {
  const box = $("greeks");
  if (!c) return box.replaceChildren();
  const g = c.greeks;
  const a = asset();
  const step = a.gammaStep;
  const item = (name, val, help, title) => el("div", { class: "greek", title }, el("div", { class: "g-name" }, name), el("div", { class: "g-val" }, val), el("div", { class: "g-help" }, help));
  box.replaceChildren(
    item("Delta", `${fmtSigned(g.delta, 3)} ${a.unit}`, `Moves like holding ${fmtSigned(g.delta, 3)} ${a.unit} right now`, `Delta: how much the trade gains for each $1 ${a.name} rises, in ${a.unit}`),
    item("Gamma", `${fmtSigned(g.gamma * step, 3)} ${a.unit}`, `How delta changes if ${a.name} rises $${step.toLocaleString("en-US")}`, "Gamma: change in delta for a move in price"),
    item("Theta", `${fmtMoney(g.theta, true)} / day`, g.theta < 0 ? "Value lost each day as time passes" : "Value gained each day as time passes", "Theta: time decay per day"),
    item("Vega", fmtMoney(g.vega, true), "If implied volatility rises 1 point", "Vega: change in value for +1 point of implied volatility"),
  );
}

// ---------- chart ----------

function renderChart(c) {
  const svg = $("chart");
  const wrap = $("chartWrap");
  const W = Math.max(280, Math.round(wrap.clientWidth || 600));
  const H = Math.round(Math.min(440, Math.max(250, W * 0.48)));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("height", String(H));
  svg.replaceChildren();
  chartModel = null;
  hideTip();
  if (!c) {
    svg.append(sv("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "axis-label" }, market() ? "Your profit and loss chart shows here" : "Waiting for live prices…"));
    return;
  }
  const { exp, legs } = c;
  const F = exp.F;
  const ks = [...new Set(legs.filter((l) => l.kind !== "U").map((l) => l.strike))];
  const em = F * (atmIv(exp) / 100) * Math.sqrt(Math.max(c.T, 1 / 365));
  const spread = Math.max(0, ...ks.map((k) => Math.abs(k - F)), ...c.stats.breakevens.map((x) => Math.abs(x - F)));
  const half = Math.max(2 * em, 1.25 * spread, 0.05 * F) * state.zoom;
  const lo = Math.max(0, F - half);
  const hi = F + half;
  const N = Math.min(480, Math.max(120, Math.round(W / 2)));
  const xs = Array.from({ length: N + 1 }, (_, i) => lo + ((hi - lo) * i) / N);
  for (const k of ks) if (k > lo && k < hi) xs.push(k);
  xs.sort((a, b) => a - b);

  const now = Date.now();
  const tEval = now + state.dateFrac * Math.max(0, exp.expiry - now);
  const Tn = Math.max(0, (exp.expiry - tEval) / YEAR_MS);
  const showNow = state.dateFrac < 0.999 && Tn > 0;
  const scale = coinScale(exp, Tn);
  const yE = xs.map((x) => pnl(legs, x, 0));
  const yN = showNow ? xs.map((x) => pnl(legs, x, Tn, scale)) : [];
  let yMin = Math.min(0, ...yE, ...yN);
  let yMax = Math.max(0, ...yE, ...yN);
  if (yMax - yMin < 1e-6) { yMax += 1; yMin -= 1; }
  const pad = (yMax - yMin) * 0.08;
  yMin -= pad;
  yMax += pad;

  const m = { l: 58, r: 12, t: 22, b: 28 };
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
  const defs = sv("defs", null,
    sv("clipPath", { id: "clipUp" }, sv("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: Math.max(0, y0) })),
    sv("clipPath", { id: "clipDown" }, sv("rect", { x: m.l, y: y0, width: W - m.l - m.r, height: Math.max(0, H - y0) })));
  const area = `M${X(xs[0])},${y0}${xs.map((x, i) => `L${X(x).toFixed(1)},${Y(yE[i]).toFixed(1)}`).join("")}L${X(xs[xs.length - 1])},${y0}Z`;
  svg.append(defs,
    sv("path", { class: "area-up", d: area, "clip-path": "url(#clipUp)" }),
    sv("path", { class: "area-down", d: area, "clip-path": "url(#clipDown)" }),
    sv("line", { class: "zero", x1: m.l, x2: W - m.r, y1: y0, y2: y0 }));

  for (const k of ks) {
    if (k < lo || k > hi) continue;
    const x = X(k);
    svg.append(sv("path", { class: "strike", d: `M${x - 4},${H - m.b}L${x + 4},${H - m.b}L${x},${H - m.b - 6}Z` }, sv("title", null, `Strike ${fmtPrice(k)}`)));
  }
  if (showNow) svg.append(sv("path", { class: "now", d: path(yN) }));
  svg.append(sv("path", { class: "exp", d: path(yE) }));

  if (F >= lo && F <= hi) {
    const xF = X(F);
    svg.append(sv("line", { class: "spot-line", x1: xF, x2: xF, y1: m.t - 6, y2: H - m.b }));
    const right = xF > W - 120;
    svg.append(sv("text", { class: "spot-text", x: xF + (right ? -6 : 6), y: m.t - 8, "text-anchor": right ? "end" : "start" }, `Now ${fmtPrice(F)}`,
      sv("title", null, `The ${fmtDay(exp.expiry)} futures price. The chart's prices are futures prices for this expiry; at expiry they equal the ${asset().name} index price.`)));
  }
  c.stats.breakevens.forEach((x, i) => {
    if (x < lo || x > hi) return;
    const above = yE[0] > 0 ? i % 2 === 0 : i % 2 === 1;
    svg.append(sv("circle", { class: "be", cx: X(x), cy: y0, r: 4.5 }));
    svg.append(sv("text", { class: "be-text", x: X(x), y: above ? y0 - 9 : y0 + 17, "text-anchor": "middle" }, fmtPrice(x)));
  });

  const hover = sv("g", { id: "hover", display: "none" },
    sv("line", { class: "cross", id: "crossLine", x1: 0, x2: 0, y1: m.t, y2: H - m.b }),
    showNow ? sv("circle", { class: "dot-now", id: "dotNow", r: 4.5, cx: 0, cy: 0 }) : null,
    sv("circle", { class: "dot-exp", id: "dotExp", r: 4.5, cx: 0, cy: 0 }));
  svg.append(hover, sv("rect", { class: "hit", x: m.l, y: 0, width: W - m.l - m.r, height: H }));
  svg.setAttribute("aria-label", `Profit and loss of the trade for ${asset().name} prices from ${fmtPrice(lo)} to ${fmtPrice(hi)}`);
  chartModel = { X, Y, lo, hi, m, W, H, legs, Tn, showNow, scale };
}

function hideTip() {
  $("tip").hidden = true;
  const g = document.getElementById("hover");
  if (g) g.setAttribute("display", "none");
}

function onChartMove(e) {
  const cm = chartModel;
  if (!cm) return;
  const svg = $("chart");
  const r = svg.getBoundingClientRect();
  const sx = ((e.clientX - r.left) * cm.W) / r.width;
  if (sx < cm.m.l || sx > cm.W - cm.m.r) return hideTip();
  const price = cm.lo + ((sx - cm.m.l) / (cm.W - cm.m.l - cm.m.r)) * (cm.hi - cm.lo);
  const vExp = pnl(cm.legs, price, 0);
  const vNow = cm.showNow ? pnl(cm.legs, price, cm.Tn, cm.scale) : null;
  document.getElementById("hover").setAttribute("display", "inline");
  const cross = document.getElementById("crossLine");
  cross.setAttribute("x1", sx);
  cross.setAttribute("x2", sx);
  const de = document.getElementById("dotExp");
  de.setAttribute("cx", sx);
  de.setAttribute("cy", cm.Y(vExp));
  const dn = document.getElementById("dotNow");
  if (dn && vNow != null) { dn.setAttribute("cx", sx); dn.setAttribute("cy", cm.Y(vNow)); }

  const tip = $("tip");
  const cls = (v) => (v > 0.005 ? "up" : v < -0.005 ? "down" : "");
  tip.replaceChildren(
    el("div", { class: "t-head" }, `${asset().label} at ${fmtPrice(price)}`),
    el("div", { class: "t-row" }, el("span", null, "At expiry"), el("b", { class: cls(vExp) }, fmtMoney(vExp, true))),
    vNow != null ? el("div", { class: "t-row" }, el("span", null, $("nowLabel").textContent), el("b", { class: cls(vNow) }, fmtMoney(vNow, true))) : null);
  tip.hidden = false;
  const px = (sx / cm.W) * r.width;
  const w = tip.offsetWidth;
  tip.style.left = `${px + 14 + w > r.width ? Math.max(0, px - 14 - w) : px + 14}px`;
  tip.style.top = "8px";
}

// ---------- the rest of the page ----------

function renderStatus() {
  const m = market();
  const live = $("live");
  $("spotName").textContent = asset().label;
  $("spotPrice").textContent = m ? fmtPrice(m.spot) : "…";
  live.classList.toggle("ok", !!m && !loadErr);
  live.classList.toggle("bad", !!loadErr);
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

// A routine refresh: leave alone whatever the user is typing in or has open, update the rest.
function renderAfterRefresh() {
  const a = document.activeElement;
  const busy = a && a !== document.body && (a.closest("#legs") || a.id === "size" || a.id === "expiry");
  renderStatus();
  renderBanner();
  if (!busy) {
    renderExpiry();
    renderLegs();
  }
  renderResults();
}

function renderCoins() {
  $("coins").replaceChildren(...COINS.map((c) =>
    el("button", { type: "button", role: "radio", "aria-checked": String(c === state.coin), title: c === "XAU" ? "Gold, from Bybit's XAUT options" : null, onclick: () => switchCoin(c) }, ASSETS[c].label)));
  $("sizeUnit").textContent = asset().unit;
  $("size").setAttribute("aria-label", `Size in ${asset().unit}`);
  $("addCoin").textContent = `+ ${asset().add}`;
}

function renderViews() {
  $("views").replaceChildren(...VIEWS.map((v) =>
    el("button", { type: "button", class: "chip", role: "radio", "aria-checked": String(v.id === state.view), onclick: () => { state.view = v.id; renderViews(); renderPresets(); persist(); } }, v.label)));
}

const shapes = new Map(PRESETS.map((p) => [p.id, presetShape(p)]));
function miniShape(id) {
  const pts = shapes.get(id);
  const ys = pts.map((p) => p[1]);
  const lo = Math.min(0, ...ys), hi = Math.max(0, ...ys);
  const X = (x) => 2 + ((x - 60) / 80) * 60;
  const Y = (y) => 3 + ((hi - y) / (hi - lo || 1)) * 30;
  return sv("svg", { viewBox: "0 0 64 36", "aria-hidden": "true" },
    sv("line", { class: "shape-zero", x1: 2, x2: 62, y1: Y(0), y2: Y(0) }),
    sv("path", { class: "shape-line", d: pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("") }));
}

function renderPresets() {
  const riskText = { limited: "Limited risk", large: "Large risk", unlimited: "Unlimited risk" };
  $("presets").replaceChildren(...presetsFor(state.view).map((p) =>
    el("button", { type: "button", class: "preset", "aria-pressed": String(p.id === state.presetId), disabled: !expiryObj(), onclick: () => { notice = null; renderBanner(); applyPreset(p.id); } },
      miniShape(p.id),
      el("span", { class: "name" }, p.name, p.basic ? el("span", { class: "th" }, BASICS[p.basic].th) : null, el("span", { class: `risk ${p.risk}` }, riskText[p.risk])),
      el("span", { class: "line" }, p.line))));
}

function renderExpiry() {
  const m = market();
  const sel = $("expiry");
  if (!m) {
    sel.replaceChildren(el("option", null, "Loading…"));
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.replaceChildren(...m.expiries.map((e) => el("option", { value: e.code }, `${fmtDate(e.expiry)} · ${leftLabel(e.expiry)}`)));
  sel.value = state.expiry || "";
}

function renderPriceMode() {
  for (const b of $("priceMode").querySelectorAll("button")) b.setAttribute("aria-checked", String((b.dataset.mode === "book") === state.book));
}

function legEdited() {
  state.presetId = null;
  renderPresets();
}

// A new strike or call/put is another contract: a price or IV typed for the old one no longer applies.
function newContract(leg) {
  leg.editedPremium = false;
  leg.editedIv = false;
  legEdited();
  syncLegs();
  renderLegs();
  renderResults();
}

const validNum = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

function cell(name, label, ...kids) {
  return el("div", { class: `cell-${name}` }, el("span", { class: "cell-label" }, label), ...kids);
}

function renderLegs() {
  const box = $("legs");
  const exp = expiryObj();
  const full = state.legs.length >= MAX_LEGS;
  for (const b of document.querySelectorAll("[data-add]")) {
    b.disabled = full || !exp;
    b.title = full ? `Up to ${MAX_LEGS} legs` : "";
  }
  const head = el("div", { class: "leg head" }, ...["Buy / sell", "Qty", "Type", "Strike", "Price $", "IV %", "Live bid · mark · ask", ""].map((t) => el("span", null, t)));
  if (!state.legs.length) {
    box.replaceChildren(el("div", { class: "empty" }, market() ? `No legs yet. Pick a strategy, or add a call, a put or ${asset().name}.` : "Waiting for live prices…"));
    return;
  }
  const rows = state.legs.map((leg) => {
    const qty = el("input", {
      type: "number", min: "0.1", max: "100000", step: "0.1", value: String(leg.qty), "aria-label": `Quantity in ${asset().unit}`,
      oninput: (e) => { const v = Number(e.target.value); if (validNum(v, 0.001, 100000)) { leg.qty = v; legEdited(leg); renderResults(); } },
      onchange: (e) => { if (!validNum(Number(e.target.value), 0.001, 100000)) e.target.value = String(leg.qty); },
    });
    const side = el("button", {
      type: "button", class: `side ${leg.side > 0 ? "buy" : "sell"}`, "aria-label": leg.side > 0 ? "Buying, press to sell" : "Selling, press to buy",
      onclick: () => { leg.side = -leg.side; legEdited(leg); syncLegs(); renderLegs(); renderResults(); },
    }, leg.side > 0 ? "Buy" : "Sell");
    const remove = el("button", { type: "button", class: "remove", "aria-label": "Remove this leg", title: "Remove", onclick: () => { state.legs = state.legs.filter((l) => l !== leg); legEdited(leg); renderLegs(); renderResults(); } }, "×");

    if (leg.kind === "U") {
      const entry = el("input", {
        type: "number", min: "0", step: "any", value: String(leg.entry), "aria-label": "Entry price",
        oninput: (e) => { const v = Number(e.target.value); if (validNum(v, 0, 1e9)) { leg.entry = v; leg.editedEntry = true; renderResults(); } },
        onchange: () => renderLegs(),
      });
      const reset = leg.editedEntry ? el("button", { type: "button", class: "reset-live", title: "Back to the live price", onclick: () => { leg.editedEntry = false; syncLegs(); renderLegs(); renderResults(); } }, "↺ live") : null;
      return el("div", { class: `leg${leg.editedEntry ? " edited" : ""}` },
        cell("side", "Buy / sell", side), cell("qty", "Qty", qty),
        cell("type", "Type", el("span", { class: "coin-type" }, asset().add)),
        cell("strike", "Entry price", el("div", { class: "price-cell" }, entry, reset)),
        cell("price", "Price $", el("span", { class: "quote" }, "—")), cell("iv", "IV %", el("span", { class: "quote" }, "—")),
        cell("quote", "Live", el("span", { class: "quote" }, `index ${market() ? fmtPlain(market().spot) : "–"}`)),
        remove);
    }

    const type = el("select", {
      "aria-label": "Call or put",
      onchange: (e) => { leg.kind = e.target.value === "P" ? "P" : "C"; newContract(leg); },
    }, el("option", { value: "C" }, "Call"), el("option", { value: "P" }, "Put"));
    type.value = leg.kind;
    const strike = exp
      ? el("select", {
        "aria-label": "Strike price",
        onchange: (e) => { leg.strike = leg.home = Number(e.target.value); newContract(leg); },
      }, ...exp.strikes.map((k) => el("option", { value: String(k) }, fmtPrice(k))))
      : el("span", null, fmtPrice(leg.strike));
    if (exp) strike.value = String(leg.strike);
    const premium = el("input", {
      type: "number", min: "0", step: "any", value: String(leg.premium), "aria-label": `Option price in US dollars per ${asset().unit}`,
      oninput: (e) => { const v = Number(e.target.value); if (validNum(v, 0, 1e9)) { leg.premium = v; leg.editedPremium = true; renderResults(); } },
      onchange: () => renderLegs(),
    });
    const iv = el("input", {
      type: "number", min: "1", max: "500", step: "0.1", value: String(leg.iv), "aria-label": "Implied volatility in percent",
      oninput: (e) => { const v = Number(e.target.value); if (validNum(v, 0.1, 1000)) { leg.iv = v; leg.editedIv = true; renderResults(); } },
      onchange: () => renderLegs(),
    });
    const edited = leg.editedPremium || leg.editedIv;
    const reset = edited ? el("button", { type: "button", class: "reset-live", title: "Back to the live price and IV", onclick: () => { leg.editedPremium = false; leg.editedIv = false; syncLegs(); renderLegs(); renderResults(); } }, "↺ live") : null;
    const q = exp ? quoteFor(exp, leg.kind, leg.strike, leg.side) : null;
    const quote = q
      ? el("span", { class: "quote" }, el("span", { class: "q-name" }, q.row.name), `${fmtPlain(q.row.bid)} · ${fmtPlain(q.row.mark)} · ${fmtPlain(q.row.ask)}`,
        q.missing && !leg.editedPremium ? el("span", { class: "q-warn" }, q.missing) : null)
      : el("span", { class: "quote" }, "no live quote");
    return el("div", { class: `leg${edited ? " edited" : ""}` },
      cell("side", "Buy / sell", side), cell("qty", "Qty", qty), cell("type", "Type", type), cell("strike", "Strike", strike),
      cell("price", "Price $", el("div", { class: "price-cell" }, premium, reset)), cell("iv", "IV %", iv),
      cell("quote", "Live bid · mark · ask", quote), remove);
  });
  box.replaceChildren(head, ...rows);
}

function renderDate() {
  const exp = expiryObj();
  $("date").value = String(Math.round(state.dateFrac * 1000));
  $("date").disabled = !exp;
  let label = "Today";
  if (exp && state.dateFrac >= 0.999) label = `At expiry · ${fmtDay(exp.expiry)}`;
  else if (exp && state.dateFrac > 0) {
    const t = Date.now() + state.dateFrac * (exp.expiry - Date.now());
    label = `${fmtDayTime(t)} · ${leftLabel(exp.expiry, t)} left`;
  }
  $("dateLabel").textContent = label;
  $("nowLabel").textContent = state.dateFrac >= 0.999 ? "(same as expiry)" : state.dateFrac > 0 && exp ? `On ${fmtDay(Date.now() + state.dateFrac * (exp.expiry - Date.now()))}` : "Today";
}

function renderResults() {
  const c = calc();
  renderStory(c);
  renderStats(c);
  renderChart(c);
  renderGreeks(c);
  renderChain();
  persist();
}

// ---------- the live options chain ----------

let chainScrollKey = "";
const fmtDelta = (v) => `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}`;

function setChainNote(text) {
  $("chainNote").textContent = text;
}

// Every strike of the open expiry, calls left and puts right. An ask button buys the contract, a bid button
// sells it (addChainLeg); the contracts already in the trade are marked on the side the trade takes.
function renderChain() {
  const table = $("chain");
  const sel = $("chainExpiry");
  const m = market();
  const exp = expiryObj();
  const a = asset();
  for (const b of $("chainRange").querySelectorAll("button")) b.setAttribute("aria-checked", String((b.dataset.range === "all") === state.chainAll));
  if (document.activeElement !== sel) {
    if (m) {
      sel.disabled = false;
      sel.replaceChildren(...m.expiries.map((e) => el("option", { value: e.code }, `${fmtDate(e.expiry)} · ${leftLabel(e.expiry)}`)));
      sel.value = state.expiry || "";
    } else {
      sel.replaceChildren(el("option", null, "Loading…"));
      sel.disabled = true;
    }
  }
  $("chainHelp").replaceChildren("Click an ", el("b", { class: "ask-word" }, "ask"), " to buy, a ", el("b", { class: "bid-word" }, "bid"), " to sell: the contract joins your trade above.",
    state.book ? "" : " Your trade is priced at the mark; switch it to “Bid / ask” to use these quotes.");
  $("chainScroll").classList.toggle("tall", state.chainAll);
  if (!m || !exp) {
    $("chainAllBtn").textContent = "All strikes";
    table.replaceChildren(el("tbody", null, el("tr", null, el("td", { class: "chain-empty" }, m ? "Pick an expiry." : "Waiting for live prices…"))));
    return;
  }
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest("#chain") ? document.activeElement.dataset.key : null;
  const { rows, fwdAt } = chainRows(exp, yearsLeft(exp), state.chainAll ? 0 : CHAIN_NEAR);
  $("chainAllBtn").textContent = `All strikes (${exp.strikes.length})`;

  // What the trade holds of each contract: + bought, − sold (in units of the asset).
  const held = new Map();
  for (const l of state.legs) if (l.kind !== "U") held.set(`${l.kind}:${l.strike}`, (held.get(`${l.kind}:${l.strike}`) || 0) + l.side * l.qty);
  const kindWord = (kind) => (kind === "C" ? "call" : "put");

  const priceBtn = (kind, k, q, side) => {
    const p = side > 0 ? q.ask : q.bid;
    if (p == null) return el("span", { class: "c-none", title: side > 0 ? "No ask: nobody is selling" : "No bid: nobody is buying" }, "–");
    const h = held.get(`${kind}:${k}`) || 0;
    const mine = side > 0 ? h > 1e-9 : h < -1e-9;
    const word = side > 0 ? "Buy" : "Sell";
    return el("button", {
      type: "button", class: `cbtn ${side > 0 ? "ask" : "bid"}${mine ? " mine" : ""}`, "data-key": `${kind}:${k}:${side}`,
      title: `${word} ${q.name} at ${fmtPlain(p)}${state.book ? "" : " (your trade prices it at the mark)"}${mine ? ` · your trade ${side > 0 ? "buys" : "sells"} ${+Math.abs(h).toFixed(3)} ${a.unit}` : ""}`,
      "aria-label": `${word} the ${fmtPrice(k)} ${kindWord(kind)} at ${fmtPlain(p)}${mine ? ", in your trade" : ""}`,
    }, fmtPlain(p));
  };
  const td = (cls, itm, kid) => el("td", { class: `${cls}${itm ? " itm" : ""}` }, kid);
  const side = (kind, k, q, itm) => {
    if (!q) return { oi: td("c-oi", itm, ""), delta: td("c-delta", itm, ""), iv: td("c-iv", itm, ""), bid: td("c-bid", itm, ""), mark: td("c-mark", itm, ""), ask: td("c-ask", itm, "") };
    return {
      oi: td("c-oi", itm, q.oi > 0 ? fmtPlain(q.oi) : "–"),
      delta: td("c-delta", itm, q.delta == null ? "–" : fmtDelta(q.delta)),
      iv: td("c-iv", itm, q.iv == null ? "–" : q.iv.toFixed(1)),
      bid: td("c-bid", itm, priceBtn(kind, k, q, -1)),
      mark: td("c-mark", itm, q.mark > 0 ? fmtPlain(q.mark) : "–"),
      ask: td("c-ask", itm, priceBtn(kind, k, q, 1)),
    };
  };
  const th = (cls, text, title) => el("th", { class: cls, scope: "col", title }, text);
  const head = el("thead", null, el("tr", null,
    th("c-oi", "OI", `Call open interest, in ${a.unit}`), th("c-delta", "Δ", "Call delta"), th("c-iv", "IV", "Call mark IV, %"),
    th("c-bid", "Bid", "Best call bid: click to sell"), th("c-mark", "Mark", "Call mark price"), th("c-ask", "Ask", "Best call ask: click to buy"),
    th("c-strike", "Strike", "Strike price, US dollars"),
    th("c-bid", "Bid", "Best put bid: click to sell"), th("c-mark", "Mark", "Put mark price"), th("c-ask", "Ask", "Best put ask: click to buy"),
    th("c-iv", "IV", "Put mark IV, %"), th("c-delta", "Δ", "Put delta"), th("c-oi", "OI", `Put open interest, in ${a.unit}`)));
  const fwdTag = () => el("span", { class: "fwd-tag", title: `The ${fmtDay(exp.expiry)} futures price. Calls above it and puts below it are out of the money.` }, `Forward ${fmtPlain(exp.F)}`);
  const body = el("tbody", null, ...rows.map((r, i) => {
    const c = side("C", r.strike, r.call, r.callItm);
    const p = side("P", r.strike, r.put, r.putItm);
    const atFwd = i === fwdAt;
    const atEnd = fwdAt >= rows.length && i === rows.length - 1;
    const strike = el("td", { class: "c-strike" }, fmtPlain(r.strike), atFwd || atEnd ? fwdTag() : null);
    return el("tr", { class: atFwd ? "fwd" : atEnd ? "fwd-end" : null }, c.oi, c.delta, c.iv, c.bid, c.mark, c.ask, strike, p.bid, p.mark, p.ask, p.iv, p.delta, p.oi);
  }));
  table.setAttribute("aria-label", `Options chain, ${a.label}, expiry ${fmtDate(exp.expiry)}`);
  table.replaceChildren(head, body);

  // A new coin, expiry or strike range: put the forward in view (all strikes) or go back to the top.
  const key = `${state.coin}:${state.expiry}:${state.chainAll}`;
  if (key !== chainScrollKey) {
    chainScrollKey = key;
    const box = $("chainScroll");
    const fr = table.querySelector("tr.fwd, tr.fwd-end");
    box.scrollTop = state.chainAll && fr ? Math.max(0, fr.offsetTop - box.clientHeight / 2) : 0;
  }
  if (focused) {
    const again = table.querySelector(`button[data-key="${CSS.escape(focused)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
}

function addFromChain(kind, strike, side) {
  const exp = expiryObj();
  if (!exp || (kind !== "C" && kind !== "P") || (side !== 1 && side !== -1) || !exp.strikes.includes(strike)) return;
  const what = `${fmtPrice(strike)} ${kind === "C" ? "call" : "put"}`;
  const next = addChainLeg(state.legs, { kind, side, strike, qty: state.size }, MAX_LEGS);
  if (!next) {
    setChainNote(`Your trade already has ${MAX_LEGS} legs. Remove one to add the ${what}.`);
    return;
  }
  // The leg addChainLeg touched: the first of that contract, or the new last one; none if it netted to 0.
  const i = state.legs.findIndex((l) => l.kind === kind && l.strike === strike);
  const removed = next.length < state.legs.length;
  state.legs = next.map((l) => (l.id ? l : { ...l, id: nextId++, home: l.strike }));
  const now = removed ? null : state.legs[i === -1 ? state.legs.length - 1 : i];
  setChainNote(now
    ? `Your trade now ${now.side > 0 ? "buys" : "sells"} ${+now.qty.toFixed(3)} ${asset().unit} of the ${what}.`
    : `The ${what} left your trade: the buy and the sell cancel out.`);
  legEdited();
  syncLegs();
  renderLegs();
  renderResults();
}

function renderAll() {
  renderStatus();
  renderBanner();
  renderCoins();
  renderViews();
  renderPresets();
  renderExpiry();
  renderPriceMode();
  $("size").value = String(state.size);
  renderLegs();
  renderDate();
  renderResults();
}

// ---------- saving and sharing ----------

function persist() {
  if (!expiryObj()) return;
  const code = encodeState({
    c: state.coin, e: state.expiry, b: state.book ? 1 : 0,
    l: state.legs.map((l) => (l.kind === "U"
      ? { k: "U", s: l.side, q: l.qty, en: l.entry, m: l.editedEntry ? 1 : 0 }
      : { k: l.kind, s: l.side, q: l.qty, x: l.strike, p: l.premium, iv: l.iv, m: l.editedPremium ? 1 : 0, vm: l.editedIv ? 1 : 0 })),
  });
  try { history.replaceState(null, "", `#s=${code}`); } catch { /* ignore */ }
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ s: code, view: state.view, size: state.size, preset: state.presetId, chain: state.chainAll ? 1 : 0 })); } catch { /* ignore */ }
}

function restore() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); } catch { saved = null; }
  if (saved && typeof saved === "object") {
    if (VIEWS.some((v) => v.id === saved.view)) state.view = saved.view;
    if (validNum(saved.size, 0.001, 1000)) state.size = saved.size;
    state.chainAll = saved.chain === 1;
  }
  const hash = /^#s=([A-Za-z0-9_-]{1,4000})$/.exec(location.hash);
  const code = hash ? hash[1] : saved && typeof saved.s === "string" ? saved.s : null;
  const r = code ? decodeState(code) : null;
  if (r) {
    restored = r;
    state.coin = r.c;
    state.presetId = !hash && saved && PRESETS.some((p) => p.id === saved.preset) ? saved.preset : null;
  }
}

// ---------- wiring ----------

// Both expiry lists (step 3 and the chain's) move the whole trade to the picked expiry.
function setExpiry(code) {
  const m = market();
  if (!m || !m.expiries.some((e) => e.code === code)) return;
  state.expiry = code;
  state.dateFrac = 0;
  notice = null;
  setChainNote("");
  if (state.presetId && applyPreset(state.presetId)) return;
  const shared = syncLegs();
  const when = fmtDate(expiryObj().expiry);
  // A preset that didn't fit this expiry has already said so (applyPreset); that message stays.
  if (notice) { /* keep it */ } else if (shared) notice = `The ${when} expiry lists fewer strikes than your trade uses, so some legs now share a strike.`;
  else if (state.legs.some((l) => l.kind !== "U" && l.strike !== l.home)) notice = `Some of your strikes aren't listed on ${when}: those legs moved to the nearest listed ones, in the same order. Your old expiry brings them back.`;
  renderAll();
}

function wire() {
  $("expiry").addEventListener("change", (e) => setExpiry(e.target.value));
  $("chainExpiry").addEventListener("change", (e) => setExpiry(e.target.value));
  $("chainRange").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (!b) return;
    state.chainAll = b.dataset.range === "all";
    renderChain();
    persist();
  });
  $("chain").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-key]");
    if (!b) return;
    const [kind, strike, side] = b.dataset.key.split(":");
    addFromChain(kind, Number(strike), Number(side));
  });
  $("toChain").addEventListener("click", () => {
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    $("chainCard").scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  });
  $("size").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    if (!validNum(v, 0.001, 1000)) { e.target.value = String(state.size); return; }
    const ratio = v / state.size;
    state.size = v;
    for (const leg of state.legs) leg.qty = Math.max(0.001, Math.round(leg.qty * ratio * 1000) / 1000);
    renderLegs();
    renderResults();
  });
  $("priceMode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-mode]");
    if (!b) return;
    state.book = b.dataset.mode === "book";
    syncLegs();
    renderPriceMode();
    renderLegs();
    renderResults();
  });
  $("date").addEventListener("input", (e) => {
    state.dateFrac = Number(e.target.value) / 1000;
    renderDate();
    renderChart(calc());
  });
  $("zoomIn").addEventListener("click", () => { state.zoom = Math.max(0.25, state.zoom / 1.5); renderChart(calc()); });
  $("zoomOut").addEventListener("click", () => { state.zoom = Math.min(8, state.zoom * 1.5); renderChart(calc()); });
  for (const b of document.querySelectorAll("[data-add]")) {
    b.addEventListener("click", () => {
      const exp = expiryObj();
      if (!exp || state.legs.length >= MAX_LEGS) return;
      const kind = b.dataset.add;
      if (kind === "U") state.legs.push({ id: nextId++, kind: "U", side: 1, qty: state.size, entry: round2(market().spot), editedEntry: false });
      else state.legs.push({ id: nextId++, kind, side: 1, qty: state.size, strike: nearestStrike(exp, exp.F), home: nearestStrike(exp, exp.F), premium: 0, iv: atmIv(exp), editedPremium: false, editedIv: false });
      legEdited();
      syncLegs();
      renderLegs();
      renderResults();
    });
  }
  $("clearBtn").addEventListener("click", () => { state.legs = []; legEdited(); renderLegs(); renderResults(); });
  $("copyBtn").addEventListener("click", async () => {
    persist();
    const btn = $("copyBtn");
    try { await navigator.clipboard.writeText(location.href); btn.textContent = "Link copied"; } catch { btn.textContent = "Copy failed"; }
    setTimeout(() => { btn.textContent = "Copy link"; }, 1600);
  });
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
  new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => renderChart(calc())); }).observe($("chartWrap"));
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
