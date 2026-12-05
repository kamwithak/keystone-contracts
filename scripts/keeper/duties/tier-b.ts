/**
 * TIER B — the perp (Normal) leg: NAV attestation, regime transitions, and the
 * automated emergency unwind.
 *
 * All of it sits behind the single `KEEPER_PERP` interlock, because these are
 * the only duties that move capital between the vault and a trading venue. The
 * `mainnet` profile arms it; the bare code default is off so a keeper run
 * without a profile cannot trade by accident. `attest_nav` is the
 * deliberate exception — see below.
 *
 * WHY attest_nav IS NOT OPTIONAL. While Parked, `settle` recomputes NAV
 * on-chain and stamps `last_nav_attest_ts` itself. The moment a position opens
 * that stops: `settle.rs` takes the `position active; cached_nav unchanged`
 * branch and deliberately does NOT stamp the timestamp, because marking a NAV
 * fresh while the position-side value is unknown would let users transact at a
 * stale mark. So in Normal mode this duty is the ONLY writer of both, and the
 * whole 30-minute user-facing SLO transfers to it:
 *
 *   - at 30 min `deposit`, `request_withdrawal` AND `withdraw_instant` all
 *     revert `NavStale` — every user path, including the buffer exit the
 *     whitepaper promises always stays open;
 *   - `cached_nav_usdc` is frozen, so the share price stops moving, so
 *     `emergency_close`'s drawdown trigger can never arm. The automatic breaker
 *     is dead in exactly the mode that carries perp risk;
 *   - at 2h `settle` auto-pauses (`NavAttesterStalled`), which re-opens the
 *     permissionless close back to Idle. That is a backstop, not the plan.
 *
 * It therefore runs whenever the vault is in Normal, regardless of the
 * interlocks — if a position exists, somebody has to keep NAV alive.
 *
 * WHERE THE NUMBERS COME FROM. NAV is composed from chain state: token
 * balances, the Pyth jitoSOL mark, and the Phoenix trader account decoded
 * in-process (`lib/phoenix.ts`). Phoenix's REST view is a cross-check only, and
 * cannot be anything else — it can only see a trader that exists on MAINNET, so
 * a REST-primary design could never be exercised on a fork, and this path would
 * first run for real with live money in it.
 *
 * REMAINING ACCOUNTS ORDER DIFFERS BY INSTRUCTION, and getting it wrong reverts
 * opaquely inside the CPI:
 *   open_position                     [jupiter…, arenas…]
 *   close_position / emergency_close  [arenas…, jupiter…]
 */

import {
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  type AccountMeta,
  type Connection,
} from "@solana/web3.js";

/**
 * The chain's own `unix_timestamp`, from the Clock sysvar.
 *
 * `attest_nav` caps the NAV move by elapsed CHAIN time, and the keeper clamps
 * to exactly that cap. Measured on the fork on 2026-10-10: clamping by the
 * keeper's wall clock — a second or two ahead of the chain's — produced a value
 * the program rejected with NavChangeExceedsCap, because just after an open the
 * whole cap window is a few seconds long. The transaction lands at or after the
 * time read here, so the on-chain cap can only be wider than the one planned.
 */
async function chainUnixTime(conn: Connection): Promise<number> {
  const info = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
  if (!info) throw new Error("Clock sysvar unreadable");
  return Number(info.data.readBigInt64LE(32));
}
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import type { Action, Duty, TickCtx } from "../../lib/duty.js";
import {
  composeNormalNav,
  computeDynamicThresholdBps,
  desiredRegime,
  hedgeLotsForSpot,
  planDeploy,
  planNavAttest,
} from "../../lib/policy.js";
import { spendableIdleFor } from "../../lib/vault.js";
import {
  measureVenueCapacity,
  perpEquityUsdc,
  readTraderPosition,
  traderPda,
  type PhoenixConfig,
  type TraderPosition,
} from "../../lib/phoenix.js";
import { assembleVaultSwap, JITOSOL_MINT, USDC_MINT } from "../../lib/jupiter.js";
import { readFeed, JITOSOL_USD_FEED_ID, SOL_USD_FEED_ID } from "../../lib/pyth.js";
import { readMarginHealth } from "./margin-health.js";
import { alert, resolveAlert } from "../../lib/alert.js";
import { fmtUsdc, gauge, log } from "../../lib/obs.js";

