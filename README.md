# keystone-vault

The ksUSD vault, a Solana program in Rust and Anchor. It turns SOL staking yield into dollar yield.

Deposit USDC and you get ksUSD, a share of the vault. The vault holds jitoSOL, which earns staking yield, and shorts the same amount of SOL on [Phoenix](https://phoenix.trade), which cancels SOL's price. What is left is the yield, paid into the share price. When holding the short costs more than the position earns, the vault closes it and lends its USDC on Kamino instead.

**Keystone was shut down.** It never launched and never held user funds. The program is unaudited and was never deployed to mainnet. It ran on devnet, and its whole life has been tested against a fork of mainnet.

The bot that runs the vault, the fork tests and the backtest are in [keystone-keeper](https://github.com/kamwithak/keystone-keeper).

## How it works

The vault is always in one of two states:

| | Holds | Earns |
|---|---|---|
| **Hedged** | jitoSOL, and a short of the same size on Phoenix with USDC margin | Staking, plus or minus funding on the short |
| **Parked** | USDC | Kamino's lending rate |

Either way, a tenth of the vault is kept back so that people can leave.

ksUSD is a share, not a pegged dollar. Its price is the vault's value divided by the shares, so it rises as the vault earns and falls if the vault loses.

Backtested on Phoenix's own funding for every complete month it had quoted a SOL perp (316 days to September 2026), that came to **7.19%** a year after fees, against 4.51% for lending the USDC, with a largest fall of 0.314%. The last month was the venue's best, and without it the figure is 5.86%. The backtest and its limits are in [keystone-keeper](https://github.com/kamwithak/keystone-keeper/blob/main/docs/backtest.md).

## What to look at

The parts that took the most thought:

- **Both halves of the hedge move in one transaction.** [`open_position`](programs/keystone-finance/src/instructions/open_position.rs) swaps USDC for jitoSOL on Jupiter, posts margin, and shorts on Phoenix. Either all of it lands or none of it does. The program works out the size of the short from the jitoSOL that actually arrived.
- **A hedged vault can still be liquidated.** Phoenix only sees the short. In a rally the short loses while the jitoSOL gains the same amount somewhere Phoenix does not count. [`add_margin`](programs/keystone-finance/src/instructions/add_margin.rs) and [`reduce_position`](programs/keystone-finance/src/instructions/reduce_position.rs) exist for that, and below a set margin anyone may call the second.
- **The keeper is not trusted with the numbers.** It reports what the vault is worth, and [`attest_nav`](programs/keystone-finance/src/instructions/attest_nav.rs) reads the Phoenix account itself and rejects a figure more than 2% away from its own.
- **Anyone can get people out.** If the vault loses too much, or the keeper disappears for two hours, [`emergency_close`](programs/keystone-finance/src/instructions/emergency_close.rs) opens to everyone, with prices bounded by Pyth so that the caller cannot profit from it.
- **The fee has to beat lending.** The 20% performance fee applies only above a high-water mark that rises on its own at the USDC lending rate. A year that only matches Kamino costs holders nothing.

[docs/design.md](docs/design.md) explains each of these, [docs/instructions.md](docs/instructions.md) lists the 26 instructions and who may call them, and [docs/review.md](docs/review.md) covers the problems my own review found and how they were fixed.

## Build and test

You need Rust, the [Solana CLI](https://solana.com/docs/intro/installation) and [Anchor](https://www.anchor-lang.com/docs/installation) 0.32.1.

```bash
cargo test       # 108 unit tests
anchor build     # target/deploy/keystone_finance.so and the IDL
```

The unit tests cover the arithmetic: share price, fees, buffers, hedge sizing, margin, the depeg check, and decoding real Pyth and Phoenix accounts. The instructions are tested end to end in keystone-keeper, against the real Phoenix, Kamino, Jupiter and Pyth programs on a fork of mainnet.

## Layout

```
programs/keystone-finance/src/
  lib.rs            the entry points
  instructions/     one file per instruction; admin.rs holds the small admin ones
  state/vault.rs    the vault account and its arithmetic
  utils/            calls to Phoenix, Kamino and Jupiter, and the Pyth reader
idl/                the interface, for clients
docs/
```

| | |
|---|---|
| Program ID | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` |
| Devnet | deployed, with `anchor build -- --features devnet` |
| Mainnet | never deployed |

## License

[MIT](LICENSE). Unaudited. Don't use it with real funds.
