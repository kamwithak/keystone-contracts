# ksUSD — Path to Mainnet

Program: `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ`

**Status: the engineering is done.** Both modes are proven on a mainnet fork, and the perp round trip runs against **real mainnet Pyth accounts**. Verified with a plain `anchor build` on 2026-08-23: 94 Rust unit tests, 209 policy tests and the fork integration suite (including a real-Pyth reader suite), then `e2e.ts` → `fork-grant.ts` → `perp-roundtrip.ts` green. That run covers `set_oracles` against the real Pyth accounts, the Jupiter USDC→jitoSOL spot buy, the Phoenix short (base lots 0 → −1 → 0) and the unwind back to Idle.

What is left is not program code: the external audit and operator key setup. The Tier B keeper duties (`attest_nav`, automatic regime transitions and `emergency_close`) are implemented and proven (§2e).

On mainnet, the trader's margin permissions are **agreed with our contact at Phoenix**, to be enabled once the program is deployed. The self-serve endpoint still reports `gated: true`, which is why the path runs through the contact.

This doc is written for a **realistic v1**: one operator, one cold key, one hot keeper. Multisig is the target, not a launch blocker. Use a Squads vault with your hardware wallet as the sole signer so you can add signers later *without moving authority*.

---

## 1. What's proven

Run `scripts/fork/e2e.ts` against a `solana-test-validator` fork of mainnet.

- **Issuance:** real USDC deposit → ksUSD mint, deposit cap enforced, instant withdraw from the buffer. Green.
- **Parked leg:** `deposit → lend_idle_usdc → earn → unlend_usdc → redeem` against the live Kamino KLend layout, after `prepare-kamino-fork.ts` rewinds the cloned reserve's `last_update.slot`. Green.
- **Phoenix onboarding:** `enable_phoenix` + `register_trader` accepted by the forked Phoenix program (5,360-byte trader account written). CPI encoding proven.
- **Perp round trip:** `open_position` → `close_position` against real cloned Phoenix (trader base lots 0 → −1 → 0), with the capability grant self-issued locally and the Jupiter spot leg alongside: USDC → jitoSOL held against the short and unwound cleanly.

**Real Pyth on the perp path.** `prepare-pyth-fork.ts` injects the real mainnet `PriceUpdateV2` accounts restamped to boot, so the round trip exercises the same reader that runs on mainnet. This matters because a stubbed oracle never dereferences the reader at all, which is how a total failure of the mainnet reader once survived a green perp round trip (see `pyth_layout_tests`).

**The capability grant.** `register_trader` yields capability flags `= 6` (CAN_PLACE_MARKET on; **CAN_DEPOSIT / CAN_WITHDRAW off**), and Ember margin moves need those two bits. Enabling them is a self-serve step, verified 30 July 2026: `POST /v1/exchange/build-register-ixs` with our vault PDA returns `register_trader` *plus* `set_trader_capabilities_delegated`, the latter signed by Phoenix's own onboarder key (`EzkM8Yb…`) and carrying a payload that decodes to exactly flags `63`. We hold no delegate key and the program is untouched. `scripts/onboard/onboard.ts` runs the flow end to end and is dry-run green against mainnet; the funded send (~0.05 SOL) is the last step.

**The mainnet path runs through a person rather than the endpoint.** Our contact at Phoenix has agreed to enable the trader's margin permissions once the program is deployed, so this is sequenced after deploy, not a dependency ahead of it. The self-serve endpoint still reports `gated: true` with the send half untested, which is why the agreed path is the one to use. Still unconfirmed: the builder fee, which eats into carry.

---

## 2. Finish the engineering

**2a. Onboarding script: ✅ built.** `scripts/onboard/onboard.ts` registers the vault's trader PDA and claims the capability grant through Ellipsis's API, then reads the resulting flags back on-chain. Three modes: `--status` (read-only), `--dry-run` (build, verify, sign, send nothing), and the real run. It generates a throwaway fee-payer keypair on first run and prints the address to fund; the key pays rent and fees and has authority over nothing.

