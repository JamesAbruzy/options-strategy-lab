# Options Builder & Strategy Lab

Options are hard to read. This turns them into a guided flow: say what you think the price will do, pick a strategy, and see in plain words what you pay, what you can win, and what you can lose. Then test the idea on years of price history before any money is used.

**Research only.** It reads public market data. It places no orders and needs no account or API key.

![Options Builder](docs/builder.png)

## What is inside

| Page | What it does |
|---|---|
| **Options Builder** (`index.html`) | Six market views, 17 ready strategies, a live options chain, and the profit and loss chart. Every trade is explained in one sentence, with its risk. BTC, ETH, and gold |
| **Greeks Calculator** (`greeks.html`) | Shows how one option, or the whole trade, reacts to price, time, and volatility |
| **Strategy Lab** (`lab.html`) | Six income strategies: covered call, cash-secured put, wheel, short strangle, iron condor, funding carry. Backtest since 2021, or simulate hundreds of possible next years |
| **Strategy Dashboard** (`dashboard.html`) | 273 strategy variants tested by the same rules, including the ones that lose |

![Strategy Dashboard](docs/dashboard.png)

## Design choices

- **Start from the user's view, not from the product.** The first question is "What do you think the price will do?", not "Which strike?".
- **Risk is always visible.** Each strategy card carries a risk label, and the result names the largest loss.
- **Honest results.** Backtests count fees, spread, and margin. A variant "holds up" only if it gains in both the early and the later years and survives lower option prices.
- **Limits are stated.** Option prices in the backtests are modelled from a volatility index, not taken from real quotes. Past results do not predict future ones.

## Run it

Needs Python 3 for the local server and Node.js 22 or newer for the npm commands. There is nothing to install.

```sh
npm start            # then open http://127.0.0.1:5775
npm test             # 74 tests
npm run gold-data    # once, only for gold in the Strategy Lab
```

The last command downloads CBOE's public gold volatility index, which is not copied into this repository.

The "Paper trade" tab in the Strategy Lab needs a separate server job that is not part of this repository, so it shows no data here.

## How it was made

James Srisuphan defined the problem, scope, user flow, and rules, and directed and tested the build. The code was written with an AI coding tool (Claude Code).

Plain HTML, CSS, and JavaScript, with no framework. Market data comes from the public APIs of Deribit and Bybit.

Not financial advice.
