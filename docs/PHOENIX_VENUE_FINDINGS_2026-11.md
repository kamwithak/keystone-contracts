# Phoenix SOL-PERP: venue findings, 4 November 2026

A dated snapshot from the new venue monitor (`npm run phoenix:monitor`), plus the strategy re-run over the
venue's full history. Live readings are from 2026-11-04, 13:26 UTC unless stated. Capacity policy still lives in
[`KSUSD_CAPACITY_CAPS.md`](KSUSD_CAPACITY_CAPS.md), which has not been changed. The published backtest stays
pinned to 2026-09-30, and it still reproduces exactly.

## The short version

- **The strategy has kept working.** To 2026-11-03 it annualizes at 7.95% net on the published rates and 7.33%
  net on today's rates, against about 4.1–4.5% for plain lending. Max drawdown is under 0.4%.
- **Recent funding is carrying that.** Funding has averaged 15.0% APR since 1 October and was positive every day,
  against 3.53% over the 316 days before. The top 30 days supply 55% of all net funding.
- **The biggest venue risk is who pays that funding.** One owner holds 40% of open longs and five hold 71%.
  The short side is spread more evenly.
- **Liquidation mechanics look sound so far, with one gap.** Positions in this sample closed within about a minute
  of becoming due, and the tape shows no ADL or backstop event. The sample does not yet include February's
  moves, so it says nothing about the venue under real stress. One key performed every sampled liquidation.
