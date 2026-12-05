# Deploying the keeper (Railway)

> Running the 30-day devnet soak? Follow this, with the changes in [SOAK.md](SOAK.md).

The keeper is a liveness dependency, not a background script. **While Parked,
`settle` is the only thing refreshing `last_nav_attest_ts`, and 30 minutes later
`deposit`, `request_withdrawal` and `withdraw_instant` all revert `NavStale`**
(`deposit.rs:65` and siblings). `withdraw_instant` alone tightens to 5 minutes
once the vault is paused, which the keeper answers by halving its own interval
for the duration. In Normal mode `settle` stops writing NAV entirely and
`attest_nav` takes over.

So the bar is: it restarts itself, it never runs twice, and it tells you when it
has stopped.

`Dockerfile` and `railway.toml` in the repo root are the whole deployment.

---

## Deploy

**1. Create the service**

Point a new Railway service at this repo. `railway.toml` selects the Dockerfile
builder, so there is nothing to configure in the UI.

**2. Add a volume, mounted at `/data`**

`railway.toml` sets `requiredMountPath = "/data"`, so a deploy without it fails
rather than silently running stateless. The Dockerfile already points
`KEEPER_STATE_FILE`, `KEEPER_AUDIT_FILE` and `KEEPER_KILL_FILE` there.

That matters because the state file holds in-flight transaction tracking,
written *before* confirmation so a crash mid-send cannot become a double-submit
on restart. On an ephemeral filesystem that guarantee is quietly gone.

**3. Generate the keeper key — locally, and only for this**

```bash
solana-keygen new --no-bip39-passphrase -o keeper.json
solana-keygen pubkey keeper.json
```

Fund it with a little SOL and nothing else (at least `KEEPER_MIN_SOL`, default
0.5 — below that it refuses to start rather than half-crank). It is a hot key:
its blast radius is strategy cranking, not custody.

Authorize it **from the admin key**:

```bash
DRY_RUN=1 npm run params:set -- --keeper=<keeper pubkey>   # read the diff
CONFIRM=1 npm run params:set -- --keeper=<keeper pubkey>
```

**4. Set variables**

Set `KEEPER_PROFILE` and it fills the posture — network, cadence, every policy
floor — leaving only what Railway alone can know. These are the rest:

| Variable | Value |
|---|---|
| `KEEPER_PROFILE` | `mainnet` — the one mainnet posture, hedge armed. See `scripts/lib/profiles.ts`. To stand the hedge down for an incident set `KEEPER_PERP=0` alongside it; `settle` keeps running, so user paths stay open. |
| `SOLANA_RPC_URL` | A paid endpoint, authenticated by the key in the URL. A public one will rate-limit the keeper. Leave the provider's **IP allowlist off** — Railway egress IPs are dynamic, so an allowlisted endpoint would start refusing the keeper without warning. |
| `KEEPER_WALLET_SECRET` | The **contents** of `keeper.json` — paste the whole `[1,2,3,…]` array. Base58 works too. |
| `VAULT_LOOKUP_TABLE` | The vault's address lookup table. Create it once with the admin key (`npx tsx scripts/mainnet/create-vault-alt.ts`, `CONFIRM=1` on mainnet) and paste the address it prints. Required with the hedge armed: without it the hedge open overflows the transaction size limit on some Jupiter routes. The keeper names any account the table is missing at startup; re-run the script with this variable set to append them. |
| `PYTH_HERMES_ACCESS_TOKEN` | A Hermes token from Pyth, sent as a Bearer header. `hermes.pyth.network` answers 401 without one, and without price updates the jitoSOL mark ages out and Normal mode stops. A provider that keys the URL itself goes in `PYTH_HERMES_URL` instead. |
| `KEEPER_HEARTBEAT_URL` | Dead-man's switch URL — see below. |
| `ALERT_PAGERDUTY_ROUTING_KEY` | …or `ALERT_DISCORD_WEBHOOK` / `ALERT_TELEGRAM_*`. At least one — on mainnet the keeper refuses to start without a sink, because an unmonitored keeper holding deposits is the failure you find out about on Monday. |

Anything you set yourself wins over the profile, so overriding one value does not
mean abandoning the rest.

`KEEPER_WALLET_SECRET` is read straight into memory and never written to disk,
so there is no keypair file in the image or on the volume. Delete your local
`keeper.json` once it is in Railway and funded.

**Check it before you run it:** `npm run config:check` runs the same validation
the keeper runs at startup, plus the reachability probes — it will tell you which
variable is missing rather than letting the keeper start and do nothing.

Full reference: `npm run env:docs` (writes `.env.example`).

**5. Verify before going live**

Set `KEEPER_MODE=dry-run` and `KEEPER_INTERVAL=0`, deploy, read the logs. It plans without
sending, and proves RPC, key, and that the keeper really is
`vault.authorized_keeper` — preflight pages loudly if it is not.

Then `KEEPER_MODE=simulate` (builds and simulates everything, reports compute
units, sends nothing). Then remove both and let it run.