/**
 * The perp interlock. Was two ANDed variables; setting only one armed nothing
 * and said nothing, which is a worse failure than a single switch being off.
 */
export function perpEnabled(ctx: TickCtx): boolean {
  return ctx.env.perp;
}

const usd = (n: bigint) => fmtUsdc(n);

/** Read a token account balance, treating "not there" as zero rather than throwing. */
async function balanceOf(ctx: TickCtx, ata: PublicKey): Promise<bigint> {
  const { getAccount } = await import("@solana/spl-token");
  try {
    return (await getAccount(ctx.conn, ata)).amount;
  } catch {
    return 0n;
  }
}

/** The shared account set for open / close / emergency. */
function perpAccounts(ctx: TickCtx, phoenix: PhoenixConfig) {
  const v = ctx.vault;
  const raw = v.raw;
  return {
    vault: v.address,
    vaultUsdcAccount: ctx.vaultUsdcAta,
    vaultJitosolAccount: ctx.vaultJitosolAta,
    vaultCanonicalAccount: raw.phoenixCanonicalAta as PublicKey,
    phoenixProgram: new PublicKey(phoenix.program),
    emberProgram: new PublicKey(phoenix.emberProgram),
    phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
    phoenixGlobalConfig: raw.phoenixGlobalConfig as PublicKey,
    phoenixTrader: raw.phoenixTrader as PublicKey,
    phoenixMarket: raw.phoenixMarket as PublicKey,
    perpAssetMap: new PublicKey(phoenix.perpAssetMap),
    globalVault: new PublicKey(phoenix.globalVault),
    splineCollection: new PublicKey(phoenix.splineCollection),
    emberState: new PublicKey(phoenix.emberState),
    emberVault: new PublicKey(phoenix.emberVault),
    canonicalMint: new PublicKey(phoenix.canonicalMint),
    usdcMint: v.usdcMint,
    jupiterProgram: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"),
    solOracle: v.solOracle,
    jitosolOracle: v.jitosolOracle,
    jitoStakePool: v.jitoStakePool,
    keeper: ctx.keeper.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

const arenaMetas = (phoenix: PhoenixConfig): AccountMeta[] =>
  phoenix.arenaAccounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));

// ─────────────────────────────────────────────────────────────────────────────
// attest_nav
// ─────────────────────────────────────────────────────────────────────────────

/** Everything the composition needs, or a reason we could not get it. */
type NavInputs =
  | { ok: true; navUsdc: bigint; jitosolUsdc: bigint; perpEquityUsdc: bigint; pos: TraderPosition;
      oracleCeilingUsdc: bigint; oracleFloorComponentsUsdc: bigint }
  | { ok: false; reason: string };

