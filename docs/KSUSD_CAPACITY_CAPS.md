# ksUSD — Capacity & Launch Caps

*How much the vault can hold before the trade stops working, and the caps we launch with.*

> **This is the only document that carries measured capacity numbers.** Everything else — the
> whitepaper's §VIII excepted, since a dated PDF cannot follow a link — states the rule and points
> here. If a number below disagrees with another doc, this one is right.
>
> **Measured 2026-09-05.** Recompute before every cap change; both inputs move fast:
> ```
> npm run phoenix:capacity
> ```

The cap isn't a demand question. It's a "how much short can Phoenix actually absorb" question, and
measured on 2026-09-05 the answer is **$622k** of hedge, which the published $500k cap sits inside.
A bigger cap would make the product worse, not better.

## Why the cap is small

The vault only earns when its money is in the trade. In Normal mode it holds jitoSOL and shorts
SOL-PERP roughly 1:1, so the short is about 90% of NAV. Whatever it can't short sits in USDC
lending at ~4.5%.

That's the trap with an oversized cap. Say we cap at $4M but the book only lets us short $622k. The
other ~$3.4M earns lending, so the blended yield sinks most of the way to the lending rate and the
vault becomes a Kamino deposit wearing a wrapper: all of the operational risk for little of the carry.

The fee hurdle keeps that from falling *below* lending. A flat 20% on a lending return would leave
the holder under the benchmark; with the hurdle the fee applies only above the lending rate, so an
over-capped vault converges to matching Kamino. That's a floor, not a product. A cap above what we
can deploy dilutes the part that earns.

So the cap has to match what Phoenix can hold. Two limits set that.

**How much of the book can we be?** We're a permanent, one-directional short. Past about 15% of
Phoenix's SOL open interest, our own entry starts moving the funding we came to collect. Phoenix
SOL-PERP OI measured **$4.15M** (40,686 SOL at a $102.00 mark) on 5 Sep 2026, so 15% is **~$622k**.

**How fast can we get back out?** A clean exit is about a quarter of a day's flow, and it has to
hold on the *typical* day rather than the average one. Phoenix SOL volume over the 30 days to
2026-09-05:

| | Mean | Median | p25 |
|---|---|---|---|
| 30 days | $5.72M | **$5.24M** | $3.48M |

25% of the median is **~$1.31M**.

So the two limbs are: **$622k on OI, $1.31M on volume. Open interest binds, by 2.1×.**

```
max short = min( 15% of Phoenix OI , 25% of the 30-day MEDIAN daily volume )
```

That sizes the published cap at **$500k**, which sits inside the OI limb with 20% to spare. At
the 5 September book the whole vault is hedgeable, with nothing parked in lending for want of
venue depth.

**Which limb binds is not a fixed property.** In early August the volume limb bound by a wide
margin: a $0.87M median against $3.93M of open interest. By 5 September volume was about six times
higher while OI had moved sideways. The rule takes whichever limb is tighter because that answer
moves, and a cap derived from one limb and left alone goes wrong in whichever direction the book travels.

The rule uses the *median* because spikes distort the mean. In early August the mean was 2.9× the
median, with a handful of 10–16× days inside the window; on 5 September the gap is 1.09× ($5.72M
against $5.24M). Sizing exit capacity off a mean is a bet that tomorrow is an average day rather
than an ordinary one.

**The window is a choice too, and one basis still binds on volume.** Every reading that weights the
last 30 days puts the constraint on OI: 30-day median $1.31M, 30-day p25 $870k, 60- and 90-day
medians $870k and $712k, all above the $622k OI limb. The 60-day *quartile* day is the exception, at
a $216k limb, because the quiet July stretch is still inside that window. It is the reading to
size on if the recent volume proves to be the spike rather than the level.

**The OI limb is a spot reading, and it moves faster than the review cadence.** Volume is a 30-day
median and robust. Open interest is a single instantaneous number: over half an hour on 21 Aug it
ran $3.03M → $3.43M, moving the limb from $454k to $515k. That 13% swing inside one session is
why $500k is set below the reading rather than at it. Recompute with `npm run phoenix:capacity`;
move the on-chain `deposit_cap_usdc` only when the change is durable.

