# Mainnet-fork harness

A local `solana-test-validator` running against **cloned mainnet state** — the real Phoenix, Ember, Kamino and Jupiter programs, the real USDC mint — with `keystone_finance` deployed on top. Lets the whole money path be driven with zero real funds.

Distinct from [`tests/fork/`](../../tests/fork/), which is the assertion-style integration suite. This directory is the manual harness.

```bash
scripts/fork/start-fork.sh          # boots the validator (backgrounds it)
npx tsx scripts/fork/e2e.ts         # drives the money path
```

---

## What `start-fork.sh` does

1. Builds the `.so` if missing.
2. Runs `prepare-phoenix-fork.ts` and `prepare-kamino-fork.ts` (both below).
3. Boots `solana-test-validator`, cloning the mainnet programs and accounts, injecting the patched GLOBAL_CONFIG, the patched Kamino reserve and a pre-funded real-USDC account, and deploying `keystone_finance`.

Build with plain `anchor build`. There is only one build: the `devnet` feature that used to stub the price readers has been deleted. It was once required, because a fork booted near genesis has no fresh Pyth publishes and the real reader failed `StaleOracle`; `prepare-pyth-fork.ts` now injects the real price accounts restamped to boot, so the mainnet reader runs here. Deleting it mattered more than convenience: under the stub the reader was never called at all, which is how a total failure of it survived a green perp round-trip for months (see `pyth_layout_tests`).

`COPYFILE_DISABLE=1` is exported at the top. Without it, macOS BSD tar writes AppleDouble `._*` entries into the genesis archive and the validator refuses to unpack its own ledger with `Archive error: extra entry found: "._genesis.bin"`.

---

## `prepare-phoenix-fork.ts` — the capability self-grant

This is what makes the **perp leg** testable locally.

On mainnet, lifting the vault's Phoenix trader from capability flags `6` (place market orders only) to include `DepositCollateral` + `WithdrawCollateral` requires Ellipsis's server-side onboarder, which still reports `gated: true`. Those two bits are what Ember margin needs, so without them `open_position` physically cannot post margin.

On a fork we can hold the authority ourselves. The script fetches Phoenix's GLOBAL_CONFIG from mainnet, repoints its authority fields at a local keypair, and writes it back as a `--account` fixture.

**The authority is found by searching for the pubkey currently on-chain, never by hardcoded offset.** Two reasons that matters, both learned the hard way:

- The `currentAuthorities` struct holds several roles. `riskAuthority`, `marketAuthority` and `oracleAuthority` share one pubkey across three slots (72 / 104 / 136), but **trader onboarding checks `rootAuthority`**, which holds a *different* pubkey at offset 40. Patching only the risk pubkey leaves `onboard_trader_delegated` failing with `IncorrectAuthority`.
- Searching fails loudly if Phoenix reorders the struct, instead of silently corrupting 32 bytes of an unrelated field.

If Phoenix rotates a key, the script throws rather than writing a bad fixture. Override with `PHOENIX_ROOT_AUTHORITY` / `PHOENIX_RISK_AUTHORITY`, or re-decode the live account with the Rise SDK's `decodeGlobalConfiguration` — that is the fastest way to see the field names.

It also resolves the Ember state/vault PDAs, the SOL-PERP spline, and the arena slices via [`scripts/lib/phoenix.ts`](../lib/phoenix.ts), and emits them for the validator to clone.

> GLOBAL_CONFIG is injected with `--account`, deliberately **not** `--clone`. Cloning it would restore the mainnet authority and silently undo the grant.

### Generated files (all gitignored)

| File | What |
|---|---|
| `risk-authority.json` | Throwaway keypair holding the patched authority. Fork-only. |
| `global-config.json` | Patched GLOBAL_CONFIG `--account` fixture. |
| `phoenix-fork.env` | Derived addresses for `start-fork.sh` to source. |
| `kamino-reserve.patched.json` | Kamino USDC reserve with `last_update.slot` rewound. |
| `jupiter-route.json` / `jupiter-fork.env` | Live route + its clone list. |
| `alt-<pubkey>.json` | Lookup tables with `last_extended_slot` rewound. |
| `pyth-*.json` / `pyth-fork.env` | Price accounts restamped to boot, plus the broken variants. |

---

## Claiming the capabilities

```bash
npx tsx scripts/fork/e2e.ts                  # must run first — register_trader
solana -u localhost airdrop 100 $(grep LOCAL_RISK scripts/fork/phoenix-fork.env | cut -d= -f2)
npx tsx scripts/onboard/fork-grant.ts
```

`fork-grant.ts` walks the three instructions Phoenix would: `create_permission` → `set_permission` (granting `TRADER_ONBOARDING_PERMISSION`) → `onboard_trader_delegated`. Expect flags to go `6` → **`62`**.

Gotchas, all of which cost a debugging round:

- **Fund the authority first.** It exists only as bytes inside the patched config until you airdrop to it; unfunded, it can't be fee payer and every instruction fails `AccountNotFound` with no logs.
- `expiresAtTimestamp: 0` on `set_permission` reads as *already expired* → `invalid program argument`.
- Each instruction must be **confirmed** before the next reads the account, or `set_permission` fails `InvalidAccountData` purely as a race.
- Flags land on **62, not 63** — bit 0 (`PlaceLimitOrder`) stays off. Irrelevant for the hedge, which uses market orders.

The Rise SDK names this instruction `onboard_trader_delegated`; `scripts/onboard/onboard.ts` calls it `set_trader_capabilities_delegated`. Same discriminator, `[207,170,17,21,53,35,88,151]`.

