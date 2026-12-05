/**
 * Named configuration profiles — the answer to "which twelve variables do I set
 * to bring this up?"
 *
 * WHY A TYPESCRIPT MODULE AND NOT A `.env.mainnet` FILE. `.gitignore` carries a
 * blanket `.env.*` with a single `!.env.example` negation, so a dotfile profile
 * would be silently untracked — the same class of bug as the blank
 * `SOLANA_RPC_URL=` that this whole change exists to kill. A module is committed
 * by construction, typechecked, and needs no parser.
 *
 * A profile is a FLOOR, never a ceiling. Precedence is
 *
 *     shell env  >  .env  >  profile  >  code default
 *
 * implemented as fill-only-if-blank. The blank case matters: operators leave
 * keys present and empty (the repo's own `.env` did exactly that), and a blank
 * has to count as unset here for the same reason `raw()` treats it that way.
 *
 * Profiles carry POSTURE, never SECRETS — see `SECRET_KEYS`.
 */

/**
 * Never allowed in a committed profile. Paid RPC endpoints carry their API key
 * in the URL, which is why `SOLANA_RPC_URL` is on the list and why every
 * profile declares `SOLANA_NETWORK` instead of letting the network be inferred
 * from an endpoint nobody can commit.
 */
export const SECRET_KEYS: readonly string[] = [
  "SOLANA_RPC_URL",
  "KEEPER_WALLET_SECRET",
  "KEEPER_WALLET_PATH",
  "KEEPER_HEARTBEAT_URL",
  "ALERT_DISCORD_WEBHOOK",
  "ALERT_TELEGRAM_BOT_TOKEN",
  "ALERT_TELEGRAM_CHAT_ID",
  "ALERT_PAGERDUTY_ROUTING_KEY",
  "PYTH_HERMES_ACCESS_TOKEN",
];

/**
 * The mainnet posture. There is exactly one, and it runs the hedge.
 *
 * Phoenix is what v1 IS — a vault that only lends USDC on Kamino is not the
 * product — so there is no parked variant to pick. Parked is a MODE the vault
 * enters on its own when funding stops paying, decided on-chain by the regime
 * rule. It is not a deployment choice, and a posture nobody selects is a
 * posture nobody can sit in for a month without noticing.
 *
 * Arming is not the same as opening, which is why one profile is safe. A
 * position needs FOUR things this file does not control: the capability grant
 * on the trader PDA, the rebalancer bounds set, funding through the threshold,
 * and NAV above the deploy floor. The keeper cannot manufacture any of them.
 *
 * To stand the hedge down for an incident, set `KEEPER_PERP=0` in the
 * environment — shell beats profile, `config:check` warns on every boot while
 * it is set, and `settle` keeps running so users can still deposit and
 * withdraw. That is the surgical brake; `KEEPER_READ_ONLY=1` is the blunt one
 * and takes the user paths down with it.
 *
 * `PERP_MIN_DEPLOY_USDC` stays at its stock **1000**, and with the hedge armed
 * from the start that is a sizing requirement on the seed deposit rather than a
 * footnote. The floor is the economic statement — "do not open a position too
 * small to be a real one" — and the deposit is the thing sized to it. Spendable
 * is 0.9x NAV (10% liquidity buffer, of which 2% stays raw), so 1000 needs
 * **$1,112 of NAV to open at all** and about **$2,000 for 80% headroom**, which
 * is what absorbs switch costs and fees without the hedge silently failing to
 * re-open.
 *
 * `HARVEST_MIN_USDC` is lowered, 5 -> 1, and for a different reason.
 * `harvestDue`'s time backstop only applies once a harvest has happened
 * (`lastHarvestAt === undefined` returns false), so the FIRST one is purely
 * floor-gated. Hedged, only the ~8% liquidity buffer is lent, so at $2,000 the
 * stock $5 floor would take most of a year to reach and the share price would
 * sit flat that whole time; $1 reaches it in weeks. A harvest transaction costs
 * a fraction of a cent, so $1 is still far above the dust the floor exists to
 * avoid.
 */
