# Introduction

{% hint style="warning" %}
**Keystone has shut down.** It never launched and never held user funds. These docs stay up as a reference.
{% endhint %}

**ksUSD turns SOL staking into dollar yield.** It is a vault share, not a pegged dollar — the price floats with what the vault holds.

- **Deposit** USDC, get ksUSD at the current share price.
- **Hold** it. Nothing to stake, nothing to claim — yield accrues into the price.
- **Withdraw** anytime. Small amounts pay out instantly, larger ones queue.

With the money it stakes, hedges the price away, and parks in USDC lending when the hedge stops paying for itself. It picks between those from an on-chain funding signal, on a schedule, with nobody steering it. [What is ksUSD? →](keystone-finance/reserve-asset.md)

**Staking is the engine, not funding.** Staking accrues on every hedged day and nothing is traded for it; funding decides whether the hedge is worth putting on. On this window funding is the larger leg at the margin: take staking out of the backtest and the vault nets 5.20% against a published 7.19%; take funding out and it never hedges at all, netting 4.52%. Neither leg alone gets near the combined figure. [Where the yield comes from →](reference/historical-simulation.md#where-the-yield-comes-from)

Backtested on Phoenix's own funding, over every day the venue has quoted a SOL perp: **7.19% net, −0.314% max drawdown** across 316 days. The window's last month, September 2026 (+22% funding), is the venue's best; ending a month earlier gives 5.86%. [Historical simulation →](reference/historical-simulation.md)

{% hint style="warning" %}
**Pre-deployment.** Not yet on mainnet; audit pending. v1 hedges on Phoenix Perps (Ellipsis Labs), posting USDC as margin via Ember with jitoSOL held unlevered as the spot leg. Phoenix's SOL perp opened 18 November 2025, so the backtest covers the venue's entire life — 316 days, which is a young venue's record rather than a market cycle.
{% endhint %}

---

## Where to go next

**Depositing?** [What is ksUSD?](keystone-finance/reserve-asset.md) → [Deposit](keystone-finance/deposit.md) → [What it costs](reference/fees.md) → [What can go wrong](strategies/volatility-risk-management.md)

**Building on it?** [Quick start](for-developers/quick-start.md) → [Instructions](for-developers/instructions.md) → [Accounts](for-developers/accounts.md)

**Running a keeper?** [Keeper bot](for-operators/keeper-bot.md) → [Monitoring](for-operators/monitoring.md) → [Admin ops](for-operators/admin-ops.md)

**Just want the mechanism?** [Strategy & Modes](strategies/strategy-and-modes.md) for the modes, the funding threshold and the rebalancing rules; the [whitepaper](reference/whitepaper.md) for the derivations, the risk disclosures and why the design only assembles on Solana; the [Hylo comparison](comparisons/hylo.md) for the closest Solana-native alternative.

**Unfamiliar term?** The [glossary](glossary.md) defines funding, delta-hedged, NAV and the rest.

---

## Program

| Network | Program | Address |
|---|---|---|
| Devnet | `keystone_finance` (ksUSD vault) | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` |
| Mainnet | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` | Pending audit / deploy |