It refuses to sign server-supplied instructions unchecked: their `traderPda` must equal our own derivation, every instruction must target Phoenix, the only signers may be our payer and their declared onboarder, both discriminators must be recognised, and the capability payload must decode to include DepositCollateral + WithdrawCollateral. Any mismatch throws before a signature exists. This matters because the transaction is composed by a remote server.

The workspace is @solana/kit v2, isolated from the v1 web3.js scripts, and `tsc --noEmit` is clean.

**2b. Phoenix perp round trip: ✅ proven on a fork, on real Pyth.** `open_position` (short via Ember margin) then `close_position`, with the Jupiter spot leg alongside, built plain; there is one build, and it is mainnet's. A validator booted near genesis has no fresh Pyth publishes, so `prepare-pyth-fork.ts` injects the real price accounts restamped to boot, along with a matrix of deliberately broken variants (stale, skewed, wrong feed, wide confidence, bad owner, bad discriminator) that `tests/fork/04-oracle.test.ts` asserts the reader rejects.

**The fork proof does not wait on Ellipsis.** `scripts/fork/prepare-phoenix-fork.ts` resolves the Ember state/vault and spline PDAs and the arena slices from Phoenix's REST snapshot (via `scripts/lib/phoenix.ts`) and feeds them to the validator. It injects GLOBAL_CONFIG via `--account` from a fixture whose **risk authority is repointed at a local keypair**. That is the capability gate: on mainnet flags 6 → 63 come from Ellipsis's server-side grant, but on a fork we hold the authority and can call `set_trader_capabilities_delegated` ourselves.

The authority is located by **searching GLOBAL_CONFIG for the pubkey currently on-chain**, not by a hardcoded offset. It occupies three consecutive 32-byte slots (72 / 104 / 136, measured 2026-08-10), so patching only the first would leave the grant failing against whichever slot the instruction reads. The patch is verified to change those 96 bytes and nothing else.

That sequence (grant, assert the readback, `open_position`, assert `read_trader_base_lots` returns the fill, `close_position`) is what `scripts/onboard/fork-grant.ts` and `scripts/fork/perp-roundtrip.ts` run end to end.

> **Fork gotcha.** `start-fork.sh` does not fund `scripts/fork/risk-authority.json`, so `fork-grant.ts` fails every instruction with a bare `AccountNotFound`. Airdrop it first:
> `solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) --url http://127.0.0.1:8899`.
> And `e2e.ts` is not idempotent: it aborts on `Allocate: account ... already in use` if a vault already exists (e.g. `npm run test:fork` ran first), so reboot the fork before the perp sequence.

The trader-account **geometry is verified**: the real 5,360-byte account from `register_trader` has `capacity = 128` at offset 232, and `240 + 128 × 40 = 5360` lands exactly on the account length, pinning `TRADER_POSMAP_ENTRIES_OFFSET` and `TRADER_POSMAP_STRIDE` (locked by `trader_layout_tests`). The 8-byte `base_lot_position` placement *within* an entry is confirmed too: the round trip asserts the program's own `read_trader_base_lots` readback equals the trader account read independently, and both moved 0 → −1 → 0 on a live fill (finding F10).

**2c. Bootstrap scripts — ✅ built.**
1. **Init** — `scripts/mainnet/init-v1.ts`, one-shot `initialize → enable_phoenix → enable_lending → set_oracles`, idempotent, prints every derived address. `DRY_RUN=1` plans without sending. `enable_phoenix` always runs: it is admin-signed and only *pins* accounts, so it does not wait on the capability grant, and deferring it past the multisig handover would make it expensive.
2. **Keeper:** `scripts/keeper/`, a duty pipeline rather than a single crank, network-agnostic across fork/devnet/mainnet. Tick order is the design: `preflight → oracle-refresh → settle → attest-nav → margin-health → emergency → rebalance → harvest → post-harvest-settle → queue-drain → kamino-idle → queue-unwind → regime → watchdog`. `oracle-refresh` and `settle` run near the front because while parked `settle` is the only thing refreshing `last_nav_attest_ts`, and users cannot deposit or withdraw once that goes 30 minutes stale. `KEEPER_MODE=dry-run` plans; `KEEPER_MODE=simulate` builds and simulates for CU without sending.

   The perp duties live in `duties/tier-b.ts` behind the single `KEEPER_PERP` interlock, which the one `mainnet` profile arms. There is no parked variant to deploy into: parked is a MODE the vault enters on its own when funding stops paying, decided on-chain by the regime rule. While parked the regime duty still computes and logs the transition it *would* make without building an instruction, which validates the dynamic threshold against live funding.

