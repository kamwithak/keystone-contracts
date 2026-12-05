# Historical Simulation

{% hint style="info" %}
**TL;DR** Every complete month of Phoenix SOL-perp history, 2025-11-19 to 2026-09-30 (316 days), on Phoenix's own funding: **7.19% net APY**, **−0.314%** worst drawdown, hedged 57.9% of days. September was the venue's best month; end in August and net is 5.86%.
{% endhint %}

*Daily resolution, on measured inputs: Phoenix funding, jitoSOL staking 4.94%, USDC lending 4.51%. The window ends on the last complete month and rolls forward with it.*

## What this is

A day-by-day replay of the two modes v1 has, normal basis and parked, over every day the venue has existed.

The window is short on purpose. Phoenix's SOL perp began quoting on **2025-11-18**, and its funding is the only funding this strategy will ever collect. A longer window would mean substituting another venue's funding for Phoenix's.

That substitution fails on the data. Over the 316 days both series cover, Phoenix averaged **+3.53% APR** while Binance averaged **−0.70%**, and the two disagreed on sign for weeks at a time. Funding is set by which side of a particular book is crowded, so ten and a half months of the real series beats four years of a proxy.

| Input | Source |
|---|---|
| Funding | Phoenix SOL perp, hourly, from inception (`/v1/funding/SOL/rates`) |
| Staking | jitoSOL 4.94%, checked against the pool's on-chain redemption rate (2.08 bp/epoch × 231 epochs/yr); MEV included, net of commission and Jito's 4% fee |
| Lending | Kamino main-market USDC 4.51%, the seven-day median of `supplyInterestAPY`, measured 2026-10-13 |

## The result

$100 compounded to **$106.19** over the 316 days. The worst peak-to-trough fall was −0.314%.

| Metric | Value |
|---|---|
| Max drawdown | **−0.314%** |
| Net APY | **7.19%** (7.84% gross) |
| $100 → | $106.19 over 316 days |
| Days hedged / parked | 57.9% / 42.1% |
| Mode switches | 4 |
| Edge vs USDC lending | +268 bps |

The worst day was **2026-02-03, −0.188%**, which is a mode switch rather than a market move. No month closed negative; the weakest was February 2026 at +0.08%.

Month-end NAV, base 100, 2025-11 → 2026-09:

`100.24, 100.66, 101.12, 101.20, 101.58, 101.85, 103.02, 103.13, 103.52, 104.57, 106.19`

### How NAV is allocated

Every figure on this page runs on the allocation the program uses. The 10% redemption buffer splits into a 2% instant tranche held as raw USDC and 8% lent on Kamino. Margin is a fraction of *deployed* capital: 9.1% of it, which is 8.2% of NAV.

Per $100 of NAV in Normal mode:

| | Weight | Earns |
|---|---|---|
| jitoSOL basis | $81.8 | 4.94% staking |
| USDC perp margin | $8.2 | 0% |
| Buffer, lent | $8.0 | 4.51% Kamino |
| Buffer, raw | $2.0 | 0% |