## What isn't the constraint

Funding compression against the wider market isn't the worry, though it's the ceiling most
readers assume binds first.

Phoenix prices its mark off CEX index feeds (Binance, Coinbase, Hyperliquid, Bybit), and arbitrage
keeps that mark pinned to the global SOL price. So our *entry and exit* price competes against a
~$4.5B global pool, and against that a few million of short is a rounding error. We'd have to run
a ~$90M short (2% of global OI) before price compression is worth modeling.

**But that does not mean we earn the global basis.** Funding is set by which side of *Phoenix's
own* book is crowded, not by what Binance pays. The two diverge: Phoenix averaged +3.53% APR over
the 316-day backtest window while Binance averaged −0.70% over the same days. Funding arrives with
traders, so it scales with the venue, the same growth that lifts this cap. The backtest assumes
none of that growth (see `gitbook/reference/historical-simulation.md`).

So the thing that binds isn't the rate. It's Phoenix's local depth, and how fast we can move in and
out of one thin book.

## One venue

There is no second Solana perp venue to split the short across. Mango v4 was the last candidate,
and its SOL-PERP open interest read 0 when measured on 2026-09-05. Venues that match off-chain
break the atomic hedge, and pool perps pay funding the wrong way for a short. So the vault grows
with Phoenix's own book, and until that book grows ~$500k is the ceiling.

## The ramp

Caps move with Phoenix, not with the calendar. A tier opens only when the book can hold it at ≤15%
OI and ≤25% daily volume. Multiples below are against the 5 Sep book — **open interest is the
harder of the two at every tier**, so it is the one to watch.

| Phase | Vault cap | Short | What Phoenix needs first | Gate |
|---|---|---|---|---|
| **Launch** | **$500k** | ~$500k | Roughly today's book — the OI limb already covers it | Deploy. Size in over a few days, not one order. |
| **Beta** | $1M | ~$910k | **OI ~$6.1M (1.5× today)**; median volume ~$3.6M/day (already there) | Sustained growth in OI, not a spike. |
| **Public** | $5M → $25M | up to ~$22.8M | **OI $30M → $152M (7× → 37× today)** | Not guaranteed at any date. Phase in against live depth. |

$500k is deployable now. $1M needs Phoenix's open interest roughly 1.5× deeper; volume already
covers that tier, so OI is the gate. $25M needs a book near $150M, roughly 37× today, and that is
not promised on any schedule. So we phase against live depth and never quote a cap the venue
can't hold.

## What protects it

The parking rule is self-correcting. We only hold the short while funding clears the threshold. If
our own size ever dragged funding below it, the vault parks in lending instead. Worst case is a
smaller yield, never a bleeding position. The `min(15% OI, 25% volume)` rule is **not** enforced
on-chain: there is no OI-fraction field in vault state, and the only deposit-boundary check is the
static `deposit_cap_usdc`. The rule is an operating discipline applied when that constant is set,
so it is only as current as the last time someone ran `npm run phoenix:capacity`.

## Before we raise the cap

Run `npm run phoenix:capacity` on launch day, since OI and median volume both move. Before opening any
tier past $500k:

- Pull trailing-7-day Phoenix SOL-PERP OI and book depth from the live program.
- Confirm the target short opens and rebalances inside the slippage budget (5 bps fee + 10 bps slippage).
- Set `deposit_cap_usdc` to the `min()` rule's answer with `update_params`.

Until then, $500k is safe to launch and everything above it is gated on Phoenix depth.

---

*Live anchors (2026-09-05): Phoenix SOL-PERP OI ~$4.15M, 30-day median daily volume ~$5.24M, mark
≈ index ≈ $102.00, 1h funding ~0%, 15× max leverage (verified live via the Rise SDK, 2026-07-10).
Aggregate SOL perp OI ~$4.5B. Not investment advice; pre-launch.*
