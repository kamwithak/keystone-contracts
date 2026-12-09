# What my review found

There was no external audit. These are the most serious problems I found in my own review during July and August 2026, all of them fixed.

**Anyone could take the hedge off.** `reduce_position` opens to everyone when margin is low. It sold jitoSOL only if the caller passed a swap route, but bought the short back either way. Calling it with no route would have left the vault fully long SOL. Now both halves move or neither does. Someone other than the keeper can also close only as much as restores the margin, not the whole position.

**Anyone could choose the price of an emergency close.** The limits on the Phoenix order came from the caller, and `emergency_close` is open to everyone once the loss limit trips. A caller could have set them to zero and been on the other side of the trade. The program now checks every Phoenix fill against Pyth itself.

**The peg check could not fire.** It compared jitoSOL's price with 1 SOL, but jitoSOL is worth about 1.3 SOL and rising. A limit described as 5% would have needed a 27% collapse, and more every year. It now compares with the stake pool's redemption rate.

**The program could not read a real price.** Pyth's accounts have one byte more than Anchor's decoder accepts, so every read failed. A stub used for devnet builds had hidden it. There is no stub now, and the unit tests use the bytes of real accounts.

**A part-filled order counted as a full hedge.** Opening recorded the size it asked for. In a thin book, that could have left jitoSOL unhedged and the vault unaware. Both opening and closing now read the result back from Phoenix, and opening fails unless the short matches the jitoSOL to within the slippage limit.

**A silent keeper froze withdrawals.** While hedged, only the keeper refreshed the vault's value. If it stopped, withdrawals stopped 30 minutes later, and the frozen price kept the loss limit from ever tripping. After two hours the vault now pauses itself, which lets anyone close the position.

**Holders could pay twice for one gain.** Collecting fees during a dip moved the high-water mark down to the bottom of the dip, so the recovery was charged again. Collecting now lowers the mark by exactly what was paid out.

**Anyone could have claimed the vault first.** Whoever called `initialize` became the admin, and it runs in a separate transaction from the deploy. It now accepts only the program's upgrade authority.

**A refresh could steer the strategy.** `settle` is open to everyone and took the caller's word for the funding rate, which decides whether the vault hedges. Only the keeper's value counts now.

## Still true

- The vault depends on Phoenix, Ember, Kamino, Jupiter, Jito and Pyth. A failure in any of them reaches holders.
- Phoenix has to approve the vault's account before it can post margin.
- The price checks limit how bad a fill can be, not whether the order book is there at all.
