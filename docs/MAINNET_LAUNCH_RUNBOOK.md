# ksUSD — Mainnet Launch Runbook

**This is the doc to execute from** — the single ordered path from where we are
to a live vault. The others answer different questions: `MAINNET_READINESS.md`
is what is proven, `gitbook/deployment/mainnet-checklist.md` is the public
inventory. When they disagree with
this file, this file is wrong — fix it here first.

Program: `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ`

**Posture: the hedge is on before outside money is.** Phoenix is what v1 is; a
vault that only lends USDC on Kamino is not the product, so Normal mode is a
launch stage, not a later one. The one thing that cannot be pulled forward is
the capability grant — Phoenix enables `CAN_DEPOSIT`/`CAN_WITHDRAW` on the
trader PDA only once the program is on mainnet. So the order is: deploy, request
the grant, seed the vault yourself, open the first position by hand, arm the
keeper, and only then raise the cap for anyone else. Parked is the posture you
run while that sequence is in flight, not the posture you launch in.

**There is no test money on mainnet.** Every deposit is somebody's, the first one
included, and nothing below can be undone by re-running it. So this runbook does
as little on mainnet as possible: behaviour is proven on the fork, where it is
free to be wrong, and mainnet steps are reduced to *verifying* that what landed
matches what was proven. If a step here reads like an experiment, it is in the
wrong document.

Two consequences worth internalising before you start:

- **Deploying costs ~5 SOL and is not refundable.** A redeploy under a rotated
  program id costs it again.
- **`initialize` runs exactly once, ever.** It is gated on the program's
  upgrade authority, so nobody else can take it, but you also cannot redo it.
  Get the params right in the dry run, not on the live send.

---

## The whole path, on one screen

Read this before executing any of it. The point of the ordering is that
everything reversible happens before anything that is not.

| | Stage | What it does | Reversible? |
|---|---|---|---|
| **0** | The gate | External audit clear | — nothing below matters until it is |
| **1** | Pre-flight | Tests, verifiable build, audit-locked tag | yes — no transactions at all |
| **2** | Keys | Three keys exist and are backed up | yes |
| **3** | Deploy | Program on mainnet, binary verified | redeploy over it, ~5 SOL |
| **4** | Initialize + arm | Vault created, oracles set, guards armed and checked | params yes; `initialize` **never** |
| **5** | Handover | Both authorities to the multisig, deploy key destroyed | **last reversible moment** |
| **6** | Operational | Keeper live, alerting proven to reach a human, Phoenix grant requested | yes — no vault money yet |
| **7** | Seed | Cap set to your own deposit, sized to clear the hedge floor | **real money from here** |
| **8** | Normal mode | Grant lands, first position by hand, keeper armed, cap opened | `close_position` unwinds |

Four facts that shape the whole order:

1. **`initialize` is gated on the upgrade authority** and runs once per program
   id. So set the vault up with the deploy key and hand the authority over
   afterwards — not before, and there is no race to win.
2. **Stage 5 is the point of no return for keys**, not Stage 7. After the deploy
   key is gone, a mistake needs a multisig.
3. **Stage 7 is the point of no return for money.** Everything before it can be
   redone for the price of rent.
4. **The cap opens in Stage 8, not Stage 7.** Stage 7's deposit is yours, and it
   exists to give the hedge something to hedge. Nobody else's money arrives
   before the position it is meant to be in.

---

## Stage 0 — The gate (nothing below this line matters until it clears)

- [ ] **External audit clear.** OtterSec / Sec3 / Neodyme. Not booked; firms book
      2–3 months out, so reserve the *slot* before the money lands. This is the
      hard gate before real capital — no step below substitutes for it.
