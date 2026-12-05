# scripts/

TypeScript around the ksUSD vault program. Everything here runs under `tsx`
(`npx tsx <file>`), never `ts-node` — `onboard/` is the exception, an isolated
workspace with its own toolchain.

Config comes from `.env` (copy `.env.example`) or the shell — the shell wins.
`.env.example` is **generated** from the schema in `lib/env.ts`; refresh it with
`npm run env:docs` rather than editing it by hand. Run the underlying script
directly and it prints to stdout without writing the file.

## Layout

| Path | What lives there |
|---|---|
| `keeper/` | The keeper: `index.ts` is the tick loop, `duties/` is one file per duty. `npm run keeper` |
| `lib/` | Shared machinery — `policy.ts` (all the pure planning math), `tx.ts` (build/simulate/send/confirm), `duty.ts`, `state.ts`, `env.ts`, plus one module per venue (`phoenix`, `kamino`, `jupiter`, `pyth`, `rates`) |
| `mainnet/` | Deploy, bootstrap, parameters, and the go/no-go checks. See `mainnet/README.md` |
| `fork/` | Mainnet-fork proofs and their fixtures. See `fork/README.md` |
| `devnet/` | Devnet bootstrap and throwaway helpers |
| `phoenix/` | `capacity.ts` — measures the venue and derives the deposit cap and the rebalance clip. `monitor.ts` — venue health: liquidation lag, funding behaviour, OI concentration (`npm run phoenix:monitor`). Its tape and samples land in `phoenix/data/` |
| `simulations/` | The backtest and its data pipeline |
| `onboard/` | Phoenix trader registration (`npm run phoenix:status`) and the live SOL-PERP market read (`npm run phoenix:asset-id`). **Isolated sub-workspace** — `@solana/kit` (web3.js v2) with its own `node_modules`, deliberately not linked to the v1 code here |
| `config.ts` · `connection.ts` · `oracle.ts` | Network/address resolution and the jitoSOL redemption rate |

## The commands worth knowing

```bash
npm run keeper            # the tick loop
npm run keeper:dry        # plan only, send nothing
npm run keeper:once       # a single tick, then exit
npm run keeper:status     # read current vault + venue state

npm run config:check      # is the keeper's config runnable? Decided without a round-trip
npm run env:docs          # regenerate .env.example from lib/env.ts

npm test                  # pure policy unit tests (fast)
npm run typecheck         # tsc --noEmit over scripts/ and tests/
npm run test:fork         # integration; needs a local validator, skips without one
```

Bringing a vault up, in the order you run them:

```bash
npm run freeze:check      # is this tree deployable right now?
npm run oracle:doctor     # are the oracles usable right now?
npm run phoenix:asset-id  # PHOENIX_PERP_ASSET_ID — init refuses to guess it
npm run init:dry          # plan the vault bootstrap, send nothing
npm run init              # bootstrap the vault. Runs ONCE, ever.
npm run phoenix:capacity  # measure the venue → deposit cap + rebalance clip
npm run params:set        # arm the guards that ship at 0 (see below)
npm run phoenix:status    # the trader's capability flags — is the grant live?
```

## One thing to know before going live

`initialize` turns rebalancing **on** (`delta_band_bps = 25`) but leaves the two
parameters that *bound* a rebalance at 0 — `max_rebalance_clip_lots` and
`max_position_base_lots`, both meaning "no limit". They are admin-only and the
program cannot pick them itself, because it never sees the order book. So they
are part of the bootstrap, not a follow-up: Stage 4 of
[the runbook](../docs/MAINNET_LAUNCH_RUNBOOK.md) arms them with the deploy key,
before admin moves to the multisig, and `npm run freeze:check` is the gate.