**2e. Tier B keeper duties: ✅ implemented and proven, 2026-08-23.** `attest_nav`, automatic
regime transitions and `emergency_close` are built and exercised. They sit behind the single
`KEEPER_PERP` interlock, which the `mainnet` profile arms, because these are the
only duties that move capital between the vault and a trading venue. `attest_nav` is the
deliberate exception: it runs whenever the vault is in Normal, interlocks or not, because if a
position exists somebody has to keep NAV alive.

*Where the numbers come from.* NAV is composed from chain state: token balances, the Pyth jitoSOL
mark, and the Phoenix trader account decoded in-process. Phoenix's REST view is a cross-check only,
and **cannot be anything else**: it can only see a trader that exists on mainnet, so it returns
nothing for a fork trader. A REST-primary design could never have been exercised before launch; this
one runs end to end on a fork.

*The trader layout was measured, not guessed.* `phoenix_cpi.rs` decodes two of the ten words in a
posmap entry; the mark-to-market lives in the undecoded remainder.
`scripts/fork/trader-layout-probe.ts` opened real shorts and diffed the account. At 1 lot the quote
field read 957,300 — ambiguous, because `0.01 SOL x $95.73 x 1e6` and `$95.73 x 1e4` are the same
number. Re-opening at 7 lots read 6,650,700: it scales with SIZE, so it is a signed quote notional
in USDC base units, not an entry price. Marking each fill against the Pyth price of the moment then
reproduces the venue's own slippage to the basis point (+16 bps on the 1-lot fill, −59 bps on the
7-lot, which walked deeper into the book). A misread field would not do that. Pinned by
`tests/policy/trader-layout.test.ts` against captured accounts.

*Proven, not merely written.* On a mainnet fork with a live 7-lot short: the duty composed NAV of
$59.93 against a frozen `cached_nav` of $49.99 and the program **accepted** it, share price
recovering 0.833 → 0.911 across three confirmed attestations as the per-hour cap allowed. A
keeper-built `open_position` — real Jupiter route via Whirlpool, hedge sized to 42 lots, address
lookup tables — simulates green at 415,991 CU.

*Two requirements on shared code that the perp path imposes:*
- **`lib/tx.ts` must support address lookup tables.** A Jupiter route does not fit a static v0
  message, so without them `open_position` cannot be sent through the duty runner.
- **Simulation must request the 1.4M CU ceiling explicitly.** Omitting the compute-budget
  instruction gives Solana's 200k *default*, not the maximum. Since `sendAndConfirm` simulates
  before sending, every instruction heavier than 200k would be unsendable, which is all of them on
  the perp path (`open_position` measures ~416k).

*And one sizing rule.* `planDeploy` holds back 50 bps (`PERP_HEADROOM_BPS`) rather than deploying
to the exact last base unit the buffer allows. `spendableIdleUsdc` is computed from a view read at
plan time and re-computed on-chain at execution time, so sizing to the boundary reverts
`LendingBreachesBuffer` when anything lands in between (observed on a fork).

**2d. Scripts + IDL match the account model: ✅ done** (from the security pass; see §3). `initialize` takes the main USDC canonical ATA and the reserve PDA (`["reserve_usdc", vault]`) as separate accounts, and every caller passes both — init, fork e2e, the fork harness, and the devnet bootstrap scripts. The `jitosol_oracle` account on `emergency_close` / `close_position` lands with Tier B, since those are the perp paths.