- [ ] All high/critical findings resolved, report published, linked from the whitepaper.
- [ ] Bug bounty stood up (Immunefi or equivalent).
- [ ] **Legal position settled.** Not an engineering task and not one this repo
      can answer, but it gates real deposits the same way the audit does, and
      nothing else in these documents mentions it. Issuing entity and
      jurisdiction; terms of service and a risk disclosure the app links; how
      the published APY is framed wherever it appears, given it is a backtest;
      whether the front end geofences anyone; who carries liability if the
      keeper mis-executes. Take it to counsel early — it runs in parallel with
      the audit rather than after it.

**The Phoenix venue review is done** (`PRE_MAINNET_AUDIT.md`, Round 8). Both
findings it raised are fixed and in the tree, so they are inside whatever commit
gets audit-locked:

- **PHX1 (High)** — the perp leg had no on-chain price bound while
  `emergency_close` is permissionless. `assert_fill_price_within` now bands every
  fill against the pinned SOL/USD mark at all five order sites; `close_position`
  and `emergency_close` gained the `sol_oracle` they lacked.
- **PHX2 (Medium)** — `perp_asset_map` was the one unpinned account in the order
  path. It is now recorded on the vault at `enable_phoenix` and address-checked
  at every call site.

Both change the program, so re-run `anchor build --verifiable` and re-tag before
Stage 1's hash is recorded.

---

## Stage 1 — Pre-flight (no transactions)

```bash
export PATH="$HOME/.avm/bin:$PATH"   # NOT optional — see the toolchain trap below
git status --porcelain          # MUST be empty; the preflight refuses a dirty tree
anchor --version                # MUST be 0.32.1, matching Anchor.toml
npm run test:rust               # 94
npm test                        # 209
npm run typecheck               # tsc over scripts/ and tests/ — must be silent
npm run freeze:check            # build, IDL, args, oracles, and every safety guard
npm run mainnet:deploy:check
```

**Toolchain trap — it fails quietly, which is why the `export` above is the
first line.** Bare `anchor` resolves to `/opt/homebrew/bin/anchor`, an npm shim
with no arm64 binary. It prints `Only x86_64 / Linux distributed in NPM package
right now`, then *falls through* to `~/.cargo/bin/anchor`, which is **0.31.1**.
So `anchor --version` does not obviously fail — it reports a plausible wrong
version, and a hand-run `anchor build` silently compiles with the wrong minor,
producing a binary that will not reproduce from the audit-locked commit. Only
`~/.avm/bin/anchor` is 0.32.1. `deploy-mainnet.sh` and `start-fork.sh` both
prepend `~/.avm/bin` themselves; a hand-run build is the exposed path.

`solana-verify` 0.4.9 lives in the same place (`~/.avm/bin/solana-verify`), so
the same `export` is what puts it on PATH.

- [ ] Tag the audit-locked commit. Deployed bytes must trace to it.
- [ ] `anchor build --verifiable`, record the sha256. `~/.avm/bin/solana-verify`
      (0.4.9) does the on-chain attestation; it needs Docker running.
- [ ] `npm run mainnet:deploy:rehearse` — walks the identical path against a
      mainnet fork. `--rehearse` permits any non-mainnet genesis.

---

## Stage 2 — Keys, before anything touches mainnet

**Three keys. That is the whole set.**

| Key | Holder | Holds | If compromised |
|-----|--------|-------|----------------|
| **Cold** | Squads-of-1, hardware wallet as sole signer | Upgrade authority **and** `vault.admin` | Upgrade authority is total loss. Admin alone is bounded grief — see below |
| **Keeper** | Hot, in Railway as `KEEPER_WALLET_SECRET` | `vault.authorized_keeper` | Strategy disruption, not custody |
| **Deployer** | Throwaway, discarded at Stage 5 | Nothing, after handover | Nothing worth taking |

**There is no separate fee-receiver key.** `collect_fees` pays the admin share to
an account constrained `token::authority = admin` (`admin.rs`), so the fee
destination *is* the admin, by construction. A fourth key cannot receive fees.

