# Design

## The trade

jitoSOL is staked SOL. It earns about 5% a year, but in SOL, so its dollar value moves with SOL's price. Shorting the same amount of SOL cancels that movement and leaves the yield in dollars.

The short has a price of its own. On a perpetual future, the side with more demand pays the other a funding rate. Usually that is the longs paying, and the vault collects it. Sometimes it is the shorts, and the vault pays. When paying costs more than the position earns, the vault closes it and lends on Kamino.

It opens or closes on a seven-day average of funding, not the latest rate, with at least 12 hours between switches. The keeper decides when, and the program refuses to open below its own floor.

Everything happens on Solana in single transactions. That is why the hedge is on Phoenix, which is an on-chain order book. Hedging on an exchange that matches orders off-chain would leave one half of the position open while waiting for the other.

## Where $100 goes

| | Hedged | Parked |
|---|---|---|
| jitoSOL | $81.80 | |
| USDC margin on Phoenix | $8.20 | |
| Lent on Kamino | $8.00 | $98.00 |
| USDC in the vault, for instant withdrawals | $2.00 | $2.00 |

The margin is about a tenth of the short, so Phoenix sees a position at roughly 10x. The vault itself is not leveraged: its whole exposure is the jitoSOL it owns, and the short offsets it.

## Keeping the short safe

Phoenix can only see its own side of the hedge. When SOL rallies, the short loses money there, while the jitoSOL gains the same amount in the vault, where Phoenix cannot count it. A position that has lost nothing overall can be liquidated.

On the 730 days to July 2026, an untouched 10x short would have been in danger on about 139 of them. So the margin is actively defended, in order:

1. The keeper adds margin, from spare USDC or by taking USDC back from Kamino. It may never use more than half the vault.
2. When that runs out, `reduce_position` closes part of both halves together.
3. Below a set margin, anyone may do step 2, and only to add to the margin.

Selling jitoSOL alone to raise cash is never allowed. Margin runs short in a rally, and that would leave the vault short SOL on the way up.

## Keeping the hedge matched

jitoSOL gains about 1.35 basis points a day on SOL, so the short slowly falls behind. `rebalance_hedge` corrects it once the gap passes 0.25% of the vault. It takes no size: the program reads the jitoSOL balance, the stake pool's redemption rate and the Phoenix position, and works out the target. It is limited by what the posted margin can carry.

## What the vault is worth

```
NAV         = idle USDC + USDC lent + jitoSOL at Pyth's price + Phoenix margin and profit
share price = (NAV − queued withdrawals − fees owed) / shares
```

Parked, anyone can refresh NAV with `settle`. Hedged, the keeper reports it with `attest_nav`, and the program:

- works out the same figure from the same accounts, and rejects a report more than 2% away;
- limits how fast it may move in an hour;
- stops deposits and withdrawals once it is 30 minutes old.

jitoSOL is valued at its market price, not at what the stake pool would redeem it for. If it trades at a discount, the share price falls straight away, and nobody can leave at a price the vault could not sell at.

Pyth prices are checked for age, confidence and owner. The check for jitoSOL losing its peg compares the market price with the stake pool's own rate, since jitoSOL is worth more than one SOL and more every epoch. A 5% gap pauses the vault.

## Withdrawals

`withdraw_instant` pays from the USDC in the vault, and stays open when the vault is paused. Anything larger joins a queue that is paid strictly in order, at the lower of the price when it was requested and the price when it is paid. Anyone can process the next request.

## Fees

There is no management fee. The performance fee is 20% of gains above a high-water mark, and the mark rises on its own at the USDC lending rate, so the vault has to beat Kamino before it earns anything.

Fees are set aside as the price rises, not when they are collected. The share price is always net of what is owed, collecting does not move it, and someone who deposits later never pays for gains made before they arrived.

## Who can do what

| | |
|---|---|
| **Admin** | Set limits, pause, collect fees, hand over the role, wind the vault down. Handing over takes two steps. |
| **Keeper** | Open, close and resize the position, add margin, lend, report NAV. |
| **Anyone** | Deposit, withdraw, process the queue, refresh NAV. In an emergency, close or shrink the position. |

The admin and the keeper can never be the same key, and the keeper cannot withdraw anything. Every trade is checked against Pyth, so a keeper passing careless limits cannot cause a bad fill.

Winding down is final. It blocks deposits for good, and holders claim their share of the USDC.