async function gatherNav(ctx: TickCtx, phoenix: PhoenixConfig): Promise<NavInputs> {
  const v = ctx.vault;

  // 1. The Pyth mark. Refuse on anything the program itself would reject —
  //    otherwise we spend a transaction to be told `StaleOracle`.
  const jito = await readFeed(ctx.conn, v.jitosolOracle, JITOSOL_USD_FEED_ID, ctx.nowSec);
  if (!jito.freshForValuation) {
    return { ok: false, reason: `jitoSOL oracle is ${jito.ageSeconds}s old — too stale to value` };
  }
  if (!jito.confidenceOk) {
    return { ok: false, reason: `jitoSOL oracle confidence ${jito.confBps}bps exceeds the 200bps bound` };
  }
  const sol = await readFeed(ctx.conn, v.solOracle, SOL_USD_FEED_ID, ctx.nowSec);
  if (!sol.freshForValuation) {
    return { ok: false, reason: `SOL oracle is ${sol.ageSeconds}s old — cannot mark the perp leg` };
  }

  // 2. The Phoenix leg, decoded from the account itself.
  const trader = (v.raw.phoenixTrader as PublicKey) ??
    traderPda(v.address, new PublicKey(phoenix.program));
  const pos = await readTraderPosition(ctx.conn, trader, phoenix.meta.assetId);
  if (!pos) return { ok: false, reason: `Phoenix trader ${trader.toBase58()} does not exist` };

  const equity = perpEquityUsdc(pos, sol.price1e8, phoenix.meta.baseLotsDecimals);

  // 3. Balances.
  const [idleUsdc, jitosolNative] = await Promise.all([
    balanceOf(ctx, ctx.vaultUsdcAta),
    balanceOf(ctx, ctx.vaultJitosolAta),
  ]);

  const composed = composeNormalNav(
    {
      idleUsdc,
      lentIdleUsdc: v.usdcLentKamino,
      jitosolNative,
      jitosolUsd1e8: jito.price1e8,
      perpEquityUsdc: equity,
    },
    v.usdcMarginPosted,
  );

  return {
    ok: true,
    navUsdc: composed.navUsdc,
    jitosolUsdc: composed.jitosolUsdc,
    perpEquityUsdc: equity,
    pos,
    oracleCeilingUsdc: composed.oracleCeilingUsdc,
    oracleFloorComponentsUsdc: composed.oracleFloorComponentsUsdc,
  };
}

/**
 * Cross-check the on-chain read against Phoenix's own view.
 *
 * Advisory by construction: REST cannot see a fork trader, so a null response
 * is normal off mainnet and must not block. What it CAN do is catch a decode
 * that has silently drifted — if Phoenix reorders the trader account, the
 * collateral we read stops matching the collateral they report, and that is
 * exactly the failure this is here to make loud.
 */
async function crossCheck(ctx: TickCtx, pos: TraderPosition): Promise<string | null> {
  const health = await readMarginHealth(ctx.vault.phoenixTraderAuthority ?? ctx.vault.address);
  if (!health) return null;

  const theirs = health.effectiveCollateralUsdc;
  const ours = pos.quoteCollateralUsdc;
  if (theirs <= 0n && ours <= 0n) return null;

  const scale = theirs > ours ? theirs : ours;
  const drift = theirs > ours ? theirs - ours : ours - theirs;
  const driftBps = scale === 0n ? 0n : (drift * 10_000n) / scale;
  gauge("ksusd_nav_crosscheck_drift_bps", Number(driftBps));

  if (driftBps > BigInt(ctx.env.navCrossCheckToleranceBps)) {
    return (
      `on-chain collateral ${usd(ours)} disagrees with Phoenix's ${usd(theirs)} ` +
      `by ${driftBps}bps — the trader-account decode may have drifted`
    );
  }
  return null;
}