**Why the deployer exists at all.** A program deploy writes the binary to a
buffer across many transactions; signing those from a hardware wallet is
impractical. So deploy from a throwaway, set the vault up with it, and move both
authorities to cold at Stage 5 — the last thing before any money moves. The
handover is deliberately *not* the next action after deploy: `initialize` is
gated on the upgrade authority, so handing it over first turns every setup step
into a multisig ceremony over an empty vault.

**Why one cold key rather than two.** Splitting upgrade authority from admin buys
little for a solo launch: whoever holds the upgrade authority can replace the
program outright, so an upgrade-authority compromise is terminal whatever the
admin key is doing. One cold key means one seed to back up and one thing to lose.
Split them later, when there is a second person.

**What a compromised admin can actually do**, since "grief, not drain" is doing
real work in that table: pause, wind down, retarget oracles, and move parameters
— but only inside on-chain bounds. `max_swap_slippage_bps` is capped at 1_000
(10%) and `perf_fee_bps` at 2_000, and every swap carries an oracle-derived floor
on top. So the ceiling is repeated bounded value destruction, not an instant
drain. Cold, still.

### Do these now, in order

- [ ] **Cold wallet created**, seed backed up offline, recovery **tested** by
      restoring it — an untested backup is not a backup.
- [ ] **Squads-of-1 vault created** at <https://squads.xyz/multisig>, with the
      hardware wallet as sole signer, so signers can be added later *without
      moving authority*. Concretely:

      1. Connect the hardware wallet, **network Devnet**, and create a throwaway
         squad first — this is the "provisioned and tested on devnet" step.
         Propose, approve and **execute** one transaction through it (a SOL
         transfer out of the Vault is enough) so the first mainnet proposal is
         not also the first proposal ever signed on that device.
      2. Repeat on **Mainnet**: one member (the hardware wallet), threshold
         **1-of-1**, all three permissions (propose / vote / execute).
      3. **Record the Vault address, not the Squad address.** They are different
         accounts: the Squad is the multisig config, the Vault (index 0) is the
         PDA that holds assets and signs. `<cold>` everywhere below is the
         **Vault** address, and it is what `transfer_admin`, the upgrade
         authority and the fee ATA all point at. Handing authority to the Squad
         address instead loses it.
      4. Fund the Vault with ~0.5 SOL for rent and proposal fees. A vault that
         cannot pay cannot execute the pause you need it for.
      5. After Stage 5, add the program under Squads' program management so
         upgrades run as proposals rather than raw
         `solana program set-upgrade-authority` calls.
- [ ] **Cold vault's USDC ATA created.** `collect_fees` requires it to already
      exist — the account is `mut` with no `init_if_needed`, so a missing ATA
      fails the collection rather than creating one. Nothing in `init-v1.ts`
      creates it. Do it now, while it is a one-liner; at first collection it is a
      multisig transaction 30 days into live operation.

      ```bash
      spl-token create-account <USDC_MINT> --owner <cold vault address>
      ```
- [ ] **Keeper wallet generated locally**, funded with a little SOL and nothing
      else, pasted into Railway as `KEEPER_WALLET_SECRET`, then deleted from
      disk. The keeper reads it into memory and never writes it anywhere.
- [ ] **Deployer keypair funded** with deploy cost plus margin (~5 SOL).
- [ ] **Confirm all three are distinct.** The keeper refuses to start if its key
      is the admin, but nothing stops you funding the wrong one before that.

The Phoenix trader is **not a wallet** — it is a PDA the program signs for. No
private key exists; user funds sit behind program logic, not a signer.

---

## Stage 3 — Deploy

```bash
npm run mainnet:deploy
npm run mainnet:deploy:verify
```

- [ ] On-chain binary verified against the local build.
- [ ] Upgrade authority is still the **deploy key** at this point. Read on before
      moving it.

