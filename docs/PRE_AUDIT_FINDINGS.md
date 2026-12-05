# Pre-audit findings

Self-review of the `keystone-finance` program ahead of external audit, 26 Aug 2026.
Written to be handed to the auditor as a starting point, not as a clean bill of health.

Six issues were raised. Five were real and are fixed, each verified by execution rather than
by reading. One was withdrawn: it rested on an assumption the code disproved.

The last of them (O5) only surfaced because the deploy was *rehearsed* end to end rather
than reviewed — which is the argument for rehearsing it.

| | | Status |
|---|---|---|
| F1 | A permissionless caller could strip the hedge off entirely | fixed |
| F2 | A permissionless caller could liquidate rather than defend | fixed |
| O1 | `initialize` could be front-run between deploy and init | fixed, proven |
| O2 | Eight instructions had never been executed | closed — all eight now driven |
| O3 | The keeper-independent backstop depends on the keeper | withdrawn — the claim was wrong |
| O4 | The fork harness could not boot, and hid its own breakage | fixed |
| O5 | `authorized_keeper` silently defaulted to the admin key | fixed |

---

## Fixed during this review

### F1 — A permissionless caller could strip the hedge off entirely  ·  was: high

`reduce_position` opens to anyone once margin health falls below `hard_margin_floor_bps`.
The spot-sale leg was conditional on the caller supplying a Jupiter route:

```rust
if jitosol_to_sell > 0 && !jupiter_swap_data.is_empty() {
```

Passing empty swap data skipped it — but the short was still bought back. A stranger could
call with `lots` set to the entire position and no route, closing the whole short while every
lot of jitoSOL stayed put. The vault ends fully long SOL, unhedged. Because `after_signed == 0`
sets the mode to `Idle` and `rebalance_hedge` requires `Normal`, the automatic delta correction
could not repair it; recovery needed the keeper, in exactly the scenario where the keeper being
down is the premise.

This is the failure the instruction's own header exists to prevent, mirrored: it warns that
selling spot alone leaves the vault net *short*, and this left it net *long* by the same
mechanism running the other way.

The oracle read sat inside that branch too, so omitting the route also skipped the staleness
and confidence checks on the way past.

**Fix.** Both legs move or neither does, enforced *outside* the branch so it cannot be bypassed
by omission. Also corrected: the emitted event reported `jitosol_sold` as the *intended* slice
rather than the measured one, so a skipped sale logged a proportional de-lever that had not
happened — monitoring would have shown the attack as a routine defensive reduction.

### F2 — A permissionless caller could liquidate rather than defend  ·  was: medium

The reduction was bounded only by the outstanding position (`lots <= current_lots`), so one call
could unwind the entire book when a slice would have restored health. With F1 fixed the result is
delta-flat rather than directional, so this is griefing rather than a hole — but it still ends the
carry and pays round-trip slippage on both legs, and the forced flow (perp buy pressure, spot sell
pressure) is positionable against.

**Fix.** A non-keeper is capped at the reduction that restores health to `min_margin_bps`, the same
ratio `open_position` demands on entry. Restoring only to the hard floor would leave the position
one tick from re-opening the window and would flap. The keeper is deliberately unbounded — it is
trusted to close fully. Five unit tests, including that the permitted amount actually reaches the
target and that a wiped-out collateral balance still permits a full unwind.

---

## Raised, and how each was resolved

### ~~O1~~ — `initialize` can be front-run  ·  FIXED 26 Aug

`initialize` creates a singleton PDA (`seeds = [b"vault"]`) with `payer = admin`, and `admin` is an
**unconstrained `Signer`**. Deploy and initialize are separate steps by design — `deploy-mainnet.sh`
states "It does NOT initialize the vault — that is `init-v1.ts`, run afterwards" — so between the two
there is an open window in which any observer can call `initialize` and become admin.

**What the attacker gets.** An empty vault. No user funds exist yet. They would hold `vault.admin`,
and so `update_params`, `set_oracles`, `enable_*`, `init_wind_down` and `transfer_admin` over a vault
with nothing in it.