const MAINNET: Record<string, string> = {
  SOLANA_NETWORK: "mainnet",

  KEEPER_MODE: "live",
  KEEPER_INTERVAL: "300",
  KEEPER_MIN_SOL: "0.5",
  KEEPER_LOG_JSON: "1",

  KEEPER_PERP: "1",
  KEEPER_AUTO_MARGIN: "1",
  PERP_RESPECT_VENUE_CAP: "1",
  PERP_MIN_DEPLOY_USDC: "1000",
  NAV_ATTEST_MIN_INTERVAL_SEC: "300",

  KEEPER_TX_ATTEMPTS: "4",
  KEEPER_CU_PRICE_MIN: "1000",
  KEEPER_CU_PRICE_MAX: "1000000",
  KEEPER_CU_LIMIT_MARGIN: "1.25",
  KEEPER_CONFIRM_TIMEOUT_MS: "90000",

  LEND_MIN_USDC: "50",
  HARVEST_MIN_USDC: "1",
  HARVEST_MIN_BPS: "1",
  HARVEST_MAX_INTERVAL_SEC: "86400",

  QUEUE_MAX_PER_TICK: "8",
  QUEUE_SLA_SECONDS: "3600",

  HYSTERESIS_BPS: "300",
  FUNDING_TIMEOUT_MS: "8000",
};

export const PROFILES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  /** The one mainnet posture: everything running, hedge armed. */
  mainnet: MAINNET,

  /** Devnet integration work — planning only, human-readable logs. */
  devnet: {
    SOLANA_NETWORK: "devnet",
    KEEPER_MODE: "dry-run",
    KEEPER_INTERVAL: "300",
    KEEPER_PERP: "0",
    KEEPER_LOG_JSON: "0",
  },

  /**
   * The 30-day devnet soak: live sends on the parked leg, mainnet cadence and
   * logging, hedge off because Phoenix does not exist on devnet. It needs the
   * program built with `npm run build:devnet` — the mainnet binary pins
   * mainnet USDC, which devnet does not have.
   */
  "devnet-soak": {
    SOLANA_NETWORK: "devnet",
    KEEPER_MODE: "live",
    KEEPER_INTERVAL: "300",
    KEEPER_MIN_SOL: "0.5",
    KEEPER_LOG_JSON: "1",
    KEEPER_PERP: "0",
    KEEPER_TX_ATTEMPTS: "4",
    KEEPER_CONFIRM_TIMEOUT_MS: "90000",
    QUEUE_MAX_PER_TICK: "8",
    QUEUE_SLA_SECONDS: "3600",
  },
};

export function profileNames(): string[] {
  return Object.keys(PROFILES);
}

/**
 * Apply `KEEPER_PROFILE` to `process.env`, filling only what is unset or blank.
 *
 * Called from `loadEnv` before anything is parsed. Returns the profile name so
 * the startup banner can say which posture is in force — a profile nobody can
 * see in the logs is a profile nobody can debug.
 */
export function applyProfile(): string | undefined {
  const nameRaw = process.env.KEEPER_PROFILE;
  const name = nameRaw === undefined || nameRaw.trim() === "" ? undefined : nameRaw.trim();
  if (name === undefined) return undefined;

  const profile = PROFILES[name];
  if (profile === undefined) {
    throw new Error(
      `KEEPER_PROFILE="${name}" is not a known profile. Valid names: ${profileNames().join(", ")}`,
    );
  }

  const leaked = Object.keys(profile).filter((k) => SECRET_KEYS.includes(k));
  if (leaked.length > 0) {
    throw new Error(
      `profile "${name}" sets ${leaked.join(", ")}, which may never live in a committed file`,
    );
  }

  for (const [k, v] of Object.entries(profile)) {
    const current = process.env[k];
    if (current === undefined || current.trim() === "") process.env[k] = v;
  }
  return name;
}