export const attestNavDuty: Duty = {
  name: "attest-nav",
  writes: true,

  // Deliberately NOT gated on `perpEnabled`: if a position exists, NAV liveness
  // is mandatory however it got there.
  enabled: (ctx) => ctx.vault.mode === "Normal",

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: "vault is in Normal mode but Phoenix config is unavailable — cannot compose NAV",
        fields: { nav_age_sec: v.navAgeSeconds },
      });
      return [];
    }

    // Cadence floor. Cheap insurance against burning fees every tick, but it
    // must never approach the 30-minute staleness bound.
    const age = v.navAgeSeconds;
    const sinceLast = ctx.nowSec - (ctx.state.lastRun("attest-nav") ?? 0);
    if (sinceLast < ctx.env.navAttestMinIntervalSec && age < 15 * 60) return [];

    const inputs = await gatherNav(ctx, phoenix);
    if (!inputs.ok) {
      // Refuse and page. Attesting a number we do not believe is worse than
      // going stale: the 2h auto-pause re-opens the permissionless unwind,
      // whereas a wrong NAV silently mis-prices every deposit and redemption.
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: `cannot attest NAV: ${inputs.reason}`,
        fields: {
          nav_age_sec: age,
          user_paths_frozen: age > 30 * 60,
          auto_pause_in_sec: Math.max(0, 7_200 - age),
        },
      });
      return [];
    }

    const drift = await crossCheck(ctx, inputs.pos);
    if (drift) {
      await alert({ key: "attest-nav-crosscheck", severity: "page", message: drift });
      return [];
    }
    await resolveAlert("attest-nav-crosscheck");

    const verdict = planNavAttest({
      proposedNavUsdc: inputs.navUsdc,
      prevNavUsdc: v.cachedNavUsdc,
      elapsedSec: (await chainUnixTime(ctx.conn)) - v.lastNavAttestTs,
      maxNavChangeBpsPerHour: v.maxNavChangeBpsPerHour,
      oracleCeilingUsdc: inputs.oracleCeilingUsdc,
      oracleFloorComponentsUsdc: inputs.oracleFloorComponentsUsdc,
    });

    gauge("ksusd_nav_composed_usdc", Number(inputs.navUsdc) / 1e6);
    gauge("ksusd_perp_equity_usdc", Number(inputs.perpEquityUsdc) / 1e6);
    gauge("ksusd_spot_leg_usdc", Number(inputs.jitosolUsdc) / 1e6);

    log.info("nav composed", {
      nav_usdc: usd(inputs.navUsdc),
      spot_leg_usdc: usd(inputs.jitosolUsdc),
      perp_equity_usdc: usd(inputs.perpEquityUsdc),
      base_lots: inputs.pos.baseLots.toString(),
      verdict: verdict.kind,
      nav_age_sec: age,
    });

    if (verdict.kind === "skip") return [];

    if (verdict.kind === "refuse") {
      await alert({
        key: "attest-nav-blocked",
        severity: "page",
        message: `composed NAV is outside the oracle band — refusing to attest: ${verdict.reason}`,
        fields: { nav_usdc: usd(verdict.navUsdc), nav_age_sec: age },
      });
      return [];
    }
    await resolveAlert("attest-nav-blocked");

    if (verdict.clamped) {
      // Not fatal — the program's per-hour cap did its job — but a persistent
      // clamp means NAV is chasing reality and never catching it.
      await alert({
        key: "attest-nav-clamped",
        severity: "warn",
        message:
          `NAV moved further than the ${v.maxNavChangeBpsPerHour}bps/h cap allows: wanted ` +
          `${usd(verdict.requestedUsdc)}, posting ${usd(verdict.navUsdc)}`,
      });
    } else {
      await resolveAlert("attest-nav-clamped");
    }

    const ix = await (ctx.program.methods as any)
      .attestNav(new BN(verdict.navUsdc.toString()))
      .accounts({
        vault: v.address,
        vaultUsdcAccount: ctx.vaultUsdcAta,
        vaultJitosolAccount: ctx.vaultJitosolAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        // The program now reads the perp leg itself rather than trusting the
        // number below — see `NAV_ATTEST_MEASURED_BAND_BPS`.
        phoenixTrader: v.raw.phoenixTrader as PublicKey,
        jitoStakePool: v.jitoStakePool,
        keeper: ctx.keeper.publicKey,
      })
      .instruction();

    return [
      {
        label: `attest_nav ${usd(verdict.navUsdc)}${verdict.clamped ? " (capped)" : ""}`,
        ixs: [ix],
        meta: { nav_usdc: usd(verdict.navUsdc), clamped: verdict.clamped },
      },
    ];
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// regime transitions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything `open_position.rs` checks before it will accept a transaction.
 *
 * Mirrored here so a revert is never how we discover a precondition. Returns a
 * reason string when the entry is not legal, or null when it is.
 */
