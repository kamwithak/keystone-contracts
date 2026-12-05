/**
 * Health gates. No transactions — this duty's only job is to stop the tick
 * before it does damage, or before it burns fees on cranks that will revert.
 *
 * Everything checked here was unchecked in the old keeper: it never read
 * `vault.paused` or `vault.authorized_keeper`, so a misconfigured wallet just
 * produced an endless stream of `Unauthorized` reverts.
 */

import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Action, Duty, TickCtx } from "../../lib/duty.js";
import { alert, resolveAlert } from "../../lib/alert.js";
import { gauge, log } from "../../lib/obs.js";

/** Thrown to abort the tick; `critical` makes the runner propagate it. */
export class PreflightFailure extends Error {}

export const preflightDuty: Duty = {
  name: "preflight",
  critical: true,
  writes: false,

  enabled: () => true,

  async plan(ctx: TickCtx): Promise<Action[]> {
    const v = ctx.vault;
    const me = ctx.keeper.publicKey;

    // 1. Keeper identity. Also catches the on-chain keeper freeze
    //    (authorized_keeper = Pubkey::default()).
    if (!v.authorizedKeeper.equals(me)) {
      await alert({
        key: "keeper-not-authorized",
        severity: "page",
        message: "keeper key is not vault.authorized_keeper — every keeper-gated ix will revert",
        fields: { keeper: me.toBase58(), onchain: v.authorizedKeeper.toBase58() },
      });
      throw new PreflightFailure("keeper is not the authorized keeper");
    }
    await resolveAlert("keeper-not-authorized");

    // 2. Hot/cold separation. This key signs every tick, so it lives in this
    //    process's environment; the admin key is meant to be cold. If they are
    //    the same key then reaching this container is the same as holding vault
    //    admin -- parameters, oracles, wind-down -- and the separation the whole
    //    deployment is built on is notional.
    //
    //    The program now refuses to create that state, so a fresh vault cannot
    //    reach here. This catches one initialized before that check existed, and
    //    it makes the runbook's claim true rather than aspirational: for a while
    //    the docs promised the keeper refused to start on this, and nothing did.
    if (v.admin.equals(me)) {
      await alert({
        key: "keeper-is-admin",
        severity: "page",
        message: "keeper key IS vault.admin — a hot key holds cold-key authority; refusing to start",
        fields: { key: me.toBase58() },
      });
      throw new PreflightFailure("keeper key is also the vault admin");
    }
    await resolveAlert("keeper-is-admin");

    // 3. Fee balance. A keeper that cannot pay is down.
    const lamports = await ctx.conn.getBalance(me, "confirmed");
    const sol = lamports / LAMPORTS_PER_SOL;
    gauge("ksusd_keeper_sol_balance", sol);
    if (sol < ctx.env.minSol) {
      await alert({
        key: "keeper-out-of-sol",
        severity: "page",
        message: `keeper SOL balance ${sol.toFixed(4)} is below the floor — cranking will stop`,
        fields: { balance_sol: sol, floor_sol: ctx.env.minSol, keeper: me.toBase58() },
      });
      throw new PreflightFailure("keeper below SOL floor");
    }
    if (sol < ctx.env.minSol * 2) {
      await alert({
        key: "keeper-low-sol",
        severity: "warn",
        message: `keeper SOL balance ${sol.toFixed(4)} is getting low`,
        fields: { balance_sol: sol, floor_sol: ctx.env.minSol },
      });
    } else {
      await resolveAlert("keeper-low-sol");
    }

    // 4. Wind-down is terminal. Only claim_wind_down should run; strategy and
    //    lending cranks here would fight the unwind.
    if (v.mode === "WindDown") {
      await alert({
        key: "vault-winddown",
        severity: "page",
        message: "vault is in WindDown — the keeper is stopping; process claims manually",
      });
      throw new PreflightFailure("vault is winding down");
    }

    if (v.mode === "Unknown") {
      throw new PreflightFailure("could not decode vault.position_mode — IDL/program mismatch?");
    }

    // 5. Lending must be wired before any Kamino duty can plan. Kamino does not
    // exist on devnet, so there it is the permanent state, not a warning — at
    // one line per tick it would bury every real warning in a soak.
    if (!v.kaminoLendingInitialized) {
      log[ctx.network === "mainnet" ? "warn" : "debug"]("kamino lending is not initialized — lend/unlend/harvest duties will no-op", {
        hint: "run enable_lending via scripts/mainnet/init-v1.ts",
      });
    }

    gauge("ksusd_nav_usdc", Number(v.cachedNavUsdc) / 1e6);
    gauge("ksusd_share_price_1e9", Number(v.sharePrice1e9));
    gauge("ksusd_nav_age_seconds", v.navAgeSeconds);
    gauge("ksusd_queue_pending_count", Number(v.pendingQueueCount));
    gauge("ksusd_lent_basis_usdc", Number(v.usdcLentKamino) / 1e6);
    gauge("ksusd_paused", v.paused ? 1 : 0);

    return [];
  },
};