> **The order of the next two stages is not interchangeable.** `initialize` is
> gated on the program's upgrade authority: whoever holds it is the only account
> that can create the vault. Hand the authority to cold *first* and you must then
> drive `initialize` and every parameter as multisig transactions, which is a lot
> of ceremony over an empty vault.
>
> So: **set up with the deploy key, then hand over both authorities as the last
> act before any money moves.** The exposure that buys is one hot key holding
> upgrade authority over a vault with nothing in it, for as long as Stage 4 takes.
> The exposure it avoids is fumbling a multisig ceremony on a one-shot,
> unrepeatable instruction.
>
> The authority gate also means there is no race to initialize: nobody watching
> the deploy can take the empty vault, so Stage 4 can go at whatever pace it needs.

---

## Stage 4 — Initialize and arm, still on the deploy key

```bash
export SOLANA_RPC_URL=<paid rpc>
export WALLET_PATH=<deploy key>        # still the upgrade authority at this point
export KEEPER_PUBKEY=<keeper pubkey>   # REQUIRED — the run fails without it

npm run phoenix:asset-id               # prints the export line below; don't guess it
export PHOENIX_PERP_ASSET_ID=<u64>

npm run init:dry                       # read the plan
npm run init                           # one shot, no undo

npm run phoenix:capacity               # measures the book, so --clip=auto has a number
GUARDS="--clip=auto --max-position-lots=<n> --hard-margin-floor=<bps> \
        --mint-window=<sec> --mint-limit=<usdc>"
DRY_RUN=1 npm run params:set -- $GUARDS
CONFIRM=1 npm run params:set -- $GUARDS
npm run freeze:check                   # must be green
```

Rehearsed end to end on a mainnet fork (26 Aug 2026): the run refuses without
`KEEPER_PUBKEY`, succeeds with a distinct keeper, and `freeze:check` goes from
one blocker to all-green once the guards are armed.

- [ ] Dry run read line by line. This instruction runs once and cannot be redone.
- [ ] **`enable_phoenix` runs here, not later.** It is `admin`-signed and Stage 5
      hands admin to the multisig, so deferring it turns a deploy-key
      transaction into a multisig one — and it also `init`s the vault's
      canonical-collateral ATA, so a later run needs the rent payer to be the
      multisig too. Nothing about it waits on the capability grant: it only
      *pins* the Phoenix/Ember accounts and creates that ATA, while the trader
      is registered and capability-granted off-chain through the Rise SDK.
- [ ] **`PHOENIX_PERP_ASSET_ID` read from the live PerpAssetMap**, not guessed —
      `npm run phoenix:asset-id`. It is frozen into vault state by this run.