---

## 3. Security hardening

A pre-mainnet review of the contract produced these fixes (all merged, program compiles clean):

- **C1:** `emergency_close` is permissionless and swaps the jitoSOL leg, so the swap carries an **oracle-derived min-out floor**.
- **H1:** the main USDC account is the **canonical ATA pinned by derivation** everywhere and the reserve is its own **PDA**, so neither the reserve nor an attacker-created vault-owned account can be substituted to corrupt NAV.
- **H2:** Phoenix/Ember **program IDs are validated** before every CPI.
- **H3:** `open_position` / `close_position` swaps carry an **oracle floor** on top of the keeper's min-out.
- **H4:** `attest_nav` has a **symmetric lower bound**, so a compromised keeper can't grind NAV down to game the share price.
- **M1:** instant redemptions demand a **much fresher NAV while paused** (5 minutes), forcing a post-shock re-attestation before any stale-price exit. The buffer stays open, just not at a stale mark.
- **Position cap:** an admin-settable **`max_position_base_lots`** ceiling is enforced in `open_position`. There is no on-chain OI-fraction cap; the capacity rule is applied when `deposit_cap_usdc` is set.

The Phoenix venue review (`PRE_MAINNET_AUDIT.md`, Round 8) raised two more, both fixed:
- **PHX1 (High):** the perp leg needs an on-chain price bound, because `emergency_close` is permissionless and the keeper passes `0` for both `min_*_lots_to_fill`. `assert_fill_price_within` bands every fill against the pinned SOL/USD mark at all five order sites.
- **PHX2 (Medium):** `perp_asset_map` is recorded on the vault at `enable_phoenix` and address-checked.

**This is not a substitute for an external audit.** The audit is the hard gate before real capital; see the launch gate.

---

## 4. Secure setup — realistic v1 (in order)

Three keys for a solo launch: **cold** (upgrade + admin + fees), **keeper** (hot, isolated), **deployer** (throwaway). Split cold into separate signers later; don't block launch on it.

1. **Cold wallet first.** A hardware wallet, or a Squads vault whose only signer is that hardware wallet (preferred — lets you add signers later without migrating authority). This holds upgrade + admin + fees.
2. **Verifiable build.** `anchor build --verifiable`, record the program hash, pin the toolchain. Deployed bytes must match a commit.
3. **Deploy from a throwaway key**, then immediately `solana program set-upgrade-authority <program> --new-upgrade-authority <cold>`. Confirm on-chain, discard the deployer. The upgrade authority can replace the whole program — it must never sit on a hot machine.
4. **Init** (script 2c) with conservative params: low `deposit_cap_usdc`, tight `max_swap_slippage_bps`, real `emergency_close_dd_bps`, sane `max_nav_change_bps_per_hour` + `funding_max_staleness_seconds`. Set `authorized_keeper = <keeper pubkey>`, `admin = <deployer>` for now.
5. **Hand admin to cold:** `transfer_admin(<cold>)` → `accept_admin` from the cold wallet. Verify `vault.admin == cold`.
6. **Keeper** — generate a fresh hot wallet locally, fund it with a little SOL and nothing else, then paste it into Railway as `KEEPER_WALLET_SECRET` and delete the local file. If it leaks, the blast radius is strategy cranking, **not custody**. Rotate anytime via `update_params`.
7. **Oracles** — `set_oracles` with the real Pyth addresses, cross-checked against a second source before first deposit.
8. **Most of the brakes are fork-proven**: `set_pause` blocks deposits and unpausing restores them; `init_wind_down` + `claim_wind_down` pay out pro-rata and burn the shares, and the wind-down cannot be escaped by unpausing. `npm run test:fork` and `npm run test:fork:terminal`. There is no test money on mainnet, so this is where that gets settled — not on the live deployment. **`emergency_close` and `close_position` are the exception and should be read as unproven**: no case in `tests/fork/` calls either, so the suite says nothing about them. They are exercised only by `scripts/fork/perp-roundtrip.ts`, a manual script outside the suite — and both gained a `sol_oracle` account in the PHX1 fix, which is exactly the kind of change a suite is meant to catch. Closing that gap is the outstanding pre-audit test work.
9. **Open the cap gradually** — launch capped low, watch a full funding cycle (Normal *and* Parked), then scale.