function openBlockers(ctx: TickCtx, lots: bigint, amountUsdc: bigint, marginUsdc: bigint): string | null {
  const v = ctx.vault;
  if (v.paused) return "vault is paused";
  if (!v.oraclesInitialized) return "oracles are not initialized";
  if (!v.phoenixInitialized) return "Phoenix is not enabled on the vault";
  if (lots <= 0n) return "hedge sizes to zero lots";
  // Mirrors `Vault::short_within_size_cap`: when adding, the cap is on the total.
  const held = v.mode === "Normal" ? (v.positionBaseAmount < 0n ? -v.positionBaseAmount : v.positionBaseAmount) : 0n;
  if (v.maxPositionBaseLots > 0n && held + lots > v.maxPositionBaseLots) {
    return `hedge of ${held} + ${lots} lots exceeds max_position_base_lots ${v.maxPositionBaseLots}`;
  }
  if (marginUsdc > amountUsdc) return "margin exceeds the deployed amount";
  if (v.minMarginBps > 0) {
    const required = (amountUsdc * BigInt(v.minMarginBps) + 9_999n) / 10_000n;
    if (marginUsdc < required) return `margin ${marginUsdc} below the required ${required}`;
  }
  // An add changes no mode, so the program only applies dwell to an open from Idle.
  const dwell = ctx.nowSec - v.lastModeChangeTs;
  if (v.mode === "Idle" && dwell < v.minDwellSeconds) {
    return `min dwell not elapsed (${dwell}/${v.minDwellSeconds}s)`;
  }
  if (v.fundingSmoothLastTs === 0) return "funding EMA has never been seeded";
  const emaAge = ctx.nowSec - v.fundingSmoothLastTs;
  if (emaAge > v.fundingMaxStalenessSeconds) {
    return `funding EMA is ${emaAge}s stale (bound ${v.fundingMaxStalenessSeconds}s)`;
  }
  if (v.fundingAprSmoothedBps < v.fundingThresholdNormalBps) {
    return `funding EMA ${v.fundingAprSmoothedBps}bps is below the on-chain floor ${v.fundingThresholdNormalBps}bps`;
  }
  return null;
}

