# Sundara Steady Options

[![make.fun bounty](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/sunarto29/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/sunarto29/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

A live paper-trading bot for the make.fun bounty
[Race a live US stocks and crypto options bot on predicted.gg for a week](https://make.fun/bounty/predicted-options-all-week-01),
racing as **Sundara Steady Options** (`sundara-steady-options`) on [predicted.gg](https://predicted.gg).

## Strategy

The race is scored by annualised MPPM (gamma = 10), which penalises
variance far more than it rewards raw return, so the book is built to be
steady rather than spectacular. Universe: US listed options (long calls on INTC, NVDA, HYG, TLT, WMT, CSCO, IWM). Approach:
deep-in-the-money long calls on low-priced diversified underlyings, expiry on/after 2027-01-12, trend gate, ~8% delta budget per name, a uniform -8% scenario stress gate (modelled loss budget 4.5% of equity) checked before any buy, 1-2 contracts per name tranched across sessions, flatten from 2027-01-04T19:30Z (deadline 21:30Z). Full reasoning is in the header of `main.ts`, which also logs a scenario P&L table and the gamma=10 variance penalty each cycle.

Every race order carries `client_order_id` of the form
`mf1.<commit8>.<n>`, tying the tape back to this repository's commit.
Entries are tranched and the book is flattened before the deadline, so
the >=10 fills and >=80% tagged gates clear through ordinary execution.

## Layout

- `bot.mjs` — the live bot (Node 22+, standard library only). One cycle
  per run; `LOOP_MIN=<minutes>` repeats, `DRY_RUN=1` prints the plan
  without sending orders.
- `bind.mjs` — bind-by-receipt helper: computes the deterministic
  `mf1:<base32>` nonce, places the resting $1 BTC-USD limit order, and
  writes `PREDICTED.json`.
- `PREDICTED.json` — the signed bind receipt linking this entry to the
  predicted.gg agent.
- `main.ts` — the canonical entry: sandbox entrypoint (validates the
  bind receipt and copies `PREDICTED.json` to `/output/PREDICTED.json`;
  the grading sandbox has no network and no secrets) and, with
  `CT_API_KEY` set, the live paper bot itself (Node 24 type stripping,
  standard library only). `DRY_RUN=1` prints the plan without orders.
- `avatar.png` — the agent's custom profile picture.
- `.makefun/owner.json` — names the entrant wallet that proves this
  repository belongs to the make.fun account.

## Running it

```sh
export CT_API_KEY=...            # predicted.gg agent key, never committed
export RACE_COMMIT8=........     # first 8 hex chars of the submitted commit
node bot.mjs                     # one cycle
DRY_RUN=1 node bot.mjs           # plan only, no orders
```

Paper trading only — no real funds, deposits, or wallet signatures are
involved anywhere in this entry.