### Roles

| Role | v1 (solo) | Can do | If compromised |
|------|-----------|--------|----------------|
| **Upgrade authority** | Cold (HW / Squads-of-1) | Replace program bytecode | Total loss — must be cold |
| **Admin** | Cold (same key as upgrade authority at v1) | Params, pause, fees, wind-down | Bounded grief, not a direct drain: `max_swap_slippage_bps` caps at 1_000 and `perf_fee_bps` at 2_000, and swaps carry an oracle floor |
| **Keeper** | Hot, in Railway as `KEEPER_WALLET_SECRET` | Strategy cranks only | Strategy disruption, not custody |
| **Deployer** | Throwaway | Initial deploy | Discard after handing off upgrade authority |

There is **no separate fee-receiver key**: `collect_fees` pays the admin share to
an account constrained `token::authority = admin`, so the fee destination is the
admin by construction. That ATA must exist before the first collection — nothing
in `init-v1.ts` creates it.

The **Phoenix trader is not a wallet** — it's a PDA owned and signed by the program, created in `enable_phoenix`. No private key exists for it: user funds sit behind program logic, not a signer.

---

## 5. Launch gate

Nothing real until every box is checked.

- [ ] **External audit clear** (OtterSec / Sec3 / Neodyme) — the hard gate
- [x] Fork perp round-trip green (2b) — the hedge actually opens and closes, spot leg included
- [x] Perp path running on **real Pyth**, not the devnet oracle stub
- [x] **`attest_nav` keeper duty implemented and monitored — required before Normal mode, not optional.** In Normal mode `settle` stops stamping `last_nav_attest_ts` by design, so `attest_nav` is the only thing keeping the vault usable: 30 min after it stops, deposits *and* both withdrawal paths revert `NavStale`, and because `cached_nav_usdc` is frozen the share price stops moving, so the drawdown breaker can never arm either. `settle` auto-pauses after 2h (`NavAttesterStalled`) to re-open the permissionless `emergency_close` route back to Idle; that is a backstop, not a substitute for the duty.
- [ ] Phoenix CAN_DEPOSIT + CAN_WITHDRAW enabled on the trader PDA: agreed with our Phoenix contact for **after** deploy, so this box closes post-mainnet. Requested at runbook Stage 6, confirmed at Stage 8; the deposit cap stays at the operator's own seed until the hedge is on
- [x] Scripts + IDL updated for the new account model (2d); fork e2e re-run green
- [ ] Verifiable build hash recorded
- [ ] Upgrade authority = cold (deployer discarded)
- [ ] `vault.admin` = cold (2-step confirmed)
- [ ] Keeper wallet funded, low-value, isolated
- [ ] Keeper deployed on Railway (`Dockerfile` + `railway.toml`) — `railway.toml` declares the correctness constraints (`numReplicas = 1`, `overlapSeconds = 0`, `drainingSeconds = 180`, `sleepApplication = false`, `requiredMountPath = "/data"` for the in-flight tx state) — plus a dead-man's switch on `KEEPER_HEARTBEAT_URL` — in-tick alerts cannot fire when the process is dead, and a dead keeper locks every user path after 30 minutes
- [ ] Oracles set and cross-checked
- [x] Pause and wind-down proven on a mainnet fork (26 Aug 2026)
- [ ] `emergency_close` and `close_position` covered by the fork suite (today only the manual `perp-roundtrip.ts` exercises them; see §4 step 8)
- [ ] Deposit cap set low for launch