async function planOpen(ctx: TickCtx, phoenix: PhoenixConfig): Promise<Action[]> {
  const v = ctx.vault;

  const idleUsdc = await balanceOf(ctx, ctx.vaultUsdcAta);
  const spendable = spendableIdleFor(v, idleUsdc);

  // Venue capacity. Re-measured, never quoted: which limb binds has already
  // changed hands once, so `min(15% OI, 25% median daily volume)` is computed
  // fresh rather than read off a constant.
  let venueHedgeUsd: number | undefined;
  if (ctx.env.perpRespectVenueCap) {
    try {
      venueHedgeUsd = (await measureVenueCapacity()).hedgeUsd;
      // Capacity is a ceiling on the WHOLE short. When adding, what is already
      // on the venue has used part of it.
      if (v.mode === "Normal") {
        const held = v.positionBaseAmount < 0n ? -v.positionBaseAmount : v.positionBaseAmount;
        const heldUsd = (Number(held) * Number(v.perpBaseLotLamports)) / 1e9 * phoenix.meta.markPrice;
        venueHedgeUsd = Math.max(0, venueHedgeUsd - heldUsd);
      }
    } catch (e: any) {
      log.warn("venue capacity unreadable — not opening blind", { error: e?.message });
      return [];
    }
  }

  const plan = planDeploy({
    spendableIdleUsdc: spendable,
    marginFraction: ctx.env.marginFraction,
    minMarginBps: v.minMarginBps,
    minDeployUsdc: ctx.env.perpMinDeployUsdc,
    headroomBps: ctx.env.perpHeadroomBps,
    venueHedgeUsd,
  });
  if (plan.kind === "none") {
    log.info("open_position declined", { reason: plan.reason, spendable_usdc: usd(spendable) });
    return [];
  }

  // The spot leg first: the hedge is sized against what we ACTUALLY expect to
  // receive, not against the USDC spent, because jitoSOL is not 1:1 with SOL.
  const route = await assembleVaultSwap({
    conn: ctx.conn,
    vault: v.address,
    inputMint: USDC_MINT,
    outputMint: JITOSOL_MINT,
    amount: plan.swapUsdc,
    slippageBps: ctx.env.perpSlippageBps,
  });

  const { getJitosolSolRatio } = await import("../../oracle.js");
  const ratio = await getJitosolSolRatio(ctx.conn);
  if (!Number.isFinite(ratio) || ratio <= 1) {
    log.warn("jitoSOL/SOL redemption rate unreadable — cannot size the hedge", { ratio });
    return [];
  }
  // The program sizes the short itself, from the jitoSOL the swap actually
  // delivers. This is the EXPECTED order — the quote's total target less what
  // is already short — and it sets the ceiling the program may not exceed.
  const heldJitosol = await balanceOf(ctx, ctx.vaultJitosolAta);
  const heldShort = v.mode === "Normal" && v.positionBaseAmount < 0n ? -v.positionBaseAmount : 0n;
  const targetTotal = hedgeLotsForSpot({
    jitosolNative: heldJitosol + route.quotedOut,
    jitosolPerSol1e9: BigInt(Math.round(ratio * 1e9)),
    baseLotsDecimals: phoenix.meta.baseLotsDecimals,
  });
  const lots = targetTotal > heldShort ? targetTotal - heldShort : 0n;
  // Headroom for a fill that beats the quote by up to the vault's slippage
  // band, so a better fill is hedged exactly rather than clipped. The program's
  // own post-fill check holds the total to the same band either way.
  const ceilingLots =
    lots === 0n ? 0n : lots + (targetTotal * BigInt(v.maxSwapSlippageBps) + 9_999n) / 10_000n + 1n;

  // The program checks the size cap against the ceiling, so the blockers do too.
  const blocker = openBlockers(ctx, ceilingLots, plan.amountUsdc, plan.marginUsdc);
  if (blocker) {
    log.info("open_position blocked by a precondition", { reason: blocker });
    return [];
  }

  const jup = route.metas;
  const arenas = arenaMetas(phoenix);
  const ix = await (ctx.program.methods as any)
    .openPosition(
      new BN(plan.amountUsdc.toString()),
      new BN(plan.marginUsdc.toString()),
      new BN(ceilingLots.toString()), // max_short_base_lots — the program sizes the order
      new BN(0), // min_base_lots_to_fill — the on-chain oracle floor is the real guard
      new BN(0), // min_quote_lots_to_fill
      new BN(route.minOut.toString()),
      route.data,
      jup.length,
      arenas.length,
    )
    .accounts(perpAccounts(ctx, phoenix))
    // open_position: [jupiter…, arenas…]
    .remainingAccounts([...jup, ...arenas])
    .instruction();

  return [
    {
      label:
        `${v.mode === "Normal" ? "add_to_position" : "open_position"} ${usd(plan.amountUsdc)} (margin ${usd(plan.marginUsdc)}, ` +
        `spot ${usd(plan.swapUsdc)} via ${route.labels.join("+")}, short ~${lots} lots, ≤ ${ceilingLots})`,
      ixs: [ix],
      lookupTables: route.lookupTables,
      meta: {
        amount_usdc: usd(plan.amountUsdc),
        margin_usdc: usd(plan.marginUsdc),
        short_lots: lots.toString(),
        quoted_jitosol: route.quotedOut.toString(),
      },
    },
  ];
}

/** Exported for `scripts/fork/keeper-e2e.ts`, which drives the unwind directly. */
export async function planClose(ctx: TickCtx, phoenix: PhoenixConfig): Promise<Action[]> {
  const v = ctx.vault;
  const jitosol = await balanceOf(ctx, ctx.vaultJitosolAta);

  // Sell the whole spot leg back. A zero balance is legitimate on the
  // margin-only path, and `close_position` skips the swap when the data is empty.
  let route: Awaited<ReturnType<typeof assembleVaultSwap>> | null = null;
  if (jitosol > 0n) {
    route = await assembleVaultSwap({
      conn: ctx.conn,
      vault: v.address,
      inputMint: JITOSOL_MINT,
      outputMint: USDC_MINT,
      amount: jitosol,
      slippageBps: ctx.env.perpSlippageBps,
    });
  }

  const arenas = arenaMetas(phoenix);
  const jup = route?.metas ?? [];
  const ix = await (ctx.program.methods as any)
    .closePosition(
      arenas.length,
      new BN(0),
      new BN(0),
      new BN((route?.minOut ?? 0n).toString()),
      route?.data ?? Buffer.alloc(0),
    )
    .accounts({ ...perpAccounts(ctx, phoenix), withdrawQueue: new PublicKey(phoenix.withdrawQueue) })
    // close_position: [arenas…, jupiter…] — reversed relative to open.
    .remainingAccounts([...arenas, ...jup])
    .instruction();

  return [
    {
      label: `close_position (unwind ${jitosol} jitoSOL)`,
      ixs: [ix],
      lookupTables: route?.lookupTables,
      meta: { jitosol_native: jitosol.toString(), min_usdc_out: (route?.minOut ?? 0n).toString() },
    },
  ];
}

