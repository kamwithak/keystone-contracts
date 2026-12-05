/**
 * Fund a withdrawal queue that the buffer and Kamino together cannot cover.
 *
 * WHY THIS IS A SEPARATE DUTY AND NOT A BRANCH IN `kamino-idle`. That planner
 * deliberately owns every Kamino movement so lending and queue-funding can never
 * fight, and folding a Phoenix + Jupiter unwind into it would put two venues
 * behind one planner. Instead this duty runs AFTER it and acts only on the
 * residual: `planIdle` reports `shortfallUsdc`, meaning "still short after
 * redeeming the entire Kamino position", and that number is this duty's whole
 * trigger. `planIdle` is pure, so recomputing it here cannot disagree.
 *
 * WHY IT WAITS. Tearing down part of the hedge is expensive and irreversible in
 * a way an unlend is not: it realises slippage on both legs and permanently
 * shrinks the position. A queue that one deposit would satisfy must not trigger
 * it, so the shortfall has to persist across ticks before anything trades.
 *
 * WHY IT DE-LEVERS BOTH LEGS. `reduce_position` closes part of the short and
 * sells the matching fraction of jitoSOL in one transaction. Selling spot alone
 * to raise cash would leave the vault net short — the same trap the margin
 * waterfall avoids, for the same reason.
 */

import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import type { Action, Duty, TickCtx } from "../../lib/duty.js";
import { planIdle, queueNeedUsdc } from "../../lib/policy.js";
import { fetchPendingRequests, spendableIdleFor } from "../../lib/vault.js";
import { readTraderPosition, type PhoenixConfig } from "../../lib/phoenix.js";
import { assembleVaultSwap, JITOSOL_MINT, USDC_MINT } from "../../lib/jupiter.js";
import { alert, resolveAlert } from "../../lib/alert.js";
import { fmtUsdc, gauge, log } from "../../lib/obs.js";
import { perpEnabled } from "./tier-b.js";
import { readIdleUsdc } from "./kamino-idle.js";
import { collateralBalance, valueLent } from "../../lib/kamino.js";
import { kaminoCtx } from "./harvest.js";

/** How long a shortfall must persist before the position is touched. */
const PERSIST_SECONDS = 15 * 60;
/** Marker key for the persistence check; not a real duty. */
const SEEN = "queue-shortfall-seen";