- **Several inputs have moved** under the published model. See [what has moved](#what-has-moved).

## Strategy to date

Phoenix funding from the day after market inception to the last complete day: 2025-11-19 to 2026-11-03, 350 days.
Standard/parked only, same model as the canonical run.

| Run | Gross | Net | Max drawdown | Time hedged | Switches |
|---|---:|---:|---:|---:|---:|
| Published: to 09-30, lend 4.51%, stake 4.94%, threshold +0.12% | 7.84% | 7.19% | −0.314% | 57.9% | 4 |
| **To date, same rates** | **8.79%** | **7.95%** | −0.314% | 62.0% | 4 |
| **To date, today's rates:** lend 4.08%, stake 4.82%, threshold −0.23% | **8.14%** | **7.33%** | −0.361% | 79.1% | 6 |

$100 becomes $107.61 net on the published rates, or $107.02 on today's. The third row applies today's rates to the
whole window, which is a sensitivity test and not a history: the lending rate was not 4.08% all year.

The lower break-even hedges more days, and that does not help. It adds two switches and a worst month of −0.10%
(June 2026) where the published rates have no negative month. Holding the +0.12% threshold at today's rates gives
7.64% net, better than the re-derived threshold's 7.33%, because the extra hedged days in that band earn little.

Funding by month, as APR:

| Month | Mean | Days positive | | Month | Mean | Days positive |
|---|---:|---:|---|---|---:|---:|
| 2025-11 (from the 19th) | 4.45% | 92% | | 2026-05 | 12.58% | 94% |
| 2025-12 | 0.92% | 55% | | 2026-06 | 0.24% | 53% |
| 2026-01 | 1.48% | 74% | | 2026-07 | −0.06% | 55% |
| 2026-02 | −14.06% | 4% | | 2026-08 | 13.51% | 94% |
| 2026-03 | −3.46% | 35% | | 2026-09 | 22.05% | 100% |
| 2026-04 | 0.41% | 50% | | 2026-10 | 15.23% | 100% |

The whole-window mean is 4.64%, the median day 1.89%, and 66.6% of days are positive. Funding has long stretches
either side of zero, with a day-to-day autocorrelation of 0.87, which is why a 7-day rule works at all. Without its
30 best days the mean is 2.29%.

The model still treats funding as exogenous, so none of these figures carry the vault's own effect on the rate it
collects.

## Funding today

| Window | Mean APR | Median | p5 | p95 | Hours positive |
|---|---:|---:|---:|---:|---:|
| 24h | 10.23% | 11.22% | 8.5% | 11.3% | 96% |
| 7d | 12.60% | 12.11% | −0.9% | 20.3% | 93% |
| 30d | 15.39% | 15.23% | −0.9% | 32.7% | 92% |
| 90d | 17.61% | 16.21% | 1.1% | 36.7% | 95% |
| Since inception | 4.61% | 1.38% | −15.1% | 28.4% | 58% |

The vault would be hedged, at a 7-day mean of 12.62%. It has been in that state for 89 days on the published
threshold, after a longest parked stretch of 73 days. The current print is 0.6% of the per-interval cap.

The cap is set in quote lots per base lot (2125 today), so as a percentage it moves with the price: 0.229% at today's
mark. `fetch-phoenix-daily-funding.ts` still quotes an older 0.1611%, which cannot be dated closely enough to say whether
the cap itself has changed.

## Capacity

From `npm run phoenix:capacity`, three readings the same day:

| Time (UTC) | OI | OI limb (15%) | Volume limb (25% of 30d median) | Hedge capacity |
|---|---:|---:|---:|---:|
| 06:30 | $6.38M (68,633 SOL) | $958k | $3.01M | $958k |
| 06:48 | $6.14M (66,111 SOL) | $932k | $3.01M | $932k |
| 13:26 | $5.85M (63,058 SOL) | $878k | $3.01M | **$878k** |

- OI still binds, by 3.4×. The 30-day median day is now $12.03M, more than double the September figure.
- The published $500k cap fits, at 8.5% of OI. It would be the sixth-largest short owner.
- The $1M tier's gate of about $6.1M OI was met at the start of this reading and lost by the end of it. OI fell 8%
  in seven hours, which is the case for the capacity note's "sustained growth, not a spike" condition.

## OI concentration

Every position was read off the chain. The result reconciles to the venue's reported OI on each read: longs 63,059.69,
shorts 63,059.69, venue 63,057.77, a few slots apart. There are 649 positions.

| By owner | Owners | Top 1 | Top 3 | Top 5 | Top 10 | Effective holders |
|---|---:|---:|---:|---:|---:|---:|
| Longs | 489 | **40.4%** | 63.3% | 71.2% | 81.1% | 5.0 |
| Shorts | 159 | 15.9% | 38.4% | 58.5% | 80.9% | 12.0 |

"Effective holders" is 1/HHI: how many equal-sized holders would be this concentrated.

The vault is paid by longs, so the top line is a dependency on one account's decision. That owner is about 25,000
SOL (roughly $2.4M), in a cross account that also holds other markets. When it was read at 06:30 its SOL liquidation
price was $79.82, about 14% under the mark. If it were liquidated the venue would have to sell about a fifth of a
median day's volume, at no more than 5,000 SOL per liquidation order. That is an inference from the parameters, not
something observed, and owners are grouped by signing key, so one entity using several keys would look less
concentrated than it is.

Distance to liquidation, as a share of each side (99% of OI assessed):

| SOL move against the position | Longs | Shorts |
|---|---:|---:|
| Already past | 0.0% | 0.0% |
| 0–2% | 0.0% | 0.0% |
| 2–5% | 8.2% | 0.4% |
| 5–10% | 21.3% | 0.5% |
| 10–20% | 54.0% | 52.8% |
| Over 20% | 15.0% | 45.7% |

The two sides differ a lot. Close to a third of longs are within 10% of liquidation, against under 1% of shorts. A
selloff is the scenario that forces selling here, and it is also the one where ADL would land on profitable shorts,
which is what the vault's hedge would be.

## Liquidations and lag

The tape below covers 2026-09-15 to 2026-11-04. Full history is still being collected.

| Window | Events | Closed | Longs | Shorts | Largest | ADL or backstop |
|---|---:|---:|---:|---:|---:|---:|
| 24h | 32 | $117k | $109k | $8k | $21k | 0 |
| 7d | 307 | $1.69M | $1.65M | $41k | $117k | 0 |
| 30d | 992 | $6.12M | $5.96M | $159k | $407k | 0 |

97% of the last 30 days' liquidated value was long positions, in line with the distance table above. Every forced
close on this tape was a plain market liquidation.

Lag is how long a position sat past its trigger before the liquidation landed. **This is an early sample of 23
events, from September and October, so treat it as a direction and not a measurement:**

- Median lag is 0–38 seconds, p90 is 1–61 seconds, and the longest is at most 85 seconds. Each is a range because
  the mark is only available in 1-minute candles.
- Equity at liquidation was 1.68% to 2.09% of notional from p10 to p90, median 1.94%, with maintenance at 2.00%.
  Nothing was fitted to produce that, and it is the main evidence the reconstruction is correct.
- None of the 23 closed with negative equity.
- All 30 sampled events came from one liquidator key. We do not know who runs it. If it stopped, there is no
  evidence yet of a second one that would take over.
- 7 of the 30 were rejected: 3 duplicated another event's sequence, 2 had a mark that never reached the
  reconstructed trigger, 1 had another market open, and 1 had no attributable funding.

## What has moved

None of these were changed in the code or the published docs. They are for whoever next re-derives the model.

| Input | In the repo | Measured now | Effect |
|---|---|---|---|
| USDC lending, 7-day median | 4.51% | 4.08% | Lowers the fee hurdle and the parked floor |
| jitoSOL APY | 4.94% | 4.82%, over 60 days and 48 epochs | Slightly lowers the hedged leg |
| Funding break-even | +0.12% | −0.23% at those two rates | Hedging now beats parking at slightly negative funding, before the band |
| jitoSOL step and epoch length | about 2.08 bp, 136,794 s | about 1.63 bp, 108,681 s | The per-epoch figures in the backtest's comments are out of date |
| Funding period | 24h | 8h, changed after 2026-10-13 | APRs unaffected, since they annualize off the hourly interval. Nothing public says what it does to the rate |
| SOL max leverage | 15× (capacity note) | 25×, so maintenance is 2.0% of notional | Thinner margins across the book |

## One check for the vault itself

A trader that rests orders gets activated: its live position moves to Phoenix's shared buffer and its own account
goes stale without being cleared. On 4 November, 37 such accounts held about 17,000 SOL of stale positions.

The program (`read_trader_base_lots`, `read_trader_position`) and the keeper (`decodeTraderPosition`) read only the
trader's own account. That should be correct today, because the vault only sends market orders and the venue's trader
view lists those as available without activation. It does mean **resting a single order from the vault's trader account
could leave NAV reading a stale position, with no error.** Activation was not tested on a fork. That needs a guard, or at
least a test, if limit orders are ever considered for the hedge.

## How this is measured, and its limits

- **Positions:** all ~69,000 trader accounts, plus the shared buffer and trader index. Neither buffer layout is in
  the Rise SDK; they were read off the accounts, and the exact reconciliation is the evidence for them. Every read
  re-checks it and raises an alert if it fails.
- **Lag:** from the post-close sweep where one exists, otherwise from the account's ledger, then located on 1-minute
  mark candles. Events that fail the checks are rejected rather than reported.
- **History the venue does not keep:** OI history lasts about an hour and concentration has none, so those series
  start now, in `scripts/phoenix/data/book_samples.jsonl`.
- **Alert thresholds** are judgment calls, listed under `LIMITS` in `scripts/phoenix/monitor.ts`. Nothing says what
  a safe concentration is, so tune them against the series as it builds.
- **`--watch`**, which times positions past maintenance directly, has not yet seen a real liquidation, and its test
  runs were unreliable: a ~25 MB scan on the public RPC, on a machine that was also sleeping, so the cause is not
  established. Use a private `SOLANA_RPC_URL` and an always-on host.

```
npm run phoenix:monitor                        # all panels
npm run phoenix:monitor -- --backfill          # walk the tape to inception
npm run phoenix:monitor -- --lag-sample=200    # reconstruct lag for a sample of events
npm run phoenix:monitor -- --watch=30          # live, needs a private RPC
```

The strategy runs, for reference:

```
npx tsx scripts/simulations/backtest-v2-daily.ts --no-reverse --start=2025-11-19 --end=2026-11-03

LEND_APR=0.0408 STAKE_APY=0.0482 STD_THRESHOLD=-0.0023 HURDLE_APR_BPS=408 \
  npx tsx scripts/simulations/backtest-v2-daily.ts --no-reverse --start=2025-11-19 --end=2026-11-03
```