**6. Confirm the constraints took effect**

`railway.toml` declares all of these, so there is nothing to set by hand — but
they are worth eyeballing on the service once, because each is a correctness
constraint rather than tuning:

| Setting | Why |
|---|---|
| `numReplicas = 1` | Two keepers plan identical actions from identical state and double-submit. Not a scaling knob. |
| `overlapSeconds = 0` | A deploy running old and new together is the same double-submit window as a second replica. |
| `drainingSeconds = 180` | The keeper handles SIGTERM by finishing its tick and flushing in-flight state. Killed before it can, that record is lost and the restart may re-send. |
| `sleepApplication = false` | The keeper serves no HTTP, so an inactivity heuristic reads it as idle — and a slept keeper locks every user path 30 minutes later. |
| `requiredMountPath = "/data"` | Deploy fails without the volume, rather than running with ephemeral state. |

Together, `overlapSeconds = 0` and `drainingSeconds = 180` mean a redeploy can
leave a gap of up to ~3 minutes with no keeper running. That is deliberate and
well inside the 30-minute NAV cliff: a missed tick is far cheaper than a
duplicated transaction.

---

## Knowing it is alive

`KEEPER_HEARTBEAT_URL` is pinged after every successful tick. Point it at a
dead-man's switch (Healthchecks.io, Better Stack) with a period of about
`3 × KEEPER_INTERVAL`.

**This is the one that matters.** In-tick alerts cannot fire when the process is
dead, and a dead keeper is the failure that actually locks users out. Alerts
tell you the keeper is unhappy; the heartbeat tells you it is gone.

Alerts are deduped per key on `ALERT_COOLDOWN_SECONDS` (default 30 min), so a
stuck condition pages once rather than 288 times a day. Three consecutive failed
ticks escalates from `warn` to `page`. Test the page path before opening
deposits — an alerting channel nobody has seen fire is not an alerting channel.

`npm run keeper:status` reads vault and keeper state on demand, from anywhere.

---

## Stopping it

**Set `KEEPER_READ_ONLY=1`.** The keeper keeps observing and alerting but skips
every write duty. This is the right first move in an incident: reversible, needs
no key, and you keep your telemetry.

Use the env var, not the `.keeper-kill` file. The file works, but on a container
platform it needs a shell to create and **silently disappears on the next
redeploy** — an emergency stop that undoes itself.

Removing the service is heavier: you lose observation too, and NAV starts ageing
toward the 30-minute cliff immediately.

Stopping the keeper is **not** how you stop the vault. That is `set_pause(true)`,
an admin instruction from the cold key.

---

## When the keeper is down

NAV has been ageing since the last tick landed. You have 30 minutes.

1. Read the deploy logs. Why did it exit?
2. **Out of SOL?** It refuses to start below `KEEPER_MIN_SOL`. Fund it; it
   recovers on the next restart.
3. **RPC dead?** Change `SOLANA_RPC_URL` and redeploy. Don't fall back to a
   public endpoint — it will rate-limit and you will be back here.
4. **Buying time.** `settle` is permissionless, so `npm run keeper:settle` from
   any funded key on any host refreshes NAV and nothing else — it cannot lend,
   unlend, or touch a position. Run it while you fix the real keeper.
5. **Can't fix it in 30 minutes?** `set_pause(true)` from cold. Paused is an
   honest state; silently reverting user transactions is not.

In **Normal** mode there is one further backstop: if NAV attestation dies,
`settle` auto-pauses after 2 hours (`NavAttesterStalled`), re-opening the
permissionless `emergency_close` route back to Idle. That is a backstop against
an absent operator, not a substitute for being present.

---

## Rotating the key

No downtime window needed:

1. Generate and fund a new keypair locally.
2. From the admin key: `CONFIRM=1 npm run params:set -- --keeper=<new pubkey>`.
3. Update `KEEPER_WALLET_SECRET` in Railway; the service redeploys.
4. Drain the old key's SOL and destroy it.

The keeper checks its identity against on-chain state at startup and **refuses
to run if its key is the vault admin** (`wallet.ts`), so a rotation that
accidentally points at cold fails at boot rather than quietly putting the admin
key on a hot host.

---

## Redundancy

v1 runs one keeper, deliberately — see `numReplicas` above. Redundancy here is a
**warm spare**: a second Railway service, kept stopped, configured and ready,
plus the dead-man's switch to tell you to start it. Genuine multi-operator
redundancy needs leader election and is post-v1.

`npm run keeper:settle` is the cheaper half of that. It runs `settle` and
nothing else, from a **different, non-keeper key** — safe to leave running
beside the primary, because a non-keeper signer cannot move the funding EMA
(`settle.rs`, audit finding F6) or reach any other instruction.

## Cadence

`KEEPER_INTERVAL=300`. The env loader refuses anything above 900s on mainnet
(`env.ts`) — that is the NAV staleness SLO, not a preference.
