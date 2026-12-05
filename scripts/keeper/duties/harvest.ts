/**
 * Harvest — crystallize Kamino interest into NAV.
 *
 * WHY THIS EXISTS
 * `settle` values the lent position at COST BASIS (`usdc_lent_kamino`), not at
 * market. And a partial unlend is provably NAV-neutral: `unlend_usdc.rs` does
 * `basis_burn = min(usdc_received, basis)`, so redeeming fraction f of value V
 * gives `idle += f·V` and `basis -= f·V` — NAV unchanged. Interest therefore
 * only reaches the share price on a FULL unlend. Without this duty, the share
 * price is flat for the entire time the vault is parked, which is all of v1.
 *
 * THE CYCLE
 *   tx1  [refresh_reserve, unlend_usdc(ALL cTokens)]   basis -> 0, idle += V
 *   tx2  settle(...)                                    NAV picks up the interest
 *   (relend is left to the kamino-idle duty later in the same tick)
 *
 * Three separate transactions, deliberately. After a full unlend basis is 0, so
 * a later relend of L just moves L from idle back into basis with NAV
 * unchanged — no partial failure can corrupt NAV. If the relend fails the funds
 * sit idle (yield loss only) and the next tick parks them. An atomic version
 * would have to size the relend before knowing `usdc_received`, forcing a
 * conservative under-lend for no safety gain.
 *
 * COST: a share-price step. Bounded by HARVEST_MIN_BPS (default 1bp), so the
 * discontinuity is <= ~1bp; at 5% APY a daily harvest is ~1.4bp. Documented in
 * the operator notes as a known, bounded artifact of cost-basis NAV.
 */

import type { Action, Duty, TickCtx } from "../../lib/duty.js";
import { collateralBalance, unlendIxs, valueLent, type KaminoCtx } from "../../lib/kamino.js";
import { harvestDue } from "../../lib/policy.js";
import { fmtUsdc, gauge, log } from "../../lib/obs.js";

export function kaminoCtx(ctx: TickCtx): KaminoCtx {
  return {
    program: ctx.program,
    vault: ctx.vault,
    vaultUsdcAta: ctx.vaultUsdcAta,
    keeper: ctx.keeper.publicKey,
    kamino: ctx.kamino,
  };
}

export const harvestDuty: Duty = {
  name: "harvest",
  writes: true,
  // Valuation costs a simulation; no need to re-price every tick.
  minIntervalSec: 300,

  enabled: (ctx) => ctx.vault.kaminoLendingInitialized && ctx.vault.usdcLentKamino > 0n,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const kctx = kaminoCtx(ctx);

    const value = await valueLent(ctx.conn, kctx, ctx.keeper);
    gauge("ksusd_lent_value_usdc", Number(value.valueUsdc) / 1e6);
    gauge("ksusd_unrecognized_interest_usdc", Number(value.unrecognizedUsdc) / 1e6);

    const due = harvestDue({
      unrecognizedUsdc: value.unrecognizedUsdc,
      effectiveNavUsdc: ctx.vault.effectiveNavUsdc,
      minUsdc: ctx.env.harvestMinUsdc,
      minBps: ctx.env.harvestMinBps,
      maxIntervalSec: ctx.env.harvestMaxIntervalSec,
      lastHarvestAt: ctx.state.lastHarvestAt(),
      nowSec: ctx.nowSec,
    });

    log.info("lent position", {
      basis_usdc: fmtUsdc(value.basisUsdc),
      value_usdc: fmtUsdc(value.valueUsdc),
      unrecognized_usdc: fmtUsdc(value.unrecognizedUsdc),
      harvest_due: due,
    });

    if (!due) return [];

    // Re-read the balance: `valueLent` may have raced a concurrent change, and
    // redeeming a stale amount would leave dust behind and miss the full-unlend
    // condition that actually recognizes the interest.
    const collateral = await collateralBalance(ctx.conn, kctx);
    if (collateral === 0n) return [];

    const principal = value.basisUsdc;
    const interest = value.unrecognizedUsdc;
    const lastAt = ctx.state.lastHarvestAt();
    const heldSec = lastAt === undefined ? ctx.env.harvestMaxIntervalSec : ctx.nowSec - lastAt;

    const ixs = await unlendIxs(kctx, collateral);

    return [
      {
        label: `harvest: unlend ALL ${collateral} cTokens (~${fmtUsdc(value.valueUsdc)} USDC, ${fmtUsdc(interest)} interest)`,
        ixs,
        meta: {
          collateral: collateral.toString(),
          value_usdc: fmtUsdc(value.valueUsdc),
          interest_usdc: fmtUsdc(interest),
        },
        onConfirmed: () => {
          // Feeds the realized-APY estimate that drives the threshold rule —
          // what the vault actually earned, not a published headline rate.
          ctx.state.noteHarvest(principal, interest, heldSec);
          log.info("harvest complete — NAV will pick up the interest on the next settle", {
            interest_usdc: fmtUsdc(interest),
            realized_lend_apy: ctx.state.data.realizedLendApy,
          });
        },
      },
    ];
  },
};

/**
 * Post-harvest `settle` so NAV reflects the redeemed interest immediately
 * rather than waiting for the next tick. Registered right after `harvest` in
 * the tick order; a no-op unless a harvest actually landed this tick.
 */
export const postHarvestSettleDuty: Duty = {
  name: "post-harvest-settle",
  writes: true,

  enabled: (ctx) => ctx.state.lastRun("harvest") === ctx.nowSec,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const aprBps = ctx.fundingAprBps ?? v.fundingAprSmoothedBps;
    const ix = await (ctx.program.methods as any)
      .settle(aprBps)
      .accounts({
        vault: v.address,
        vaultUsdcAccount: ctx.vaultUsdcAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        cranker: ctx.keeper.publicKey,
      })
      .instruction();

    return [{ label: "settle (post-harvest NAV recognition)", ixs: [ix] }];
  },
};