- [ ] **`KEEPER_PUBKEY` is set** before you run this. A keeper that equals the
      admin wallet hands vault admin to whatever reaches the keeper's container.
      That is refused in four places (the program itself, this script,
      `freeze:check`, and the keeper's own preflight), so forgetting it **fails
      the run** rather than silently misconfiguring the vault. The program
      refuses the reverse too: admin can never be transferred *to* the keeper's
      key.
- [ ] `set_oracles` with the real Pyth addresses, **cross-checked against a second
      source**. `npm run oracle:doctor`.
- [ ] **Arm the four guards that ship at `0`,** where `0` means *off*, not
      *default*: `max_position_base_lots`, `max_rebalance_clip_lots`,
      `hard_margin_floor_bps`, and the mint limit — which needs **both**
      `mint_window_seconds` and `mint_limit_per_window_usdc`, since one without
      the other leaves it off.

      They are armed **here**, before Stage 5 hands admin to the multisig, for
      the same reason `enable_phoenix` is: afterwards each one costs a multisig
      transaction. `max_rebalance_clip_lots` is the one worth understanding —
      `delta_band_bps` ships live at 25 and `rebalance_hedge` places an IOC
      market order with `min_base_lots_to_fill = 0`, so the clip is what bounds
      how much SIZE one order pushes into the book. Price is bounded separately:
      `assert_fill_price_within` bands every fill against the pinned SOL/USD
      mark (audit PHX1). So an unset clip is a sizing risk, not a price one —
      and `--clip=auto` sizes it from `phoenix:capacity`'s measurement of the
      live book rather than a number someone remembered.

      `set-params.ts` reads the write back and fails loudly if a field did not
      take its requested value — which is what a shifted args struct looks like,
      since the transaction itself still succeeds.
- [ ] **Check the two that ship already set**, rather than arming them:
      `initialize` writes `perp_base_lot_lamports = 10_000_000` (0.01 SOL) and
      `delta_band_bps = 25`. A wrong value here is worse than a zero — zero makes
      `rebalance_hedge` revert `RebalanceDisabled` and stop, where a wrong lot
      size sizes every hedge off a bad conversion and looks like it is working.
      `perp_base_lot_lamports` is venue-derived: confirm it against Phoenix's
      live SOL-PERP lot size before the first position.
- [ ] `npm run freeze:check` reports **every guard armed**. It decodes the live
      vault and fails on an unset one, so this is the gate — not the list above.
      It also fails if the deployed layout and `idl/` disagree.

---

## Stage 5 — Hand over the keys

Everything above is reversible by redeploying an empty vault. Nothing below is.

- [ ] `transfer_admin(<multisig>)` then `accept_admin` **from the multisig**.
      Verify `vault.admin == multisig`. Two-step by design: proposing does not
      move the authority, so a typo'd address cannot strand the vault.
- [ ] `solana program set-upgrade-authority <program> --new-upgrade-authority <multisig>`,
      **confirmed on-chain**.
- [ ] Deploy key discarded. It can no longer do anything, and a key that can do
      nothing should not exist.

> Both are proven on the fork — `transfer_admin` / `accept_admin` run green in
> `npm run test:fork`, including that a consumed proposal cannot be replayed and
> that only the proposed account can accept. This stage is execution, not
> discovery.

---

## Stage 6 — Operational readiness (no vault money at risk)

The brakes are **fork-proven** (26 Aug 2026), so none of this is exploratory.
What remains is confirming the *operational* wrapper around them, which the fork
cannot test.

Already green on the fork, and not worth re-running against real money:

| Proven | Where |
|---|---|
| `set_pause` blocks deposits, and unpausing restores them | `tests/fork/06-cold-paths.test.ts` |
| `transfer_admin` / `accept_admin`, including replay refusal | same |
| `reset_peak` refuses unless fully recovered; clears the drawdown counter | same |
| `collect_fees` authority + bounds | same |
| `init_wind_down` + `claim_wind_down` pay out pro-rata and burn shares | `npm run test:fork:terminal` |
| `emergency_close` unwinds a live position | `scripts/fork/perp-roundtrip.ts` (manual; not yet in the fork suite) |

What still has to be checked on the real deployment:

- [ ] **Request the Phoenix capability grant.** The program is on mainnet as of
      Stage 3, which is the condition our contact set, so ask now — it is the
      only launch input with a human on the other end and the only one whose
      latency you do not control. `npm run phoenix:status` reads the flags back. Stage 8 confirms it landed; this bullet starts the
      clock.
- [ ] **Alerting reaches a human.** Test the page path; do not assume it.
- [ ] **Keeper deployed on Railway.** `Dockerfile` + `railway.toml` are the whole
      deployment; procedure in `scripts/keeper/deploy/README.md`.

      1. Service pointed at this repo (`railway.toml` picks the Dockerfile builder).
      2. **Volume mounted at `/data`.** `requiredMountPath` fails the deploy
         without it. The state file holds in-flight tx tracking written *before*
         confirmation; on an ephemeral disk the double-submit guarantee is gone.
      3. Generate the keeper key locally, fund it, authorize it from the admin key:
         `CONFIRM=1 npm run params:set -- --keeper=<pubkey>`.
      4. Set `SOLANA_RPC_URL` (paid), `SOLANA_NETWORK=mainnet`,
         `KEEPER_WALLET_SECRET` (by value — never written to disk),
         `KEEPER_INTERVAL=300`, `KEEPER_HEARTBEAT_URL`, one alert sink. Then delete
         the local `keeper.json`.
      5. Deploy `KEEPER_MODE=dry-run KEEPER_INTERVAL=0`, then `KEEPER_MODE=simulate`, then unset
         both. Neither mode sends anything.
      6. `KEEPER_PROFILE=mainnet` — the only mainnet posture — plus
         `KEEPER_PERP=0` until Stage 8 opens the first position by hand.
         Shell beats profile, so that one variable is the whole difference, and
         `config:check` warns on every boot while it is set. Nothing else needs
         editing to arm the hedge later: you delete the override.
- [ ] **`railway.toml`'s constraints in effect** — `numReplicas = 1`,
      `overlapSeconds = 0`, `drainingSeconds = 180`, `sleepApplication = false`,
      `requiredMountPath = "/data"`. All declared, none set by hand, all
      correctness rather than tuning: two keepers (a second replica, or a deploy
      overlapping old and new) plan identical actions from identical state and
      double-submit; a keeper SIGKILLed before it flushes in-flight state may
      re-send on restart; and because the keeper serves no HTTP, an inactivity
      heuristic would read it as idle and sleep it, locking every user path 30
      minutes later.
- [ ] **Dead-man's switch armed.** `KEEPER_HEARTBEAT_URL` at ~3 × `KEEPER_INTERVAL`.
      In-tick alerts cannot fire when the process is dead, so this is the only
      thing that catches the failure that actually locks users out.
- [ ] **Kill switch is `KEEPER_READ_ONLY=1`**, not `.keeper-kill` — a kill file on a
      container disk needs a shell to create and vanishes on the next redeploy,
      undoing your emergency stop.
- [ ] Keeper runs clean for a full day before the first deposit.

**Keeper cadence is a liveness constraint, not a preference.** `deposit`,
`request_withdrawal` and `withdraw_instant` all revert `NavStale` once NAV is
30 minutes old, and while Parked only `settle` refreshes it. `KEEPER_INTERVAL`
must stay ≤ 900s on mainnet; the env loader enforces this.

---

## Stage 7 — Seed the vault, yours only

The deposit here is not a test of the deposit path — the fork proved that. It is
the hedge's collateral, and it is the reason the cap stays at your own size until
Stage 8 opens it.

- [ ] **Cap set to just above your own deposit.** Nobody else's money arrives
      before the position it is meant to be in.
- [ ] **Size the deposit to clear the hedge floor.** `PERP_MIN_DEPLOY_USDC` is
      1000 and spendable is ~0.9x NAV, so the hedge cannot open at all below
      **$1,112 of NAV**, and wants about **$2,000** for the 80% headroom that
      absorbs switch costs and fees without silently failing to re-open. A seed
      that clears the floor by a hair leaves you debugging a `regime` duty that
      is behaving correctly.
- [ ] Watch a full parked cycle: NAV refreshing every tick, the queue draining,
      Kamino lending and harvesting, fees accruing where you expect.

---

## Stage 8 — Normal mode, before the cap opens

- [ ] **Confirm the Phoenix capability grant landed.** Requested at Stage 6; our
      contact enables `CAN_DEPOSIT` / `CAN_WITHDRAW` on the trader PDA, lifting
      flags 6 → 63. Only the two margin bits (`1<<4 | 1<<5`) are actually
      required, so a lower value that includes them is fine.
      `npm run phoenix:status` reads them back.
      This is the one launch input on somebody else's clock — if it is slow, the
      vault sits parked on your own money, which costs nothing but time.
- [ ] **Validate the Phoenix REST trader schema.** `readMarginHealth` parses a
      response shape that has never been observed for a real trader — Phoenix's
      view cannot see a fork trader, so this is genuinely first-run on mainnet.
      It is only a NAV cross-check (NAV itself is composed from chain state), but
      confirm the shape before trusting the alert it drives.
- [ ] Open the first position **manually and small**, with `KEEPER_PERP=0`
      still set. Confirm the fill, the hedge ratio, and that `attest_nav` tracks
      NAV through it. A human watches the first fill on this venue exactly once;
      spend it here rather than on a keeper-built one.
- [ ] **Raise `min_dwell_seconds` to 21 days** — one `update_params`, and only
      now. `initialize` set it to 12h because it stamps `last_mode_change_ts`
      and `open_position` measures dwell against it, so a long value at init
      blocks the *first* hedge for that long. Once a position exists the guard
      has something to guard. On the 316-day window every round trip lasts
      50+ days, so 21 days changes nothing there; it is a floor under the
      whipsaw that sample did not contain.
- [ ] **Delete the `KEEPER_PERP=0` override.** The profile already sets 1, so
      removing the variable is the whole arming step, and `config:check`'s perp
      warning going quiet is how you confirm it took.
- [ ] Watch `attest_nav` for a full day before trusting it unattended. In Normal
      mode `settle` stops writing NAV entirely, so this duty alone stands between
      the vault and every user path freezing.
- [ ] **Only now raise the cap**, in steps, not at once. The v1 ceiling is
      **$500k** — set by what Phoenix's book can absorb under
      `min(15% OI, 25% median daily volume)`, **re-measured, never quoted**:
      `npm run phoenix:capacity`.

---

## Rollback, by stage

| Stage | If it goes wrong | Cost |
|-------|------------------|------|
| 3 — deploy | Upgrade authority still on the deploy key: redeploy over it. | Rent, already spent |
| 4 — init / arm | `update_params` fixes any parameter. A wrong `authorized_keeper` is one instruction. A wrong **admin** is not, which is why the handoff is two-step — and why it is Stage 5, not here. | Free while the vault is empty |
| 4 — init, params wrong in a way `update_params` cannot reach | Redeploy under `--rotate-id` and initialize again. `initialize` runs once per program id. | Another ~5 SOL |
| 5 — handover | Before `accept_admin`, the proposal is inert and can be replaced. After it, only the multisig can act — verify `vault.admin` before discarding the deploy key. | Recoverable only while the deploy key exists |
| 6–7 — parked, your money only | `set_pause(true)` stops deposits immediately. `init_wind_down` is the terminal exit and always available to admin; it pays holders out pro-rata and cannot be escaped, not even by unpausing. | Yours, at NAV |
| 8 — normal, before the cap opens | `close_position` unwinds deliberately; `emergency_close` is permissionless and fires on the drawdown breaker. If NAV attestation dies, `settle` auto-pauses after 2h, which re-opens the permissionless close back to Idle. Setting `KEEPER_PERP=0` stands the keeper down without touching the position, and without stopping `settle`. | Unwind slippage, on your own seed |
| 8 — normal, cap raised | Same instruments, other people's money. This is why the cap is the last thing that moves. | Unwind slippage, shared pro-rata |
| Audit finds something post-launch | `set_pause(true)` immediately; if non-recoverable, `init_wind_down` and coordinate a redeploy under a new program id. | Wind-down + a fresh deploy |

---

## What is genuinely unproven at launch

Say these out loud rather than discovering them:

1. **The Phoenix REST trader schema** (Stage 8) — unobservable before mainnet.
2. **The builder fee** on Phoenix. Unconfirmed, and it eats into carry.
3. **Real-money operational load.** Every mechanism is fork-proven (26 Aug
   2026), including the pause, the admin handoff and the wind-down. None has run
   against real deposits, real congestion, or a real incident at 3am, and no
   amount of forking fixes that. It is the reason the first deposit is yours and
   the cap opens in steps.
