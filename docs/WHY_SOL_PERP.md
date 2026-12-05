# Why SOL-PERP

Three questions that come up about the whitepaper. Direct answers.

---

## 1. Does this work on markets other than SOL-PERP?

**The engine does. The economics don't.**

The basis-trade engine is general: you can run it on any perp with real two-sided funding. Mechanically, BTC-PERP or ETH-PERP basis on Phoenix would work the same way: short the perp, collect positive funding, park in lending when funding inverts.

What doesn't generalize is the **collateral side**:

- **SOL-PERP** pairs with **jitoSOL**, an LST that earns 4.94% staking yield while held unlevered as the spot leg. The long leg of the basis trade *pays for itself* before funding even shows up.
- **BTC-PERP** has no native yield-bearing collateral. Bitcoin doesn't stake.
- **ETH-PERP**: there's no ETH LST on Solana at scale, and bridged ETH carries no native yield.

A BTC or ETH basis sleeve would be pure funding harvest: no staking baseline, much lower target APY. Viable as a future diversification sleeve (v3+); not viable as the core product.

**Net:** Same engine, different markets, much weaker product. Adding markets dilutes the headline rather than scaling it.

---

## 2. Why is SOL-PERP specifically interesting?

It's the only market on Solana (and arguably anywhere) where **all five ingredients sit on the same chain at once**:

1. **On-chain perp with real two-sided funding**: Phoenix SOL-PERP (USDC margin via Ember).
2. **Yield-bearing spot asset in the same underlying**: jitoSOL (4.94% APR), held unlevered as the hedge's spot leg.
3. **Deep USDC lending on a CPI-able venue**: the Kamino USDC reserve, which is where the whole NAV sits whenever hedging isn't worth it.
4. **Sub-cent composability**: mode switches don't burn the spread.
5. **One transaction, one program**: a single Anchor program opens the short and buys the jitoSOL spot leg atomically, so both legs land or neither does.

Take any one ingredient away and the design degrades. On EVM, gas plus a much thinner LST yield kills it: Ethereum LSTs pay roughly 3% against jitoSOL's 4.94%. On HL/Bullet/Pacifica, off-chain matching kills it. On other Solana markets, the LST baseline is missing. **SOL-PERP is the one slot in the matrix where every primitive exists and they all CPI together.**

That's the structural advantage: not the strategy, but the venue stack the strategy needs.

---

## 3. Doesn't perp normally hover above spot?

**Yes. And that's exactly why we're built to be the short, not the long.**

Perp above spot ⇒ positive funding ⇒ longs pay shorts. The base case for ksUSD is *being the short in that structural premium.* That's the NORMAL regime, where we sit a little over half the time and collect the carry.

But "normally" isn't "always." During sustained fear, deleveraging, or short-squeezed bear cycles, perp can sit *below* spot for weeks or months: negative funding, shorts pay longs. That's the regime that crushed sUSDe (yield collapsed from ~15% to ~3.7% as funding compressed in 2025).

ksUSD's funding regimes in the backtest:

- **57.9% of days: NORMAL.** Perp above spot, we collect funding.
- **42.1% of days: PARKED.** Perp near or below spot, no profitable basis to run, so the vault parks in USDC lending at 4.51%, a positive floor, never a bleed. This is what covers the deeply-negative-funding days in v1.
- **No reverse mode.** It was removed from the program (`PositionMode` value 2 is retired) and no instruction borrows. On long-biased funding it was not worth a borrow position and a third mode in the switching logic; v1 parks through negative funding instead.
- **No month closed negative.** The worst month was February 2026 (+0.08%) while funding averaged −14%; the worst day (−0.188%) was the cost of a mode switch, not a funding loss.

The "earns both ways" pitch does not mean "we earn equally in both directions." It means parking is a positive floor in every regime where the short doesn't pay. NORMAL is the workhorse, and perps usually trading above spot is why.

In one line: **structural perp-above-spot is the bet; parking is the positive floor when it isn't.**

---

*See whitepaper §II (how it switches), §V (Solana-only design), §VI (backtest).*
