# The 30-day devnet soak

The soak proves the keeper survives a month unattended. It does not prove the
program is correct — the fork tests did that. It gates beta, not the deploy.

**The rule:** hands off. If you have to step in, that is a finding: write it
down, fix it, and the 30 days restart.

---

## Setup

Deploy exactly as in [README.md](README.md), with these differences:

| Variable | Value |
|---|---|
| `KEEPER_PROFILE` | `devnet-soak` |
| `KEEPER_WALLET_SECRET` | contents of `~/.config/solana/keeper-devnet.json` |
| `SOLANA_RPC_URL` | a keyed **devnet** endpoint — the public one rate-limits |
| `PYTH_HERMES_URL` | `https://pyth.dourolabs.app/hermes` — Pyth's recommended endpoint since the Core upgrade. `hermes.pyth.network` still works with the same key |
| `PYTH_HERMES_ACCESS_TOKEN` | a Pyth API key, from Pyth Terminal (free trial, then paid). Both Pyth endpoints answer 401 without one, the oracle refresh fails, and the depeg guard disarms once the jitoSOL mark passes 300s. The profile refuses to start without it |
| `ALERT_DISCORD_WEBHOOK` or `ALERT_TELEGRAM_*` | required — the profile refuses to start without a sink |
| `KEEPER_HEARTBEAT_URL` | required — a healthchecks.io check with a 15-minute period works. Alerts cannot fire from a dead process; this is what catches one |

The Dockerfile already points `KEEPER_STATE_FILE`, `KEEPER_AUDIT_FILE` and
`KEEPER_EVENT_FILE` at the `/data` volume.

The program on devnet must be the `devnet` build (`npm run build:devnet`), which
pins the devnet test USDC mint. See `scripts/devnet/README.md`.

---

## The three records

| Record | Where | Survives | Answers |
|---|---|---|---|
| Live logs | Railway log view | the plan's log retention, which can be shorter than 30 days | what is happening now |
| Event file | `/data/keeper-events.jsonl` | the whole soak | every restart, failed tick, warn, error and alert, plus one summary line per tick |
| The chain | the keeper key's transaction history | forever | when the keeper actually landed a `settle` — the keeper cannot misreport this |

Every log line is one JSON object, so Railway parses it into fields. The ones
worth filtering on:

| Filter | Shows |
|---|---|
| `@level:error` | anything that broke |
| `@level:warn` | degraded but running |
| `@msg:"tick complete"` | one line per tick: `actions_sent`, `duties_failed`, `nav_age_sec`, and `idle` saying why each duty did nothing |
| `@msg:"keeper starting"` | each start — more than one is a restart |
| `@alert:<key>` | one alert's history, e.g. `@alert:oracle-guard-down` |
| `@tick:<n>` | everything from one tick |

Transaction signatures are logged in full, so any line can be checked on an
explorer (set the cluster to devnet).

---

## Checking it

**Every day: nothing to do unless something pings you.** Discord or Telegram
carries alerts; healthchecks.io emails when the heartbeat stops.

**Every week, and at the end:** run the report from your laptop.

```bash
# Chain only — needs nothing from Railway
SOLANA_NETWORK=devnet npm run soak:report

# With the event file, for the why behind any gap
railway ssh            # then: cat /data/keeper-events.jsonl  — copy it out
SOLANA_NETWORK=devnet npm run soak:report -- --events=./keeper-events.jsonl
```

It prints settles landed against expected, every gap in the keeper's on-chain
activity, every window where deposits and withdrawals would have reverted
`NavStale`, failed transactions, restarts, alerts, and the keeper's SOL balance.
It ends with `CLEAN` or a list of `FINDINGS`. `--json` gives the full detail.

## What counts as a finding

Anything the report lists, plus anything you had to touch. In practice:

- a gap past 30 minutes — users were locked out
- any restart after the first start — a crash, or someone redeployed
- a failed tick, a failed transaction, or an error line
- an alert that fired
- the keeper's SOL running low (budget roughly 0.1 SOL per month at devnet fees)

A clean soak is 30 consecutive days with the report reading `CLEAN`.