**Why it is not critical.** Detection is certain: our own `initialize` fails because the account
exists. The remedy is `deploy-mainnet.sh --rotate-id` and redeploy, which the script already supports.
Realistic cost is a redeploy and the confusion around it, not loss of funds — *provided* nothing is
announced before the vault's admin is verified.

**The standard fix and why it is not applied yet.** Anchor's documented pattern constrains the
initializer to the program's upgrade authority:

```rust
#[account(constraint = program.programdata_address()? == Some(program_data.key()))]
pub program: Program<'info, KeystoneFinance>,
#[account(constraint = program_data.upgrade_authority_address == Some(admin.key()))]
pub program_data: Account<'info, ProgramData>,
```

The fork harness loads the program with `--bpf-program`, which installs it **non-upgradeable** —
there is no `ProgramData` account on the fork at all. Adding the constraint makes `initialize`
impossible in every fork test, and the fork suite is the only thing that proves this program works.

Three ways forward, in order of preference:

1. **Adopt the constraint and switch the fork to a real upgradeable deploy.** `start-fork.sh` would
   `solana program deploy --upgrade-authority scripts/fork/admin.json` after boot instead of
   `--bpf-program`. This also closes a fidelity gap that exists today independently of this finding:
   the fork currently exercises a non-upgradeable program while mainnet will run an upgradeable one.
   Cost: a change to test infrastructure immediately before an audit.
2. **Accept, and close the window operationally.** Run `init-v1.ts` in the same operator session as
   the deploy, and have it assert `vault.admin` matches the expected key before any announcement.
   Cost: the race stays open, and the mitigation is procedural.
3. **Pin an expected initializer as a build constant.** Cheap on-chain, but cluster-specific and
   awkward across fork, devnet and mainnet.

**Resolved by (1).** The constraint is in, and `start-fork.sh` now does a real
`solana program deploy --upgrade-authority` instead of `--bpf-program`. Proven rather than
assumed — `npm run fork:init-authority` drives both halves against a real upgradeable deploy:
a stranger is rejected with `Unauthorized`, the authority passes the gate and fails later on
the pinned-mint check, which only runs once account constraints are satisfied. The existing
fork suite passes 27/27 on the new deploy path.

### ~~O2~~ — Eight instructions had never been executed  ·  CLOSED 26 Aug

Neither a fork test nor a Rust unit test, and zero call sites anywhere in `scripts/` or `tests/`:

| Instruction | What it is | Why it matters |
|---|---|---|
| `set_pause` | the emergency stop | If it does not work, there is no emergency stop |
| `transfer_admin` / `accept_admin` | two-step handoff to the multisig | Runs once, at the most consequential moment; a failure here can strand admin. Already an open checklist item |
| `init_wind_down` / `claim_wind_down` | terminal exit | The path that returns funds if the protocol shuts down |
| `pay_from_reserve` | moves reserve capital | Value-moving and unexercised |
| `reset_peak` | clears the drawdown high-water mark | Feeds the drawdown guard |
| `collect_fees` | fee collection | The arithmetic is unit-tested; the instruction has never run. "First `collect_fees` cycle after 30 days" is on the launch checklist |

These are not hot paths in normal operation, which is presumably why they were never driven. Three of
them — the pause, the admin handoff, and the wind-down — are the ones that only ever run when
something has already gone wrong or is ending, which is the worst time to discover they do not work.

**Progress, 26 Aug.** `tests/fork/06-cold-paths.test.ts` now drives six of the eight against a real
fork (the two terminal ones are held back — see below). Running it established, by execution rather
than by reading:

- **`transfer_admin` + `accept_admin` work end to end.** The proposal records without moving the
  authority, and accepting moves it. This is proven in the most direct way available: an early run
  of the test moved the fork's admin to an ephemeral `Keypair.generate()` and the hand-back did not
  complete, stranding the fork vault under an authority nobody held. That is precisely the
  production failure the two-step design exists to prevent, reproduced accidentally. The test now
  uses a deterministic key and recovers the authority on setup if a previous run left it moved.