export const queueUnwindDuty: Duty = {
  name: "queue-unwind",
  writes: true,

  enabled: (ctx) =>
    perpEnabled(ctx) && ctx.vault.mode === "Normal" && ctx.vault.pendingQueueCount > 0n,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const phoenix = ctx.phoenix;
    if (!phoenix) return [];

    // Recompute exactly what `kamino-idle` saw. Same pure planner, same inputs.
    const kctx = kaminoCtx(ctx);
    const [idle, requests] = await Promise.all([
      readIdleUsdc(ctx),
      fetchPendingRequests(ctx.program, ctx.programId, v, ctx.env.queueMaxPerTick),
    ]);
    const queueNeed = queueNeedUsdc(requests, v.sharePrice1e9);
    const lentCollateral = await collateralBalance(ctx.conn, kctx);
    const lent =
      lentCollateral > 0n
        ? await valueLent(ctx.conn, kctx, ctx.keeper)
        : { collateral: 0n, valueUsdc: 0n, basisUsdc: 0n, unrecognizedUsdc: 0n };

    // Identical inputs to `kamino-idle`'s call. `planIdle` is pure, so the two
    // cannot disagree about whether a shortfall exists.
    const plan = planIdle({
      idleUsdc: idle,
      bufferTargetUsdc: v.instantBufferTarget,
      queueNeedUsdc: queueNeed,
      marginNeedUsdc: ctx.marginNeedUsdc ?? 0n,
      opsFloatUsdc: v.pendingPerfFeesUsdc,
      lentValueUsdc: lent.valueUsdc,
      lentCollateral: lent.collateral,
      minLendUsdc: ctx.env.lendMinUsdc,
      deadbandUsdc: ctx.env.idleDeadbandUsdc,
    });

    const shortfall = plan.kind === "unlend" ? plan.shortfallUsdc : 0n;
    gauge("ksusd_queue_shortfall_usdc", Number(shortfall) / 1e6);

    if (shortfall <= ctx.env.idleDeadbandUsdc) {
      ctx.state.clearInflight(SEEN);
      await resolveAlert("queue-unwind-pending");
      return [];
    }

    // Persistence gate. First sighting only records; acting waits for the next.
    const firstSeen = ctx.state.lastRun(SEEN);
    if (firstSeen === undefined) {
      ctx.state.noteRun(SEEN, ctx.nowSec);
      log.info("queue shortfall observed — waiting to confirm before unwinding", {
        shortfall_usdc: fmtUsdc(shortfall),
        confirm_in_sec: PERSIST_SECONDS,
      });
      return [];
    }
    if (ctx.nowSec - firstSeen < PERSIST_SECONDS) {
      log.info("queue shortfall still within the confirmation window", {
        shortfall_usdc: fmtUsdc(shortfall),
        elapsed_sec: ctx.nowSec - firstSeen,
      });
      return [];
    }

    // Size the de-lever by the share of the position the shortfall represents.
    const trader = v.raw.phoenixTrader as PublicKey;
    const pos = await readTraderPosition(ctx.conn, trader, phoenix.meta.assetId);
    if (!pos || pos.baseLots >= 0n) return [];
    const currentLots = -pos.baseLots;

    // Deployed capital is what the position is worth to the buffer, so the
    // fraction to close is the shortfall over it — capped at the whole position.
    const deployed = v.effectiveNavUsdc > idle ? v.effectiveNavUsdc - idle : 1n;
    let lots = (currentLots * shortfall + deployed - 1n) / deployed; // round up
    if (lots > currentLots) lots = currentLots;
    if (lots === 0n) return [];

    const jitosolNative = await (async () => {
      const { getAccount } = await import("@solana/spl-token");
      return getAccount(ctx.conn, ctx.vaultJitosolAta).then((a) => a.amount).catch(() => 0n);
    })();
    const toSell = (jitosolNative * lots) / currentLots;
    if (toSell === 0n) return [];

    const route = await assembleVaultSwap({
      conn: ctx.conn,
      vault: v.address,
      inputMint: JITOSOL_MINT,
      outputMint: USDC_MINT,
      amount: toSell,
      slippageBps: ctx.env.perpSlippageBps,
    });

    await alert({
      key: "queue-unwind-pending",
      severity: "warn",
      message:
        `withdrawal queue is short ${fmtUsdc(shortfall)} after draining Kamino — de-levering ` +
        `${lots} of ${currentLots} lots to fund it`,
      fields: { shortfall_usdc: fmtUsdc(shortfall), lots: lots.toString() },
    });

    const arenas = phoenix.arenaAccounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));
    const ix = await (ctx.program.methods as any)
      .reducePosition(
        new BN(lots.toString()),
        arenas.length,
        new BN(0),
        new BN(0),
        new BN(route.minOut.toString()),
        route.data,
        { buffer: {} }, // proceeds to the vault ATA, where the queue is paid from
      )
      .accounts(reduceAccounts(ctx, phoenix))
      // reduce_position: [arenas…, jupiter…]
      .remainingAccounts([...arenas, ...route.metas])
      .instruction();

    return [
      {
        label: `reduce_position ${lots} lots -> buffer (queue short ${fmtUsdc(shortfall)})`,
        ixs: [ix],
        lookupTables: route.lookupTables,
        meta: { lots: lots.toString(), shortfall_usdc: fmtUsdc(shortfall) },
        onConfirmed: () => ctx.state.clearInflight(SEEN),
      },
    ];
  },
};

function reduceAccounts(ctx: TickCtx, phoenix: PhoenixConfig) {
  const v = ctx.vault;
  return {
    vault: v.address,
    vaultUsdcAccount: ctx.vaultUsdcAta,
    vaultJitosolAccount: ctx.vaultJitosolAta,
    vaultCanonicalAccount: v.raw.phoenixCanonicalAta as PublicKey,
    phoenixProgram: new PublicKey(phoenix.program),
    emberProgram: new PublicKey(phoenix.emberProgram),
    phoenixLogAuthority: new PublicKey(phoenix.logAuthority),
    phoenixGlobalConfig: v.raw.phoenixGlobalConfig as PublicKey,
    phoenixTrader: v.raw.phoenixTrader as PublicKey,
    phoenixMarket: v.raw.phoenixMarket as PublicKey,
    perpAssetMap: new PublicKey(phoenix.perpAssetMap),
    globalVault: new PublicKey(phoenix.globalVault),
    splineCollection: new PublicKey(phoenix.splineCollection),
    withdrawQueue: new PublicKey(phoenix.withdrawQueue),
    emberState: new PublicKey(phoenix.emberState),
    emberVault: new PublicKey(phoenix.emberVault),
    canonicalMint: new PublicKey(phoenix.canonicalMint),
    usdcMint: v.usdcMint,
    solOracle: v.solOracle,
    jitosolOracle: v.jitosolOracle,
    jupiterProgram: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"),
    caller: ctx.keeper.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}