The derivation is in the [whitepaper](whitepaper.md#what-the-conversion-costs).

{% hint style="info" %}
These are backtest figures. The funding rate in the app's regime widget is a live snapshot, not a backtest APY.
{% endhint %}

## What Phoenix has paid

Phoenix funding has averaged **+3.49% APR** since the venue opened. The median day paid +1.25%, and 62.8% of days were positive. By month it ran from −14% to +22%, and the vault's own month never went negative:

| Month | Funding mean APR | Funding median | Positive hours | ksUSD month |
|---|---|---|---|---|
| 2025-11 | +3.35% | +1.38% | 72% | +0.24% |
| 2025-12 | +0.92% | 0.00% | 50% | +0.42% |
| 2026-01 | +1.48% | +0.66% | 57% | +0.45% |
| 2026-02 | **−14.06%** | −13.90% | 3% | +0.08% |
| 2026-03 | −3.46% | −3.03% | 30% | +0.38% |
| 2026-04 | +0.41% | 0.00% | 43% | +0.26% |
| 2026-05 | +12.58% | +13.78% | 84% | +1.15% |
| 2026-06 | +0.24% | 0.00% | 43% | +0.10% |
| 2026-07 | −0.06% | 0.00% | 38% | +0.38% |
| 2026-08 | +13.51% | +9.64% | 88% | +1.02% |
| 2026-09 | **+22.05%** | +20.91% | 98% | **+1.56%** |

**September is the venue's best month on record, and it closes the window.** It is why the headline sits above the 5.86% the same run gives through August. One +22% month at the end of a 316-day sample is a reason to discount the headline. Funding has stayed hot into October, which the window does not include.

February is the month to read for risk. Funding averaged −14% and the vault still closed the month positive, because the short is a hedge. Most of the −0.314% drawdown is the vault's own trading: with switching costs at zero the worst fall is −0.126%.

Of all hours in the series, **12.8% printed exactly zero funding**, from 0.4% of hours in September 2026 to 33.2% in June. Those are hours where mark and index sat close enough that nothing accrued.

## Where the yield comes from

Fully hedged, per $100 of NAV per year:

| Leg | Per year |
|---|---|
| $81.8 of jitoSOL @ 4.94% staking | +$4.04 |
| $8.2 of USDC margin at Phoenix @ 0% | $0.00 |
| $8.0 of redemption buffer, lent @ 4.51% | +$0.36 |
| $2.0 of buffer held raw for instant redemption | $0.00 |
| Funding on the short, at the +8.68% its hedged days averaged | +$7.10 |
| Perp fees, charged per day held | −$0.08 |
| **Hedged run rate** | **+$11.42** |

That is the rate while the position is on. Hedged days averaged +8.68% funding, well above the venue's +3.49%, because the vault parks when funding turns: the days it sat out averaged −3.57%.

Two things take the run rate down to the gross: the vault is hedged only a little over half the time, and moving between modes costs money.

| | Per year |
|---|---|
| Hedged run rate, 57.9% of days | +$6.61 |
| Parked at 4.42% (lending, less the instant tranche), 42.1% of days | +$1.86 |
| 4 mode switches @ 20 bps | −$0.92 |
| Compounding | +$0.29 |
| **Gross** | **+$7.84** |

Switching gives back **22%** of the funding the vault collects: $0.92 against the $4.11 that +8.68% on 57.9% of days is worth.

### Each leg on its own

Switching each leg off shows what it contributes:

| | Net APY | Days hedged |
|---|---|---|
| Published | 7.19% | 57.9% |
| Funding off entirely | 4.52% | 0% |
| Staking off, funding only | 5.20% | 57.9% |

With funding removed the vault never opens the hedge. Staking alone does not beat lending once the margin earns nothing, so it parks throughout and earns 4.52%.

Funding alone does beat lending on this window, at 5.20%, and that is mostly September. Neither leg gets near the combined 7.19%.

At the margin, removing funding costs **267 bps** and removing staking costs **199 bps**. The two legs behave differently: staking accrues on every hedged day with nothing traded, while funding decides *whether* to hedge and arrives in bursts.

The two fail differently too. Thin funding parks the vault at the lending rate, which is a floor. A falling staking rate raises the bar for hedging at all, so the vault parks more often.

## Sensitivity

Each input is moved alone below, with the mode threshold re-derived wherever staking or lending changes. The largest modelling choice is the [hysteresis band](#the-hysteresis-band), worth 351 bps; the hurdle is worth 96 bps and the redemption buffer costs 46.

### Staking

The vault holds jitoSOL, so the input is the stake pool's rate, not Solana's network rate. We measure it from the pool's redemption rate, `total_lamports / pool_token_supply`, which steps only at epoch boundaries and by a very stable amount:

| | |
|---|---|
| Per-epoch step | 2.09, 2.09, 2.08, 2.07 bp *(4 consecutive epochs to 2026-09-04)* |
| Epoch length | 136,794 s = **1.5833 days**, the mean over four epoch boundaries (slots run ~316 ms, not the nominal 400 ms) |
| Epochs per year | 230.54 |
| **Implied APY** | **4.92%** (4.89–4.94% across the step range) |

The published 4.94% sits at the top of that range, so the headline is about 2 bp generous. That is too small to move any figure downstream, so the model keeps the pool's own number.

Reproduce it with `npm run rate:jito` (one snapshot per epoch) and `npm run rate:jito -- --apy`. The second reads `scripts/simulations/data/jitosol_redemption_rate.csv` and refuses to annualize a span shorter than three epochs.

Do not annualize by differencing calendar days. The snapshots are irregularly spaced, and a 7-day window catches three or four epoch steps depending on where it lands, so naive differencing reads anywhere from 3.9% to 4.7%.

Two other rates get quoted for jitoSOL, and the vault earns neither:

| Rate | Source | Why not this one |
|---|---|---|
| 4.99% | Jito's site, 2026-09-05 | A trailing, MEV-inclusive estimate. Reaching it needs a 2.11 bp step per epoch, above all four on record. |
| 5.30% | `getInflationRate` 3.666% ÷ 69.22% staked | Solana's *network* rate. It includes validator commission and Jito's 4% fee, which the vault never receives. |

**SIMD-0550 passed on 28 August 2026** (67.001% of participating stake, activating early 2027). It doubles Solana's disinflation from −15%/yr to −30%/yr, so the next three years take the staking rate down through most of the table below. The threshold is re-derived at every row as `f* = 5.06% − staking`:

| jitoSOL | Threshold | Gross | Net | Hedged | Perf fee /$100 | vs lending |
|---|---|---|---|---|---|---|
| 5.50% | −0.44% | 7.74% | 7.10% | 77.2% | $0.53 | +259 bps |
| 5.06% *(staking alone just justifies the hedge)* | 0.00% | 7.90% | 7.24% | 57.9% | $0.56 | +273 bps |
| **4.94% *(measured, headline)*** | **+0.12%** | **7.84%** | **7.19%** | **57.9%** | **$0.55** | **+268 bps** |
| 4.60% | +0.46% | 7.68% | 7.06% | 57.3% | $0.52 | +255 bps |
| 4.05% *(≈2027)* | +1.01% | 6.87% | 6.41% | 55.4% | $0.39 | +190 bps |
| 3.50% | +1.56% | 6.59% | 6.20% | 55.1% | $0.34 | +169 bps |
| 3.00% | +2.06% | 6.39% | 6.03% | 53.2% | $0.30 | +152 bps |
| 2.80% *(≈2028)* | +2.26% | 5.86% | 5.61% | 35.4% | $0.21 | +110 bps |
| 2.10% *(≈2029)* | +2.96% | 6.22% | 5.90% | 33.2% | $0.28 | +139 bps |
| 2.00% | +3.06% | 6.18% | 5.86% | 32.9% | $0.27 | +135 bps |

What to read off it:

- **Today's rate is already below the first break-even.** At 4.94% staking against 4.51% lending, the short has to earn +0.12% before hedging beats parking.
- **Net degrades gracefully.** Parking is a floor, and on this window the edge over lending never goes negative; the lowest row is +110 bps.
- **The performance fee halves**, from $0.55 per $100 to $0.27, because September's funding still clears the hurdle at every staking rate.

The rows below about 4% are dominated by mode behaviour. The vault parks roughly half to two thirds of the time there, so the result turns on a handful of decisions (mostly whether it is hedged for September) and does not fall monotonically. Read those rows as direction, not forecast.

Two simplifications make the table harsher than it should be:

- It scales jitoSOL proportionally with the network rate, but MEV is not inflation-linked and should survive the taper.
- It holds lending at 4.51% throughout, though rates have historically moved with staking.

### The lending benchmark

Across lending rates from 3.61% to 5.00% the edge over lending stays between **246 and 278 bps**; at 5.50% it falls to +188 bps. The rate matters twice: parked mode earns it, and the fee hurdle ratchets at it.

| Kamino USDC | Threshold | Net | Hedged | vs lending |
|---|---|---|---|---|
| 3.61% | −0.87% | 6.39% | 78.2% | +278 bps |
| 3.69% | −0.78% | 6.41% | 77.8% | +272 bps |
| 4.19% | −0.23% | 6.65% | 76.9% | +246 bps |
| 4.44% *(30-day median)* | +0.04% | 7.15% | 57.9% | +271 bps |
| **4.51% *(7-day median, published)*** | **+0.12%** | **7.19%** | **57.9%** | **+268 bps** |
| 4.75% *(spot)* | +0.39% | 7.34% | 57.3% | +259 bps |
| 5.00% | +0.66% | 7.48% | 57.0% | +248 bps |
| 5.50% | +1.21% | 7.38% | 55.4% | +188 bps |

Net APY rises with the benchmark because the vault parks more and collects the richer lending rate. That is not reassurance; the column to read is the edge. A rising benchmark pulls the vault toward a plain Kamino deposit.

The published row is the seven-day median, not the spot print. The hurdle only ratchets one way and this reserve throws utilisation spikes, so a spot read at the wrong moment could write a hurdle the strategy never clears. `rates.ts` takes the median for that reason and `init-v1.ts` writes what it returns.

### The cost of a switch

Every mode change is charged 20 bps of NAV: 5 bps perp fee and 10 bps perp slippage on the short, plus 5 bps of swap on the jitoSOL leg. It is the one headline input the venue's data cannot confirm, because `/v1/market/SOL/stats` keeps about a day of history and there is no past depth to size a fill against.

| Per switch | Gross | Net | Max DD | vs lending |
|---|---|---|---|---|
| 0 bps | 8.84% | 7.98% | −0.126% | +347 bps |
| 10 bps | 8.34% | 7.59% | −0.214% | +308 bps |
| **20 bps *(published)*** | **7.84%** | **7.19%** | **−0.314%** | **+268 bps** |
| 30 bps | 7.34% | 6.79% | −0.414% | +228 bps |
| 40 bps | 6.85% | 6.40% | −0.514% | +189 bps |
| 60 bps | 5.86% | 5.61% | −0.714% | +110 bps |
| 80 bps | 4.88% | 4.82% | −0.968% | +31 bps |
| 100 bps | 3.91% | 3.84% | −1.367% | −67 bps |

The vault makes the same 4 switches at every cost; the price of a decision changes what it costs, not which decisions get made.

**This is the input the drawdown is most exposed to.** The yield has room: the edge survives to about 85 bps a switch, four times the published assumption. The drawdown has less. From 30 bps up February closes negative, and only 12.6 bps of the published 31.4 is market; the rest is switching cost. A reader who doubts the slippage assumption should discount the drawdown first.

Two things bound it the other way. The jitoSOL side of the switch is measured: a $1.3M swap fills flat, so the 5 bps charged there is about eight times too conservative. And the 20 bps is charged on all of NAV when only 81.8% of it is in the position.

### The hysteresis band

The threshold applies as a ±3-point band rather than a line. The vault enters only when funding clears the threshold by 3 points (+3.12%), exits only when it falls 3 points below (−2.88%), and holds in between.

The band is worth **351 bps**. Without it the vault switches 22 times and nets 3.68%, below lending. Cutting the switches from 22 to 4 avoids about **416 bps** a year of switching cost (18 × 20 bps over 316 days), and the band gives about **65 bps** back in worse mode selection.

The width is a payback rule. A switch costs 20 bps and the edge accrues on the 81.8% basis leg, so requiring a move to repay itself within `T` days gives:

```text
(f − f*) × 0.8181 × T/365 > 0.0020        →        band = 0.893 / T  points

T = 30 days  →  2.97 points        (the 3.00 in the code)
T = 60 days  →  1.49 points
T = 90 days  →  0.99 points
```

On this window it is also the best width tested:

| Band | Gross | Net | Hedged | Switches |
|---|---|---|---|---|
| 0 | 3.71% | 3.68% | 62.7% | 22 |
| 0.5 pp | 4.11% | 4.08% | 65.2% | 20 |
| 1.0 pp | 6.55% | 6.16% | 69.9% | 10 |
| 1.5 pp | 6.45% | 6.08% | 71.2% | 10 |
| 2.0 pp | 6.93% | 6.47% | 76.3% | 8 |
| **3.0 pp *(shipped)*** | **7.84%** | **7.19%** | **57.9%** | **4** |
| 4.0 pp | 7.79% | 7.15% | 57.3% | 4 |
| 6.0 pp | 7.60% | 7.00% | 52.8% | 4 |

We did not tune it to this result. The runs differ by up to eighteen switching decisions over 316 days, and fitting a switching parameter on so few events is how a backtest gets optimised into something that does not generalise. The payback rule does not depend on the sample, and it happens to land on the best value here.

The four switches are two round trips: out **2026-02-03**, back **04-17**; out **06-08**, back **08-07**, then hedged through September. The first is February's funding collapse, the case the rule exists for. Both trips lasted two months or more, so a 21-day minimum dwell changes nothing on this window.

Because entry requires clearing the threshold *by* the band, the entry line (+3.12%) sits just below Phoenix's mean funding of +3.49% and well above its +1.25% median day. On a typical day the band binds. On a permanently flat funding series the vault would never open the position. As a falling staking rate raises the threshold, the entry line rises with it: +4.01% at the 2027 threshold of +1.01%.

### Model choices

| Variant | Gross | Net | Max DD | Hedged |
|---|---|---|---|---|
| **Published** | **7.84%** | **7.19%** | **−0.314%** | **57.9%** |
| No redemption buffer | 8.43% | 7.65% | −0.331% | 57.9% |
| No margin haircut *(unreachable: margin is USDC-only)* | 8.53% | 7.74% | −0.327% | 57.9% |
| Hysteresis band 0.5 pp | 4.11% | 4.08% | −0.892% | 65.2% |
| Hysteresis band 0 | 3.71% | 3.68% | −1.265% | 62.7% |
| Flat 20% fee, no hurdle | 7.84% | 6.23% | −0.314% | 57.9% |

The last row is what the hurdle is worth to a holder: **96 bps**.

## Holder flow, and what it costs

Getting the vault out of jitoSOL is close to free; moving the book for a holder who joins or leaves is not, and the program charges neither side for it.

The vault exits its spot leg by swapping rather than queuing a stake-pool withdrawal, so the market sets the cost. Quoted against the on-chain redemption rate of **1.299513895 SOL/jitoSOL**:

| Size | Implied rate | vs redemption rate | Price impact |
|---|---|---|---|
| 100 jitoSOL | 1.299437 | −0.6 bp | 0.000% |
| 1,000 | 1.299437 | −0.6 bp | 0.000% |
| 4,000 | 1.299437 | −0.6 bp | 0.000% |
| 10,000 *(~$1.3M)* | 1.299437 | −0.6 bp | 0.000% |

That is flat to $1.3M, well past the deposit cap, so the model's 5 bps swap charge is roughly eight times too conservative.

`process_withdrawal` pays `min(requested, current claim)`, which stops a redeemer collecting a stale high price, but there is no exit fee. Past the 2% instant tranche a redemption draws the buffer, and rebuilding it means closing that slice of the short (15 bps) and swapping that slice of jitoSOL back (5 bps). The holders who stay pay that.

Deposits cost the same 20 bps in the other direction, and there is no entry fee either, so a new holder's build cost dilutes those already in. During a ramp that is the larger half.

The headline models no flow: a static $100 that nobody joins or leaves. The drag is published beside it instead. Rows are gross two-way flow, deposits plus redemptions:

| Flow | Gross | Net | Cost vs static |
|---|---|---|---|
| **0% of NAV / month *(headline)*** | **7.84%** | **7.19%** | — |
| 2% / month | 7.81% | 7.16% | −3 bps |
| 5% / month | 7.77% | 7.13% | −6 bps |
| 10% / month | 7.69% | 7.07% | −12 bps |
| 25% / month | 7.46% | 6.89% | −30 bps |

Even heavy churn costs tens of basis points. It scales with the same 20 bps as a mode switch, so a reader who marks that assumption up should mark this table up with it. Reproduce with `FLOW_MONTHLY=0.05 npm run fund:backtest`.

## What the venue data cannot tell us

The funding series is real. Three things around it cannot be verified, and all three flatter the result:

- **The venue is gated.** `/v1/view/exchange/status` returns `"gated": true`, so every day in this window is a day we could not have traded. The capability grant is agreed and is enabled once the program is on mainnet.
- **There is no historical order-book depth.** `/v1/market/SOL/stats` keeps about one day, so past open interest and volume cannot be reconstructed. The model assumes the hedge was placeable in full every day at the parametric slippage, and nothing in the venue's data supports or refutes that.
- **Funding is treated as exogenous, and at our size it isn't.** Open interest measured 16 September 2026 was **$4.73M**, so a fully hedged $500k vault is about **11% of the book**. Its short pushes mark toward index and reduces the funding shorts receive. The capacity rule caps the vault at 15% of OI for this reason, but the yield figure does not carry the effect.

## Methodology

| Input | Value |
|---|---|
| Window | 2025-11-19 – 2026-09-30 (316 days), Phoenix SOL perp inception to last complete month |
| Funding | Phoenix's own hourly prints, unscaled (`FUNDING_SOURCE=phoenix`) |
| Staking | 4.94% (`STAKE_APY`), jitoSOL's published pool APY |
| Lending | 4.51% (`LEND_APR`); parked mode earns it and the hurdle ratchets at it |
| Mode threshold | +0.12% (`STD_THRESHOLD`), the basis-vs-parked break-even at those rates, with a ±3-point band |
| Margin haircut | Over-margined well inside the venue's limit: 9.1% of deployed capital sits as USDC margin earning nothing, 8.2% of NAV |
| Costs | 5 bps perp fee + 10 bps slippage per side, 5 bps swap per side; 20 bps per mode switch |
| Fees | 0% management; 20% performance above the HWM and the 4.51% lending-rate hurdle |

Every cost is inside the gross return. The only step from gross to net is the performance fee, charged above the high-water mark and the [lending-rate hurdle](./fees.md#the-hurdle-the-hwm-ratchets-at-the-benchmark-rate). 7.19% is fully loaded.

### Where the +0.12% threshold comes from

Set the two modes equal on the allocation above. Parked, the whole $100 earns the lending rate except the $2 instant tranche. Hedged, $81.8 earns staking plus funding minus the amortized perp round-trip, the $8 lent buffer earns lending, and the $8.2 of margin earns nothing:

```text
(staking + f − perp_drag) × 0.8181 + lending × 0.08  =  lending × 0.98
(4.94% + f − 0.10%)      × 0.8181 + 0.361%           =  4.420%
                                                   f  =  +0.12%
```

Once the margin earns nothing, staking alone falls just short of lending, so the short has to earn a little before hedging beats parking.

Both rates are measured, so the threshold moves: a richer lending market raises it and a higher staking rate lowers it. The keeper recomputes it each cycle from live rates. See [Strategy & Modes](../strategies/strategy-and-modes.md#when-does-the-vault-turn-the-trade-on).

{% hint style="warning" %}
**Deploy setting.** These figures assume an on-chain funding floor of **+12**, which is what `init-v1.ts` writes. The floor moves with both rates, so it is derived at deploy rather than carried from this page.
{% endhint %}

### Reproduce

```bash
npm run fund:phoenix     # refresh the venue funding series
npm run fund:backtest
```

The inputs above are the script's defaults, so the command reproduces this page with no environment set. Each is overridable for sweeps:

| Env knob | Default |
|---|---|
| `FUNDING_SOURCE` | `phoenix`, the venue itself, unscaled |
| `STAKE_APY` | `0.0494`, jitoSOL published pool APY |
| `STD_THRESHOLD` | `0.0012`, break-even threshold |
| `HYST` | `0.03`, hysteresis band |
| `HURDLE_APR_BPS` | `451`, performance-fee hurdle, the live lending rate |
| `LEND_APR` | `0.0451`, USDC lending rate; parked mode and the lent buffer earn it |
| `FLOW_MONTHLY` | `0`, gross two-way holder flow per month, charged at `FLOW_COST_BPS` (20) |

## What's not in the model

- **Perp price impact.** Slippage is a fixed 10 bps a side. Real fills depend on depth at the time, which the venue does not retain. [The cost of a switch](#the-cost-of-a-switch) prices being wrong about it, in the yield and the drawdown alike.
- **A full cycle.** 316 days is a young venue's record. The window already carries a −14% funding month and a hedged SOL fall; what it lacks is a stress event that takes perp depth and jitoSOL liquidity at the same time.
- **A long sample for the band.** Its 351 bps rests on four decisions across the window.
- **Holder flow.** Deposits and redemptions both cost 20 bps and the program charges neither party; the [sensitivity](#holder-flow-and-what-it-costs) sits beside the headline rather than inside it.
- **Sub-daily behaviour.** Modes are classified once per UTC day against a 7-day mean, so an intraday move a live keeper would react to is not modelled. Funding itself aggregates exactly (hourly prints averaged, accrual linear in the rate), so this is decision resolution rather than a missing cost.

## Related

- [Whitepaper](./whitepaper.md#vi-what-the-backtest-shows) — what the backtest shows
- [Strategy & Modes](../strategies/strategy-and-modes.md) — the mode rule and the break-even
- [Fee structure](./fees.md) — the lending-rate hurdle
- [Backtest data CSVs](https://github.com/kamwithak/keystone-contracts/tree/main/scripts/simulations/data)