- **`set_pause` takes effect**, not just as a flag — subsequent instructions failed `Paused`.
- `reset_peak`, `pay_from_reserve` and `collect_fees` executed and were correctly rejected on the
  admin check once the authority had moved. Their happy paths still need a clean fork.

**Closed.** `tests/fork/06-cold-paths.test.ts` is green at 12/12 and runs in the normal suite;
`tests/fork/07-wind-down.test.ts` is green at 6/6 behind `npm run test:fork:terminal`, kept separate
because `init_wind_down` is irreversible and ends the fork.

Three things only execution could have told us:

- **`reset_peak` was tested backwards at first.** It is not a "lower the bar" control — it *refuses*
  unless the share price has fully recovered to the old peak. That refusal is the security property:
  without it an admin could walk NAV down toward the emergency-close threshold, re-anchor the peak at
  each lower price, and suppress the permissionless circuit breaker indefinitely.
- **Wind-down is stronger than documented.** `set_pause` itself is refused once WindDown is active,
  so the shutdown does not merely rest on the pause flag staying set. An admin cannot lift it.
- **`set_pause` genuinely gates**, rather than only setting a flag — a paused vault refuses deposits.

### ~~O3~~ — The keeper-independent backstop depends on the keeper  ·  WITHDRAWN, the claim was wrong

**Kept here because being wrong in this direction is the dangerous one.** The finding as first
written said: the permissionless de-lever's spot leg reads the jitoSOL oracle at the 3600-second
bound; that feed is refreshed by our keeper; therefore the backstop stops working about an hour after
the keeper does, and the header's claim that "a defence depending on one keyholder being awake is not
one" is overstated.

The middle step is false. `update_price_feed` on Pyth's push-oracle program takes only a `payer`
signer, so **refreshing a canonical feed is permissionless**, and it writes the account IN PLACE —
same address, so `vault.jitosol_oracle` stays pinned. The keeper runs the refresh for reliability,
not because it holds any right to. Not inference: proven end to end on the fork by
`scripts/fork/pyth-refresh-proof.ts`.

So a defender who finds the mark stale can refresh it themselves and then call. No keeper is involved
at any point, and the backstop is keeper-independent exactly as claimed.

What remains is friction, not dependency: the refresh is two versioned transactions and needs an
ephemeral signer, so a permissionless defender does a little more work than the keeper would. Worth
an auditor knowing. Not worth a code change, and emphatically not worth loosening the price floor to
avoid.

### ~~O4~~ — The fork harness could not boot, and hid its own breakage  ·  FIXED 26 Aug

Two independent faults surfaced while trying to drive O2, either of which stops the suite booting at
all — and a suite that cannot boot proves nothing.

1. **A pinned account that has never existed.** `WORMHOLE_GUARDIAN_SET` was set to guardian set *7*
   derived under Pyth's Wormhole receiver. Only set *0* exists under that program; sets 3–7 exist
   under the core bridge, which is a different program the receiver does not read. Cloning it could
   never succeed, so `start-fork.sh` could not boot. The line arrived in an unreviewed
   `wip: auto-commit`. Fixed by repointing at set 0, after which the fork boots and the suite passes.

2. **An unauthenticated dependency on a public endpoint.** `prepare-pyth-fork.ts` fetches from
   `hermes.pyth.network`, which began returning HTTP 401 partway through this review and blocks the
   boot entirely. `PYTH_HERMES_URL` is overridable, so a keyed endpoint fixes it, but there is no
   fallback and no cached fixture — the whole fork suite is one third-party rate limit away from
   being unrunnable.

