# Integration tests

Real `keystone-finance` program, real keeper duties, local validator.

They **skip automatically** when no validator is reachable, so `npm test` stays
green without one.

## Run

Boot the fork with `start-fork.sh`. Do not hand-roll the validator command: it
deploys the program **upgradeably**, and `initialize` requires its caller to be
the program's upgrade authority, so a genesis-loaded program (`--bpf-program`)
has no ProgramData account and can never be initialized. It also clones the full
Phoenix / Ember / Kamino / Jupiter account set and writes the GLOBAL_CONFIG
fixture the capability self-grant needs — two dozen accounts, not three.

```bash
scripts/fork/start-fork.sh        # builds if any source is newer, then boots
npm run test:fork                 # the default suite
npm run test:fork:terminal        # wind-down; irreversible, reboot the fork after
```

`start-fork.sh` prepends `~/.avm/bin` so `anchor` resolves to 0.32.1 — bare
`anchor` on this machine falls through to 0.31.1, which builds a binary that will
not reproduce from the audit-locked commit.

### Two things that will stop you

- **Hermes needs a key.** `prepare-pyth-fork.ts` fetches a fresh SOL/USD mark and
  the public endpoint now answers `HTTP 401`. Set `PYTH_HERMES_URL` to a keyed
  endpoint for a faithful fixture, or boot with `PYTH_ALLOW_STALE_MARK=1` to use
  the cloned on-chain mark — in which case the peg-sensitive oracle case skips
  itself and says so, because the mark will not match the pool.
- **The Phoenix grant needs a funded key.** `start-fork.sh` funds the fork admin
  but not the risk authority, so `fork-grant.ts` fails every instruction with a
  bare `AccountNotFound` until you airdrop it:

  ```bash
  solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) \
    --url http://127.0.0.1:8899
  ```

`e2e.ts` is not idempotent — it aborts with `Allocate: account already in use` if
a vault exists. Reboot the fork before re-running it.

Tests run with `--test-concurrency=1`: the vault PDA is a singleton
(`seeds = [b"vault"]`), so all tests share one vault. `setup()` initializes it
on first call and **adopts** it afterwards, using deterministic keypairs so a
second test process can reconstruct the signing keys.

Restart the validator with `--reset` for a clean vault.

## What is covered

| Area | Notes |
|---|---|
| `settle` | NAV refresh, `last_nav_attest_ts`, NAV == idle + reserve while parked |
| `preflight` | rejects a signer that is not `vault.authorized_keeper` |
| queue drain | FIFO order, out-of-order rejection, `min(usdc_owed, shares × price)` haircut |
| queue accounts | **rent → `request.user`**, **USDC → `request.user_usdc_account`** — the two bugs in the old `scripts/devnet/drain-queue.ts` |
| tx layer | simulation-derived CU limit, real send+confirm, terminal-vs-retryable classification |
| parked-only | pins the `settle` / `phoenix_initialized` blocker (see below) |
| real Pyth reader | `04-oracle`, on the mainnet fork only — see below |

## What is NOT covered, and why

**Anything touching Kamino** — `lend_idle_usdc`, `unlend_usdc`, `harvest`.

`scripts/fork/start-fork.sh` clones real Kamino state, but its own NOTE records
the blocker: the cloned reserve carries a mainnet `last_update` slot (~435M)
while a fresh validator boots near genesis, so Kamino's slot-elapsed interest
math overflows on `RefreshReserve`, and `--warp-slot` that far stops the
validator binding RPC. Testing the lending leg needs a **snapshot-based fork**
(`agave-ledger-tool`) or a slot-aligned validator.

Until then the lending path is covered by:
- the policy unit tests (`npm test`) for all the decision logic, and
- `KEEPER_MODE=simulate npm run keeper` against a real cluster, which builds and
  simulates every instruction against live Kamino state without sending.

## The real Pyth reader

`04-oracle` needs the **mainnet fork** (`scripts/fork/start-fork.sh`), not the plain validator above, because it drives the real reader against real `PriceUpdateV2` accounts. It skips itself when the fork's Pyth fixtures are absent. It also asserts the reader is real — handing `attest_nav` a system-owned account and requiring it be rejected — because a stubbed reader would pass every other assertion in the file vacuously. That was a skip condition while a `devnet` feature could stub the readers; the feature is gone, so it is an assertion.

The reader had never once executed on-chain before this suite existed. It did not work: `try_from_slice` rejects every real Pyth account, because Anchor sizes `verification_level` for its two-byte variant while Pyth writes the one-byte one, and borsh 0.10 refuses to leave the trailing byte unread.

On the fork the harness uses the **real cloned USDC and jitoSOL mints** and funds test users by transferring out of `scripts/fork/user-usdc.json`, because `initialize` pins the real mints unconditionally and real USDC has no local mint authority.

---

## Test ordering

Files are prefixed `01-`, `02-` because node's test runner sorts them
alphabetically and the vault PDA is a **singleton**:

- `01-parked-only` must claim a fresh vault so it can initialize WITHOUT
  `enable_phoenix`. It skips itself if the vault already exists.
- `02-keeper` adopts whatever vault exists, using the same deterministic
  keypairs (`fixedKeypair`), and works against a Phoenix-less vault.

Restart the validator with `--reset` before a full run.

## Fixed: parked-only vaults could not settle

`settle.rs` used to require `vault.phoenix_initialized`, which a bootstrap without `enable_phoenix`
leaves false — so every `settle` reverted, and since `settle` is the only writer
of `last_nav_attest_ts` while Idle, all deposits and withdrawals began reverting
with `NavStale` 30 minutes after init. The requirement is gone (nothing in
settle's Idle path touches Phoenix). `01-parked-only.test.ts` proves the full
parked journey — init → settle → deposit → withdraw — on a vault with
`phoenix_initialized = false`.
