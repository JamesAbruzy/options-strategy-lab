// Checks for the options math and the gold loader. Run: node --test tests/options.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  normCdf, optionPrice, optionGreeks, pnl, netPremium, payoffStats, chanceOfProfit, probBelow, netGreeks,
  parseInstrument, placeStrikes, buildPreset, PRESETS, VIEWS, presetShape, niceTicks, encodeState, decodeState,
  presetsFor, basicOf, tradeView, frameTrade, profitZones, BASICS, chainRows, addChainLeg, snapStrikes, optionGreeksFull, tradeGreeks, scenarioGrid, shiftIv, GREEK_KEYS,
} from "../options.js";
import { loadGold } from "../bybit.js";
import { atmIv } from "../markets.js";

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not near ${b} (±${tol})`);

test("normal CDF", () => {
  near(normCdf(0), 0.5, 1e-7);
  near(normCdf(1.96), 0.9750021, 1e-6);
  near(normCdf(-1.96), 0.0249979, 1e-6);
});

test("Black-76: put-call parity and a known value", () => {
  const F = 60000, K = 62000, T = 30 / 365, s = 0.55;
  near(optionPrice("C", F, K, T, s) - optionPrice("P", F, K, T, s), F - K, 1e-6);
  // ATM call ≈ 0.4 * F * sigma * sqrt(T)
  near(optionPrice("C", 100, 100, 1, 0.2), 7.9656, 1e-3);
  assert.equal(optionPrice("C", 100, 90, 0, 0.5), 10);
  assert.equal(optionPrice("P", 100, 90, 0, 0.5), 0);
});

test("Greeks: call delta between 0 and 1, put delta = call delta - 1, theta negative", () => {
  const c = optionGreeks("C", 100, 100, 0.1, 0.6);
  const p = optionGreeks("P", 100, 100, 0.1, 0.6);
  assert.ok(c.delta > 0.5 && c.delta < 0.6);
  near(p.delta, c.delta - 1, 1e-12);
  near(c.gamma, p.gamma, 1e-12);
  assert.ok(c.theta < 0 && c.vega > 0);
  // vega against a finite difference
  near(c.vega, (optionPrice("C", 100, 100, 0.1, 0.61) - optionPrice("C", 100, 100, 0.1, 0.59)) / 2, 1e-3);
});

const call = (side, strike, premium, qty = 1) => ({ kind: "C", side, qty, strike, premium, iv: 60 });
const put = (side, strike, premium, qty = 1) => ({ kind: "P", side, qty, strike, premium, iv: 60 });

test("long call: loss capped at premium, unlimited profit, one breakeven", () => {
  const legs = [call(1, 100, 5)];
  const s = payoffStats(legs);
  assert.equal(s.unlimitedProfit, true);
  assert.equal(s.unlimitedLoss, false);
  near(s.maxLoss, -5);
  assert.deepEqual(s.maxLossRange, [[0, 100]]);
  assert.deepEqual(s.breakevens, [105]);
  near(netPremium(legs), 5);
});

test("short call: unlimited loss", () => {
  const s = payoffStats([call(-1, 100, 5)]);
  assert.equal(s.unlimitedLoss, true);
  near(s.maxProfit, 5);
  assert.deepEqual(s.breakevens, [105]);
});

test("long put: max profit at zero price", () => {
  const s = payoffStats([put(1, 100, 4)]);
  near(s.maxProfit, 96);
  assert.deepEqual(s.maxProfitRange, [[0, 0]]);
  near(s.maxLoss, -4);
  assert.deepEqual(s.maxLossRange, [[100, Infinity]]);
  assert.deepEqual(s.breakevens, [96]);
});

test("bull call spread: capped both ways", () => {
  const legs = [call(1, 100, 6), call(-1, 110, 2)];
  const s = payoffStats(legs);
  near(s.maxProfit, 6);
  near(s.maxLoss, -4);
  assert.deepEqual(s.maxProfitRange, [[110, Infinity]]);
  assert.deepEqual(s.breakevens, [104]);
});

test("iron condor: two breakevens, profit inside", () => {
  const legs = [put(1, 80, 1), put(-1, 90, 3), call(-1, 110, 3), call(1, 120, 1)];
  const s = payoffStats(legs);
  near(s.maxProfit, 4);
  near(s.maxLoss, -6);
  assert.deepEqual(s.breakevens.map((x) => Math.round(x * 1e6) / 1e6), [86, 114]);
  assert.deepEqual(s.maxProfitRange, [[90, 110]]);
  assert.deepEqual(s.maxLossRange, [[0, 80], [120, Infinity]]);
  assert.ok(pnl(legs, 100) > 0 && pnl(legs, 70) < 0 && pnl(legs, 130) < 0);
});

test("covered call: coin leg counts in the payoff, not in the premium", () => {
  const legs = [{ kind: "U", side: 1, qty: 1, entry: 100 }, call(-1, 110, 3)];
  const s = payoffStats(legs);
  assert.equal(s.unlimitedProfit, false);
  assert.equal(s.unlimitedLoss, false);
  near(s.maxProfit, 13);
  near(s.maxLoss, -97);
  assert.deepEqual(s.breakevens, [97]);
  near(netPremium(legs), -3);
  near(netGreeks(legs, 100, 0.1).delta, 1 - optionGreeks("C", 100, 110, 0.1, 0.6).delta, 1e-12);
});

test("short straddle: two breakevens, unlimited loss", () => {
  const s = payoffStats([call(-1, 100, 5), put(-1, 100, 5)]);
  assert.equal(s.unlimitedLoss, true);
  near(s.maxProfit, 10);
  assert.deepEqual(s.breakevens, [90, 110]);
});

test("a payoff that touches 0 and stays there still has its breakeven", () => {
  const F = 100, T = 30 / 365, s = 0.6;
  // long put bought for 0: makes money below 105, nothing above
  const free = [put(1, 105, 0)];
  assert.deepEqual(payoffStats(free).breakevens, [105]);
  near(chanceOfProfit(free, F, T, s), probBelow(105, F, T, s), 1e-12);
  // put spread that costs nothing: profit below 100 down to 90, flat 0 above 100
  const spread = [put(1, 100, 6), put(-1, 90, 6)];
  assert.deepEqual(payoffStats(spread).breakevens, [100]);
  assert.ok(chanceOfProfit(spread, F, T, s) < 0.6);
  // two free options: zero between 105 and 120
  assert.deepEqual(payoffStats([put(1, 105, 0), call(1, 120, 0)]).breakevens, [105, 120]);
  assert.ok(chanceOfProfit([put(1, 105, 0), call(1, 120, 0)], F, T, s) < 1);
});

test("a coin leg before expiry is valued at the coin price, not the forward", () => {
  const legs = [{ kind: "U", side: 1, qty: 1, entry: 95000 }];
  // forward 97,000, coin 95,000: at the forward the coin leg is flat today
  near(pnl(legs, 97000, 0.25, 95000 / 97000), 0, 1e-9);
  near(pnl(legs, 97000, 0, 95000 / 97000), 2000, 1e-9); // at expiry forward = coin
});

test("payoff today sits between the expiry payoff and the money paid", () => {
  const legs = [call(1, 100, optionPrice("C", 100, 100, 30 / 365, 0.6))];
  near(pnl(legs, 100, 30 / 365), 0, 1e-9);
  assert.ok(pnl(legs, 100, 10 / 365) < 0);
});

test("chance of profit: long call ≈ P(S > breakeven), ATM straddle buyer < 50%", () => {
  const F = 100, T = 30 / 365, s = 0.6;
  const legs = [call(1, 100, 5)];
  near(chanceOfProfit(legs, F, T, s), 1 - probBelow(105, F, T, s), 1e-12);
  const prem = optionPrice("C", F, 100, T, s);
  const straddle = [call(1, 100, prem), put(1, 100, prem)];
  const p = chanceOfProfit(straddle, F, T, s);
  assert.ok(p > 0.3 && p < 0.5, String(p));
  // both sides of a trade add up to 1 (ignoring the exact breakeven points)
  const short = [call(-1, 100, prem), put(-1, 100, prem)];
  near(p + chanceOfProfit(short, F, T, s), 1, 1e-9);
});

test("Deribit instrument names", () => {
  const i = parseInstrument("BTC-26DEC26-62000-C");
  assert.deepEqual({ ...i, expiry: new Date(i.expiry).toISOString() }, { coin: "BTC", code: "26DEC26", expiry: "2026-12-26T08:00:00.000Z", strike: 62000, kind: "C" });
  assert.equal(parseInstrument("ETH-5JAN27-3100-P").expiry, Date.UTC(2027, 0, 5, 8));
  assert.equal(parseInstrument("BTC-PERPETUAL"), null);
  assert.equal(parseInstrument("BTC-26XYZ26-62000-C"), null);
});

test("Bybit gold option names", () => {
  const i = parseInstrument("XAUT-25DEC26-3800-P-USDT");
  assert.deepEqual({ ...i, expiry: new Date(i.expiry).toISOString() }, { coin: "XAUT", code: "25DEC26", expiry: "2026-12-25T08:00:00.000Z", strike: 3800, kind: "P" });
  assert.equal(parseInstrument("XAUT-2DEC26-3680-C-USDC").kind, "C");
  assert.equal(parseInstrument("XAUT-2DEC26-3680-C-EUR"), null);
  assert.equal(parseInstrument("XAUTUSDT"), null);
});

test("placeStrikes keeps order and never puts two offsets on one strike", () => {
  const strikes = [90, 95, 100, 105, 110];
  // expected move smaller than the strike gap: the outer legs still step out
  assert.deepEqual(placeStrikes([-1, -0.5, 0.5, 1], 100, 1, strikes), [90, 95, 105, 110]);
  assert.deepEqual(placeStrikes([0, 0.5], 100, 1, strikes), [100, 105]);
  assert.deepEqual(placeStrikes([-0.5, 0, 0.5], 101, 1, strikes), [95, 100, 105]);
  // no 0 leg and the forward between strikes: the sold legs sit either side of it
  assert.deepEqual(placeStrikes([-1, -0.5, 0.5, 1], 102, 1, strikes), [95, 100, 105, 110]);
  assert.deepEqual(placeStrikes([0.15, 0.65], 100, 10, strikes), [105, 110]);
  assert.deepEqual(placeStrikes([-0.15, -0.65], 100, 10, strikes), [95, 90]);
  // too few strikes for the legs: no answer rather than two legs on one strike
  assert.equal(placeStrikes([-1, -0.5, 0.5, 1], 105, 1, [100, 110]), null);
  assert.deepEqual(placeStrikes([-0.15, -0.65], 115, 10, [100, 110, 120]), [110, 100]);
  assert.equal(placeStrikes([-0.15, -0.65], 105, 10, [100, 110, 120]), null);
  assert.equal(placeStrikes([0], 100, 1, []), null);
  assert.deepEqual(placeStrikes([0, 0], 100, 10, strikes), [100, 100]);
});

test("butterfly wings are the same width, even on an uneven strike grid", () => {
  // Deribit-like grid: 2,000 apart below 60,000, 1,000 apart above
  const strikes = [];
  for (let k = 40000; k <= 80000; k += k < 60000 ? 2000 : 1000) strikes.push(k);
  const F = 60400, T = 10 / 365, iv = 50;
  const chain = { F, spot: F, T, atmIv: iv, strikes, quote: (kind, K) => ({ premium: optionPrice(kind, F, K, T, iv / 100), iv }) };
  const legs = buildPreset(PRESETS.find((p) => p.id === "butterfly"), chain, 1);
  const [lo, mid, hi] = legs.map((l) => l.strike);
  assert.equal(mid, 60000);
  assert.equal(mid - lo, hi - mid);
  const s = payoffStats(legs);
  assert.ok(netPremium(legs) > 0, "a butterfly costs money");
  assert.ok(pnl(legs, 30000) < 0 && pnl(legs, 90000) < 0 && pnl(legs, mid) > 0);
  assert.equal(s.unlimitedLoss, false);
});

test("every preset builds on a real-looking chain and matches its risk label", () => {
  const strikes = [];
  for (let k = 30000; k <= 100000; k += k < 60000 ? 2000 : 1000) strikes.push(k);
  const F = 61400, T = 25 / 365, iv = 55;
  const chain = { F, spot: 61300, T, atmIv: iv, strikes, quote: (kind, K) => ({ premium: optionPrice(kind, F, K, T, iv / 100), iv }) };
  for (const p of PRESETS) {
    assert.ok(VIEWS.some((v) => v.id === p.view), p.id);
    const legs = buildPreset(p, chain, 1);
    assert.equal(legs.length, p.legs.length, p.id);
    const ks = legs.filter((l) => l.kind !== "U").map((l) => l.strike);
    for (const k of ks) assert.ok(strikes.includes(k), `${p.id} strike ${k}`);
    // legs at different offsets land on different strikes, in the same order
    const opt = p.legs.filter((l) => l.kind !== "U");
    for (let i = 0; i < opt.length; i++) for (let j = 0; j < opt.length; j++) {
      if (opt[i].at < opt[j].at) assert.ok(ks[i] < ks[j], `${p.id}: legs ${i} and ${j}`);
    }
    const s = payoffStats(legs);
    if (p.risk === "unlimited") assert.ok(s.unlimitedLoss, p.id);
    else assert.ok(!s.unlimitedLoss && Number.isFinite(s.maxLoss), p.id);
    if (p.risk === "limited") assert.ok(-s.maxLoss < 0.5 * F, `${p.id} loss ${s.maxLoss}`);
    assert.equal(presetShape(p).length, 41);
  }
});

test("presets point the right way", () => {
  const strikes = Array.from({ length: 101 }, (_, i) => 50 + i);
  const chain = { F: 100, spot: 100, T: 30 / 365, atmIv: 60, strikes, quote: () => null };
  const at = (id, S) => pnl(buildPreset(PRESETS.find((p) => p.id === id), chain), S, 0);
  for (const id of ["long-call", "bull-call-spread", "bull-put-spread", "short-put"]) assert.ok(at(id, 130) > at(id, 70), id);
  for (const id of ["long-put", "short-call", "bear-put-spread", "bear-call-spread"]) assert.ok(at(id, 70) > at(id, 130), id);
  for (const id of ["iron-condor", "butterfly", "short-strangle", "short-straddle"]) assert.ok(at(id, 100) > at(id, 70) && at(id, 100) > at(id, 130), id);
  for (const id of ["long-straddle", "long-strangle"]) assert.ok(at(id, 100) < at(id, 70) && at(id, 100) < at(id, 130), id);
});

test("the 4 basics: a view of their own, in order, and every leg named as one", () => {
  assert.equal(VIEWS[0].id, "basics");
  assert.deepEqual(presetsFor("basics").map((p) => p.id), ["long-call", "short-call", "long-put", "short-put"]);
  assert.deepEqual(presetsFor("down").map((p) => p.id), PRESETS.filter((p) => p.view === "down").map((p) => p.id));
  for (const p of presetsFor("basics")) assert.equal(p.legs.length, 1, p.id);
  assert.equal(basicOf({ kind: "C", side: 1 }), "long-call");
  assert.equal(basicOf({ kind: "C", side: -1 }), "short-call");
  assert.equal(basicOf({ kind: "P", side: 1 }), "long-put");
  assert.equal(basicOf({ kind: "P", side: -1 }), "short-put");
  assert.equal(basicOf({ kind: "U", side: 1 }), "long-asset");
  assert.equal(basicOf({ kind: "U", side: -1 }), "short-asset");
  for (const b of Object.values(BASICS)) assert.ok(b.th && b.name && typeof b.long === "boolean");
});

test("tradeView frames every preset the way its card says", () => {
  const strikes = Array.from({ length: 101 }, (_, i) => 50 + i);
  const chain = { F: 100, spot: 100, T: 30 / 365, atmIv: 60, strikes, quote: () => null };
  const view = (id) => tradeView(buildPreset(PRESETS.find((p) => p.id === id), chain), 100).id;
  const want = {
    "long-call": "up", "bull-call-spread": "up", "protective-put": "up",
    "short-put": "not-down", "bull-put-spread": "not-down", "covered-call": "not-down",
    "long-put": "down", "bear-put-spread": "down",
    "short-call": "not-up", "bear-call-spread": "not-up",
    "iron-condor": "range", butterfly: "range", "short-strangle": "range", "short-straddle": "range",
    "long-straddle": "move", "long-strangle": "move",
  };
  for (const [id, v] of Object.entries(want)) assert.equal(view(id), v, id);
  // a collar with no net cost: held from 100, put 90 and call 110 at the same price -> wins above 100
  const U = (side, entry) => ({ kind: "U", side, qty: 1, entry });
  const P = (side, K, prem) => ({ kind: "P", side, qty: 1, strike: K, premium: prem, iv: 50 });
  const C = (side, K, prem) => ({ kind: "C", side, qty: 1, strike: K, premium: prem, iv: 50 });
  assert.equal(tradeView([U(1, 100), P(1, 90, 2), C(-1, 110, 2)], 100).id, "up");
  // holding the asset bought at today's price is "up", whatever the expiry's forward is
  assert.equal(tradeView([U(1, 100)], 100).id, "up");
  // two winning stretches with today's price inside one of them: it wins now, it must stay out of the band
  const avoid = tradeView([P(1, 120, 15), C(1, 130, 2)], 100);
  assert.deepEqual(avoid, { id: "avoid", from: 103, to: 147 });
  assert.equal(tradeView([P(1, 100, 4), C(1, 100, 4)], 100).id, "move");
  // the best it can do is $0: not "can't win" (it can't lose either)
  assert.equal(tradeView([C(1, 100, 5), C(-1, 100, 5)], 100).id, "zero");
  // the basic views match the 4 basics
  for (const p of presetsFor("basics")) assert.equal(view(p.id), BASICS[p.basic].view, p.id);
  // a range that doesn't hold today's price is a target; nothing to win = none; no legs = empty
  const call = (side, K, prem) => ({ kind: "C", side, qty: 1, strike: K, premium: prem, iv: 50 });
  const target = [call(1, 110, 3), call(-2, 115, 1), call(1, 120, 0.2)];
  const tv = tradeView(target, 100);
  assert.equal(tv.id, "target");
  assert.ok(tv.from > 110 && tv.to < 120);
  assert.equal(tradeView([{ kind: "P", side: 1, qty: 1, strike: 100, premium: 150, iv: 50 }], 100).id, "none");
  assert.equal(tradeView([], 100).id, "empty");
  assert.deepEqual(profitZones([call(1, 100, 5)]), [[105, Infinity]]);
});

test("frameTrade: long side pays, short side collects and needs collateral, risk named", () => {
  const strikes = Array.from({ length: 101 }, (_, i) => 50 + i);
  const chain = { F: 100, spot: 100, T: 30 / 365, atmIv: 60, strikes, quote: () => null };
  const frame = (id) => frameTrade(buildPreset(PRESETS.find((p) => p.id === id), chain), 100);
  const lc = frame("long-call");
  assert.ok(lc.paid > 0 && lc.collected === 0 && !lc.collateral && lc.rights === 1 && lc.obligations === 0);
  assert.equal(lc.risk.id, "capped");
  near(lc.risk.loss, lc.paid, 1e-9);
  const sc = frame("short-call");
  assert.ok(sc.collected > 0 && sc.paid === 0 && sc.collateral);
  assert.deepEqual(sc.risk, { id: "unlimited", by: "short-call" });
  const sp = frame("short-put");
  assert.equal(sp.risk.id, "crash");
  assert.ok(sp.collateral);
  assert.equal(frame("covered-call").risk.id, "crash");
  assert.equal(frame("bull-call-spread").risk.id, "covered");
  assert.equal(frame("iron-condor").risk.id, "covered");
  assert.equal(frame("collar").risk.id, "covered");
  assert.equal(frame("protective-put").risk.id, "capped");
  assert.equal(frame("long-straddle").risk.id, "capped");
  const ic = frame("iron-condor");
  assert.equal(ic.rights, 2);
  assert.equal(ic.obligations, 2);
  near(ic.collected - ic.paid, -netPremium(buildPreset(PRESETS.find((p) => p.id === "iron-condor"), chain)), 1e-9);
  assert.deepEqual(frameTrade([{ kind: "U", side: -1, qty: 1, entry: 100 }], 100).risk, { id: "unlimited", by: "short-asset" });
  // a short asset with a call spread on top: the open loss is the asset's, not the sold call's
  const C = (side, K, prem, qty = 1) => ({ kind: "C", side, qty, strike: K, premium: prem, iv: 50 });
  assert.deepEqual(frameTrade([{ kind: "U", side: -1, qty: 1, entry: 100 }, C(-1, 110, 3), C(1, 120, 1)], 100).risk, { id: "unlimited", by: "short-asset" });
  // a 1x2 call ratio: one sold call is bare
  assert.deepEqual(frameTrade([C(-1, 110, 3, 2), C(1, 120, 1)], 100).risk, { id: "unlimited", by: "short-call" });
  // money and size follow qty
  const two = frameTrade([C(1, 100, 5, 2)], 100);
  assert.equal(two.paid, 10);
  assert.equal(two.rights, 1);
  assert.equal(two.rightsQty, 2);
  near(two.risk.loss, 10, 1e-9);
  const fly = frameTrade(buildPreset(PRESETS.find((p) => p.id === "butterfly"), chain), 100);
  assert.equal(fly.obligations, 1);
  assert.equal(fly.obligationsQty, 2);
  assert.equal(frameTrade([], 100).risk.id, "none");
});

test("gold prices from Bybit: fields, missing quotes, expired rows", async () => {
  const row = (symbol, extra) => ({ symbol, markPrice: "12.5", bid1Price: "12", ask1Price: "13", markIv: "0.2941", underlyingPrice: "3641", indexPrice: "3640", openInterest: "1.3", ...extra });
  const body = {
    retCode: 0, retMsg: "OK",
    result: { list: [
      row("XAUT-1JAN99-3700-C-USDT"),
      row("XAUT-1JAN99-3700-P-USDT", { bid1Price: "0", markIv: "0", underlyingPrice: "3643" }),
      row("XAUT-1JAN99-3600-P-USDT", { underlyingPrice: "3642" }),
      row("XAUT-1JAN20-3500-P-USDT"),
      row("XAUT-2JAN99-3600-C-USDT", { underlyingPrice: "0", markPrice: undefined, markIv: undefined, indexPrice: "0" }),
      row("BTC-1JAN99-60000-C-USDT"),
      { symbol: 42 },
    ] },
  };
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      assert.match(String(url), /^https:\/\/api\.bybit\.com\/v5\/market\/tickers\?category=option&baseCoin=XAUT$/);
      return { ok: true, json: async () => body };
    };
    const m = await loadGold();
    assert.equal(m.coin, "XAU");
    assert.equal(m.spot, 3640);
    // the expired 1JAN20 row (strike 3500) is gone; 2JAN99 has no underlying price, so it uses the spot
    assert.deepEqual(m.expiries.map((x) => x.code), ["1JAN99", "2JAN99"]);
    const e = m.expiries[0];
    assert.equal(e.F, 3642);
    assert.deepEqual(e.strikes, [3600, 3700]);
    const e2 = m.expiries[1];
    assert.equal(e2.F, 3640);
    const bare = e2.rows.get("C:3600");
    assert.equal(bare.mark, 0);
    assert.equal(bare.iv, null);
    assert.equal(atmIv(e2), 20, "no IV anywhere: gold's own fallback");
    near(atmIv(e), 29.41, 1e-9);
    const c = e.rows.get("C:3700");
    assert.equal(c.mark, 12.5);
    near(c.iv, 29.41, 1e-9);
    const p = e.rows.get("P:3700");
    assert.equal(p.bid, null);
    assert.equal(p.iv, null);
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ retCode: 10001, retMsg: "bad" }) });
    await assert.rejects(loadGold(), /unexpected/);
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    await assert.rejects(loadGold(), /503/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("atmIv uses the nearest strike that has an IV", () => {
  const rows = new Map([["C:100", { iv: null }], ["P:100", { iv: null }], ["C:105", { iv: 40 }], ["P:105", { iv: 44 }], ["C:90", { iv: 99 }]]);
  assert.equal(atmIv({ F: 101, strikes: [90, 100, 105], rows }), 42);
  assert.equal(atmIv({ F: 101, strikes: [100], rows: new Map() }), 50);
});

test("niceTicks", () => {
  assert.deepEqual(niceTicks(0, 10, 5), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(niceTicks(-1234, 5678, 6), [0, 2000, 4000]);
  assert.deepEqual(niceTicks(-1234, 5678, 8), [-1000, 0, 1000, 2000, 3000, 4000, 5000]);
  assert.ok(!niceTicks(-5, 5, 4).some((v) => Object.is(v, -0)));
});

test("shared link: round trip and refusing junk", () => {
  const s = { c: "BTC", e: "26DEC26", b: 1, l: [{ k: "C", s: 1, q: 0.5, x: 62000, p: 1234.5, iv: 55.2, m: 1, vm: 0 }, { k: "U", s: 1, q: 1, en: 61000, m: 0 }] };
  assert.deepEqual(decodeState(encodeState(s)), s);
  assert.equal(decodeState("not base64 !!"), null);
  assert.equal(decodeState(encodeState({ ...s, c: "DOGE" })), null);
  assert.equal(decodeState(encodeState({ ...s, c: "XAU" })).c, "XAU");
  assert.equal(decodeState(encodeState({ ...s, e: "<img>" })), null);
  assert.equal(decodeState(encodeState({ ...s, l: [{ k: "C", s: 2, q: 1, x: 1, p: 1, iv: 1 }] })), null);
  assert.equal(decodeState(encodeState({ ...s, l: Array(9).fill(s.l[0]) })), null);
  assert.equal(decodeState(encodeState({ ...s, l: [{ ...s.l[0], q: Infinity }] })), null);
  assert.equal(decodeState("x".repeat(5000)), null);
});

// A small chain: strikes 80..120 step 5, forward 101, both sides quoted except a missing bid and a missing put.
function smallExp() {
  const strikes = [80, 85, 90, 95, 100, 105, 110, 115, 120];
  const rows = new Map();
  for (const k of strikes) {
    rows.set(`C:${k}`, { name: `X-C-${k}`, bid: k === 120 ? null : 2, mark: 2.5, ask: 3, iv: 60, oi: k === 100 ? 12.5 : 0 });
    if (k !== 85) rows.set(`P:${k}`, { name: `X-P-${k}`, bid: 1, mark: 1.5, ask: 2, iv: k === 80 ? null : 62, oi: 3 });
  }
  return { F: 101, strikes, rows };
}

test("chain rows: forward line, near window, ITM sides, delta from each strike's IV", () => {
  const exp = smallExp();
  const T = 30 / 365;
  const all = chainRows(exp, T);
  assert.equal(all.rows.length, 9);
  assert.equal(all.hidden, 0);
  assert.equal(all.rows[all.fwdAt].strike, 105); // first strike at or above F = 101
  const r100 = all.rows.find((r) => r.strike === 100);
  assert.ok(r100.callItm && !r100.putItm);
  near(r100.call.delta, optionGreeks("C", 101, 100, T, 0.6).delta, 1e-12);
  near(r100.put.delta, optionGreeks("P", 101, 100, T, 0.62).delta, 1e-12);
  assert.equal(r100.call.oi, 12.5);
  assert.equal(all.rows.find((r) => r.strike === 85).put, null);
  assert.equal(all.rows.find((r) => r.strike === 80).put.delta, null); // no IV: no delta
  assert.equal(all.rows.find((r) => r.strike === 120).call.bid, null);

  const nearRows = chainRows(exp, T, 2);
  assert.deepEqual(nearRows.rows.map((r) => r.strike), [95, 100, 105, 110]);
  assert.equal(nearRows.rows[nearRows.fwdAt].strike, 105);
  assert.equal(nearRows.hidden, 5);

  // Forward above every strike: the line goes under the last row.
  const high = chainRows({ ...exp, F: 130 }, T, 3);
  assert.deepEqual(high.rows.map((r) => r.strike), [110, 115, 120]);
  assert.equal(high.fwdAt, 3);
  // Forward below every strike.
  const low = chainRows({ ...exp, F: 50 }, T, 3);
  assert.deepEqual(low.rows.map((r) => r.strike), [80, 85, 90]);
  assert.equal(low.fwdAt, 0);
});

test("adding from the chain: new leg, same side adds, other side takes away, cancels, flips, full", () => {
  const add = (legs, side, qty = 1, kind = "C", strike = 100) => addChainLeg(legs, { kind, side, strike, qty }, 3);
  let legs = add([], 1);
  assert.equal(legs.length, 1);
  assert.deepEqual({ kind: legs[0].kind, side: legs[0].side, qty: legs[0].qty, strike: legs[0].strike }, { kind: "C", side: 1, qty: 1, strike: 100 });
  legs = legs.map((l) => ({ ...l, id: 7, premium: 3, editedPremium: true }));
  legs = add(legs, 1, 0.5);
  assert.equal(legs.length, 1);
  assert.equal(legs[0].qty, 1.5);
  assert.equal(legs[0].id, 7);
  assert.equal(legs[0].editedPremium, true); // same side: a typed price stays
  legs = add(legs, -1, 0.5);
  assert.equal(legs[0].side, 1);
  assert.equal(legs[0].qty, 1);
  legs = add(legs, -1, 3);
  assert.equal(legs[0].side, -1); // flipped to a sell of 2
  assert.equal(legs[0].qty, 2);
  assert.equal(legs[0].editedPremium, false); // a typed buy price no longer applies
  assert.deepEqual(add(legs, 1, 2), []); // bought back: gone
  // The put at the same strike is another contract; a coin leg is never touched.
  const mixed = [{ kind: "U", side: 1, qty: 1, entry: 100 }, ...add([], 1)];
  const withPut = add(mixed, 1, 1, "P");
  assert.equal(withPut.length, 3);
  assert.equal(add(withPut, 1, 1, "C", 105), null); // 3 legs already: no room
  assert.equal(add(withPut, 1, 1, "P").length, 3); // adding to an existing leg still works when full
});

test("snapStrikes: another expiry keeps the trade's shape, never two strikes on one, home strikes stay", () => {
  const pick = (wanted, strikes) => wanted.map((w) => snapStrikes(wanted, strikes).at.get(w));
  // All listed: nothing moves.
  assert.deepEqual(pick([3450, 3500], [3400, 3450, 3500]), [3450, 3500]);
  // 3450 not listed: plain nearest would put both on 3500; kept apart and in order instead.
  assert.deepEqual(pick([3450, 3500], [3400, 3500, 3600]), [3400, 3500]);
  assert.deepEqual(pick([3450, 3500], [3500, 3600, 3700]), [3500, 3600]);
  // An iron condor on a coarser grid stays four strikes in order.
  const ic = pick([90, 95, 105, 110], [80, 100, 120, 140]);
  assert.deepEqual(ic, [80, 100, 120, 140]);
  // Legs that share a strike (a straddle) still share one; duplicates in the input are fine.
  assert.deepEqual(pick([100, 100], [90, 110]), [90, 90]);
  // Too few listed strikes: nearest each, flagged.
  const few = snapStrikes([90, 95, 105], [100, 110]);
  assert.equal(few.shared, true);
  assert.equal(few.at.get(95), 100);
  assert.equal(snapStrikes([100], [90, 110]).shared, false);
  assert.equal(snapStrikes([], [1]).at.size, 0);
});

test("Greeks calculator: every Greek matches a finite difference of the price", () => {
  const F = 90000, K = 95000, T = 20 / 365, s = 0.55;
  for (const kind of ["C", "P"]) {
    const g = optionGreeksFull(kind, F, K, T, s);
    const old = optionGreeks(kind, F, K, T, s);
    near(g.delta, old.delta, 1e-12);
    near(g.gamma, old.gamma, 1e-15);
    near(g.price, optionPrice(kind, F, K, T, s), 1e-9);
    const p = (f, t, v) => optionPrice(kind, f, K, t, v);
    const d = (f, t, v) => optionGreeksFull(kind, f, K, t, v);
    const h = 1, dv = 1e-4, day = 1 / 365;
    near(g.delta, (p(F + h, T, s) - p(F - h, T, s)) / (2 * h), 1e-5);
    near(g.gamma, (d(F + h, T, s).delta - d(F - h, T, s).delta) / (2 * h), 1e-9);
    near(g.vega, (p(F, T, s + dv) - p(F, T, s - dv)) / (2 * dv) / 100, 1e-3);
    near(g.theta, (p(F, T - day / 100, s) - p(F, T + day / 100, s)) / (2 / 100), 1e-2); // per day, time passing
    near(g.vanna, (d(F, T, s + dv).delta - d(F, T, s - dv).delta) / (2 * dv) / 100, 1e-7);
    near(g.charm, (d(F, T - day / 100, s).delta - d(F, T + day / 100, s).delta) / (2 / 100), 1e-6);
    near(g.vomma, (d(F, T, s + dv).vega - d(F, T, s - dv).vega) / (2 * dv) / 100, 1e-4);
  }
  // Nothing left: value at expiry, delta 0 or ±1.
  const end = optionGreeksFull("P", 100, 110, 0, 0.5);
  assert.equal(end.price, 10);
  assert.equal(end.delta, -1);
  assert.equal(end.vega, 0);
});

test("trade Greeks: legs add up with side and qty, coin legs are delta only", () => {
  const T = 30 / 365;
  const legs = [
    { kind: "C", side: 1, qty: 2, strike: 100, premium: 5, iv: 60 },
    { kind: "P", side: -1, qty: 1, strike: 95, premium: 3, iv: 65 },
    { kind: "U", side: -1, qty: 0.5, entry: 100 },
  ];
  const g = tradeGreeks(legs, 101, T);
  const c = optionGreeksFull("C", 101, 100, T, 0.6);
  const p = optionGreeksFull("P", 101, 95, T, 0.65);
  for (const k of GREEK_KEYS) near(g[k], 2 * c[k] - p[k] + (k === "delta" ? -0.5 : 0), 1e-9);
  near(g.pnl, pnl(legs, 101, T), 1e-9);
  // An IV shift moves every option leg's IV, not the coin leg.
  const up = shiftIv(legs, 5);
  assert.equal(up[0].iv, 65);
  assert.equal(up[1].iv, 70);
  assert.equal(up[2], legs[2]);
  assert.equal(shiftIv(legs, -100)[0].iv, 0.1);
  near(tradeGreeks(legs, 101, T, 5).vega, 2 * optionGreeksFull("C", 101, 100, T, 0.65).vega - optionGreeksFull("P", 101, 95, T, 0.7).vega, 1e-9);
});

test("scenario grid: zero at no move / no IV change / today when the legs cost their model price", () => {
  const F = 100, T = 30 / 365;
  const premium = optionPrice("C", F, 100, T, 0.6);
  const legs = [{ kind: "C", side: 1, qty: 1, strike: 100, premium, iv: 60 }];
  const g = scenarioGrid(legs, { F, spot: F, T }, [-0.1, 0, 0.1], [-5, 0, 5], 0);
  near(g.rows[1].cells[1], 0, 1e-9);
  assert.ok(g.rows[2].cells[1] > 0 && g.rows[0].cells[1] < 0); // a long call gains when the price rises
  assert.ok(g.rows[1].cells[2] > 0 && g.rows[1].cells[0] < 0); // and when IV rises
  near(g.rows[2].S, 110, 1e-9);
  // Ten days later with nothing else moving, the long call has lost time value.
  const later = scenarioGrid(legs, { F, spot: F, T }, [0], [0], 10);
  near(later.T, T - 10 / 365, 1e-12);
  assert.ok(later.rows[0].cells[0] < 0);
  // Past expiry: the payoff at expiry.
  const end = scenarioGrid(legs, { F, spot: F, T }, [0.1], [0], 365);
  assert.equal(end.T, 0);
  near(end.rows[0].cells[0], 10 - premium, 1e-9);
});