/**
 * The regime decision, without acting on it.
 *
 * Extracted so `kamino-idle` can see a pending deploy. It plans BEFORE regime in
 * the tick order and lends idle down to the instant-buffer target — which is
 * exactly the limb `spendable_idle_usdc` binds on, so once it has run spendable
 * is zero and `open_position` can never be funded. That is true at every deposit
 * size, so no `PERP_MIN_DEPLOY_USDC` could have made Normal mode reachable.
 */
export function regimeSignal(ctx: TickCtx): {
  want: ReturnType<typeof desiredRegime>;
  thresholdBps: number;
  dwellOk: boolean;
  transitionDue: boolean;
  /** Hedged and the signal still says stay hedged: new idle may be added. */
  addDue: boolean;
} {
  const v = ctx.vault;
  const yields = ctx.yields;
  const thresholdBps = computeDynamicThresholdBps({
    lendApy: yields?.lendApy ?? ctx.state.data.realizedLendApy ?? ctx.env.lendApyOverride ?? 0.04,
    stakeApy: yields?.stakeApy ?? ctx.env.stakeApyOverride ?? 0.07,
    marginFraction: ctx.env.marginFraction,
    perpFees: ctx.env.perpFees,
    riskBuffer: ctx.env.riskBuffer,
    onchainFloorBps: v.fundingThresholdNormalBps,
  });
  const want = desiredRegime({
    emaBps: v.fundingAprSmoothedBps,
    thresholdBps,
    hysteresisBps: ctx.env.hysteresisBps,
    currentMode: v.mode,
  });
  return {
    want,
    thresholdBps,
    dwellOk: ctx.nowSec - v.lastModeChangeTs >= v.minDwellSeconds,
    transitionDue:
      (v.mode === "Idle" && want === "STANDARD") || (v.mode === "Normal" && want === "PARKED"),
    addDue: v.mode === "Normal" && want === "STANDARD",
  };
}

/**
 * True when a deploy is imminent, so the lend crank must leave idle alone:
 * an open from Idle, or — when hedged — an add of new deposits large enough
 * to clear the deploy floor. Lending them first would leave nothing to add.
 */
export function deployPending(ctx: TickCtx, idleUsdc: bigint): boolean {
  if (!perpEnabled(ctx)) return false;
  const s = regimeSignal(ctx);
  if (ctx.vault.mode === "Idle") return s.want === "STANDARD" && s.dwellOk;
  return (
    s.addDue &&
    !ctx.state.addDeclinedRecently(ctx.nowSec) &&
    spendableIdleFor(ctx.vault, idleUsdc) >= ctx.env.perpMinDeployUsdc
  );
}