---

## Pyth

`prepare-pyth-fork.ts` clones the two real `PriceUpdateV2` accounts and the Jito stake pool, rewrites `publish_time` to boot so a genesis-fresh validator reads them as current, and emits a matrix of deliberately-broken variants at throwaway addresses. `set_oracles` is admin-callable, so a test repoints the vault at one variant and asserts the reader's verdict — see [`tests/fork/04-oracle.test.ts`](../../tests/fork/04-oracle.test.ts).

| Fixture | Stamped | Expected |
|---|---|---|
| `sol-fresh` / `jitosol-fresh` | boot | accepted |
| `jitosol-stale-depeg` | boot − 30 min | valued, but the depeg guard declines to run |
| `jitosol-ancient` | boot − 70 min | `StaleOracle` |
| `jitosol-skewed` | boot − 180s | `StaleOracle` on the comparison (skew), still valued |
| `jitosol-wrong-feed` | boot | `StaleOracle` |
| `jitosol-wide-conf` | boot | `OracleConfidenceExceeded` |
| `jitosol-bad-owner` | boot | `StaleOracle` |
| `jitosol-bad-disc` | boot | `StaleOracle` |

Same rules as the Kamino reserve: injected with `--account`, never `--clone`, because cloning restores the mainnet `publish_time`.

The fork also clones the Pyth receiver, the push oracle and the Wormhole receiver, so the **keeper's own feed refresh** runs here too:

```bash
PYTH_FORK_STALE_JITOSOL=1 scripts/fork/start-fork.sh
npx tsx scripts/fork/e2e.ts
npx tsx scripts/fork/pyth-refresh-proof.ts
```

That boots with the jitoSOL mark stale — mainnet's actual state, measured 17.9 hours old on 2026-08-22 — shows `attest_nav` reverting `StaleOracle`, refreshes the canonical account with the permissionless `update_price_feed`, and shows the same address come back at 1s old with `attest_nav` working again.

---

## The Jupiter spot leg

`prepare-jupiter-fork.ts` fetches a live USDC → jitoSOL route with the vault PDA as the user and emits the accounts to clone. Four things had to be right, and each one failed first:

- **Endpoint.** `quote-api.jup.ag/v6` is dead (connection refused); `jupiter_swap.rs` still documents it. Live one is `lite-api.jup.ag/swap/v1`.
- **Programs are not `--clone`-able.** Cloning an executable copies the program account without its programdata — every call then fails "Program is not deployed". Cloning `Tokenkeg` that way took down every SPL transfer on the fork. Executables are split out and Whirlpool goes in via `--clone-upgradeable-program`.
- **The transaction does not fit.** ~50 accounts is 1382 bytes against a 1232 limit, so the spot leg **requires a v0 transaction with Jupiter's ALTs**. That is a constraint on the real keeper too, not a harness quirk.
- **ALTs carry a mainnet slot.** `last_extended_slot` ~3.05e8 against a fork at ~1e2 makes every entry read as added in the future → "address table lookup uses an invalid index". Patched to 0 and injected via `--account`, same as the Kamino reserve.

`useSharedAccounts: false` — shared accounts add a Jupiter-owned intermediate that exists on neither mainnet nor the fork and would need its setup instructions run first. A direct route doesn't need it.

Verified: 10 USDC → 102,016,476 jitoSOL, held against the short, unwound cleanly.

---

## The perp round-trip

```bash
npx tsx scripts/fork/perp-roundtrip.ts
```

Runs the full hedged shape when `jupiter-route.json` exists: 20 USDC deployed, 10 to Phoenix margin and 10 swapped to jitoSOL, short 1 base lot. Set `SKIP_JUPITER=1` for the margin-only variant, which still verifies the trader-account offsets. Expect base lots `0 → -1 → 0`.

Three things it needs that are easy to miss: a ~1.4M compute budget (Phoenix CPIs blow the 200k default), `min_dwell_seconds` relaxed to 0 (the 12h timer starts at `initialize`), and the vault's jitoSOL ATA created (`open_position` pins it even when the spot leg is skipped).

---

## The Kamino parked leg

`lend_idle_usdc` used to revert with a Kamino-internal `RefreshReserve` `MathOverflow`. The cloned reserve carried a mainnet `last_update.slot` (~4.39e8) while the validator boots near genesis, so KLend's own `slots_elapsed` underflowed (`klend/src/state/last_update.rs:87`).

`prepare-kamino-fork.ts` rewinds that field to 0 and the reserve is injected via `--account`. `slots_elapsed` then reads as a few thousand slots — negligible interest — and `refresh_reserve` stamps the live slot on first call.

Same rules as the GLOBAL_CONFIG patch: the field is located **by value** (the only u64 in the header inside a plausible slot range), so a Kamino layout change throws instead of corrupting 8 bytes; and it must be `--account`, never `--clone`.

Verified end to end: 50 USDC → 41.825152 cTokens → redeemed to 99.999999 USDC.

---

## What this proves, and what it does not

Proven here: issuance, the deposit cap, instant redemption at par, `register_trader` against real Phoenix, the capability grant, the **Kamino lend/unlend round-trip (parked mode)**, the **full Normal-mode round-trip** — Jupiter spot buy, Phoenix short, and the unwind — the **real Pyth reader** against real mainnet price accounts, and the **keeper's feed refresh** recovering a stale feed in place. All on the mainnet build, no `devnet` feature anywhere.

**Not** proven here: that *Ellipsis* will grant the same capabilities on mainnet. That is still `gated: true` and outside our control — this harness routes around it locally, it does not resolve it.