**Both fixed.** The guardian set is repointed at set 0, which exists. The Hermes fallback is now
**opt-in** (`PYTH_ALLOW_STALE_MARK=1`) rather than automatic, because falling back silently was worse
than failing: with the cloned mark the jitoSOL price no longer agrees with the stake pool's
redemption rate, so the depeg guard fires and a healthy vault auto-pauses. That was measured, not
theorised — it turned a passing oracle test into a failing one for a reason unrelated to the program.
When the flag is used, the fixtures write a marker and the peg-sensitive assertion skips with its
reason stated instead of reporting a fault that is not there.

Still worth telling the auditor what a green run means: the fork depends on live mainnet state and a
public price API, so a pass is evidence about the code *and* about the weather that day.

### ~~O5~~ — The keeper key silently became the admin key  ·  FIXED 26 Aug

Found by rehearsing the deploy rather than reading it. `init-v1.ts` sets
`authorized_keeper` from `KEEPER_PUBKEY`, **defaulting to the admin wallet when that
variable is unset**. The keeper runs hot — its key lives in the keeper's container
environment — while the admin key is meant to be cold. Equal keys mean anything reaching
that container holds vault admin: rewrite parameters, repoint the oracles, wind the vault
down.

One forgotten environment variable produced that, silently, on a one-shot instruction.

The runbook claimed a safety net for exactly this — "the keeper refuses to start if they
are the same key". **No such check existed anywhere in the codebase.** A stated control
that is not implemented is worse than a known gap, because it stops anyone looking.

**Fixed in four layers**, because a misconfiguration that is silent and unrepeatable deserves
more than one:

| Layer | What it stops |
|---|---|
| **The program** | `initialize` and `update_params` reject `authorized_keeper == admin`; `transfer_admin` and `accept_admin` reject the reverse — handing admin *to* the keeper. `KeeperMustNotBeAdmin`, appended so existing error codes do not shift |
| `init-v1.ts` | Refuses on mainnet before sending, with the fix in the message (`ALLOW_KEEPER_IS_ADMIN=1` overrides, for fork and local runs) |
| `freeze:check` | A **key separation** gate that fails on a live vault however it got that way |
| Keeper preflight | Refuses to start and pages if its own key is the admin |

The on-chain check is the one that matters: it is the only layer no script can bypass, and the
scripts were the problem. It also closes a direction the original finding missed — the collision
can be created from *either* side, and only blocking the keeper assignment would have left
`transfer_admin(keeper_pubkey)` wide open. Re-checked at acceptance too, since the keeper can
rotate between a proposal and its acceptance.

A second, separate copy of the false claim was still in the runbook's key-setup section. Rather
than soften it, the keeper now does refuse — so the sentence is true instead of edited away.

Verified on the fork: 40/40 including both new invariant tests, `init-v1.ts` refuses, and the gate
reports key separation on a correctly-initialized vault.

---


## What was checked and found sound

- **Authority.** Every value-moving instruction is `require_keeper` or admin-gated. The permissionless
  set is `deposit`, `request_withdrawal`, `withdraw_instant`, `process_withdrawal`, `claim_wind_down`,
  `emergency_close` (once tripped), `settle`, `initialize` (O1) and `reduce_position` (below the floor).
- **Slippage on the permissionless path.** `min_usdc_out.max(oracle_floor)` — a caller can tighten the
  bound but never loosen it. The *source* is bounded too (`jitosol_spent <= jitosol_to_sell`), so a
  hostile route cannot sell more of the spot leg than was authorised while still satisfying the floor.
- **Proceeds routing.** A non-keeper is locked to `Margin`, so a stranger can defend the position but
  cannot move value into the buffer.
- **Partial fills.** The spot leg is sized against `closed_lots` read back from the venue, not against
  the request, so a partial buy-back cannot leave the book net short.
- **Reduce-only on buy-backs.** Caps the fill at the outstanding position, so an overstated size cannot
  buy through zero and flip the vault long.
- **Size caps.** `max_position_base_lots` is checked against the resulting total rather than the
  increment, so a caller cannot step past it one clip at a time.
- **Guard defaults.** Six guards ship at `0` (= disabled). `freeze:check` now decodes the live vault and
  fails on any unset one, and fails rather than warns when a deployed vault will not decode at all.