export const regimeDuty: Duty = {
  name: "regime",
  writes: true,

  enabled: (ctx) => ctx.fundingAprBps !== undefined,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    // Both rates come from the per-tick reading, which applies its own
    // preference ladder (env override -> measured -> published -> constant).
    // Reading `realizedLendApy` straight off state here used to skip that
    // ladder for lending and hardcode staking outright, so the rule only ever
    // reacted to one side of the spread it exists to compare.
    const yields = ctx.yields;

    const { want, thresholdBps, dwellOk, transitionDue } = regimeSignal(ctx);

    log.info("regime signal", {
      funding_now_bps: ctx.fundingAprBps,
      ema_bps: v.fundingAprSmoothedBps,
      threshold_bps: thresholdBps,
      band: [thresholdBps - ctx.env.hysteresisBps, thresholdBps + ctx.env.hysteresisBps],
      mode: v.mode,
      want,
      transition_due: transitionDue,
      dwell_ok: dwellOk,
    });

    if (!transitionDue) {
      // Hedged and staying hedged: deploy whatever has been deposited since.
      // Silent below the floor — that is the steady state, every tick.
      const { addDue } = regimeSignal(ctx);
      if (!addDue || !perpEnabled(ctx) || !ctx.phoenix) return [];
      const idle = await balanceOf(ctx, ctx.vaultUsdcAta);
      if (spendableIdleFor(v, idle) < ctx.env.perpMinDeployUsdc) return [];
      const actions = await planOpen(ctx, ctx.phoenix);
      // Declined for a reason that will hold next tick too — capacity, the size
      // cap. Release the lending hold so the deposit earns while it waits.
      if (actions.length === 0) ctx.state.noteAddDeclined(ctx.nowSec);
      return actions;
    }

    const action = v.mode === "Idle" ? "open_position" : "close_position";
    if (!perpEnabled(ctx)) {
      // Observe-only remains the default posture, and it is genuinely useful:
      // it validates the threshold model against live funding while parked.
      log.info(`signal: ${action} would fire — perp leg is disabled`, {
        hint: "set KEEPER_PERP=1 to act on it",
      });
      return [];
    }
    if (!dwellOk) return [];

    const phoenix = ctx.phoenix;
    if (!phoenix) {
      log.warn(`${action} is due but Phoenix config is unavailable this tick`);
      return [];
    }

    return v.mode === "Idle" ? planOpen(ctx, phoenix) : planClose(ctx, phoenix);
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// emergency_close
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Automated unwind once the on-chain drawdown breaker has armed.
 *
 * Permissionless on-chain, so this needs no keeper authority — anyone can fire
 * it. The keeper does so promptly because it is the difference between a
 * bounded loss and an unbounded one, and `watchdog` already pages in parallel.
 */
export const emergencyDuty: Duty = {
  name: "emergency",
  writes: true,

  enabled: (ctx) =>
    perpEnabled(ctx) &&
    ctx.vault.mode === "Normal" &&
    ctx.vault.consecutiveDdSettlesRequired > 0 &&
    ctx.vault.consecutiveDdSettlesObserved >= ctx.vault.consecutiveDdSettlesRequired,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const phoenix = ctx.phoenix;
    if (!phoenix) {
      await alert({
        key: "emergency-blocked",
        severity: "page",
        message: "drawdown breaker has armed but Phoenix config is unavailable — unwind by hand",
      });
      return [];
    }

    const v = ctx.vault;
    const jitosol = await balanceOf(ctx, ctx.vaultJitosolAta);
    const route =
      jitosol > 0n
        ? await assembleVaultSwap({
            conn: ctx.conn,
            vault: v.address,
            inputMint: JITOSOL_MINT,
            outputMint: USDC_MINT,
            amount: jitosol,
            slippageBps: ctx.env.perpSlippageBps,
          })
        : null;

    await alert({
      key: "emergency-firing",
      severity: "page",
      message:
        `drawdown breaker armed (${v.consecutiveDdSettlesObserved}/${v.consecutiveDdSettlesRequired} ` +
        `settles) — firing emergency_close`,
    });

    const arenas = arenaMetas(phoenix);
    const jup = route?.metas ?? [];
    const ix = await (ctx.program.methods as any)
      .emergencyClose(arenas.length, new BN(0), new BN(0), route?.data ?? Buffer.alloc(0))
      .accounts({ ...perpAccounts(ctx, phoenix), withdrawQueue: new PublicKey(phoenix.withdrawQueue) })
      // emergency_close: [arenas…, jupiter…], same as close_position.
      .remainingAccounts([...arenas, ...jup])
      .instruction();

    return [
      {
        label: "emergency_close (drawdown breaker)",
        ixs: [ix],
        lookupTables: route?.lookupTables,
        meta: { jitosol_native: jitosol.toString() },
      },
    ];
  },
};
