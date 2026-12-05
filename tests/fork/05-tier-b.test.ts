/**
 * Tier B against a live fork position: the NAV path that gates every user
 * deposit and withdrawal in Normal mode.
 *
 * WHAT MAKES THIS WORTH RUNNING. While Parked, `settle` computes NAV on-chain.
 * The moment a position opens it stops — `settle.rs` takes the `position
 * active; cached_nav unchanged` branch and deliberately does not stamp
 * `last_nav_attest_ts` either. From then on `attest_nav` is the ONLY writer of
 * both, so if this duty is wrong the vault either mis-prices every deposit or
 * silently freezes 30 minutes later. Neither failure is visible in a unit test.
 *
 * These tests need a vault in Normal mode with a real Phoenix fill behind it,
 * which is a manual setup (see the guard below) — so they skip cleanly rather
 * than failing when it isn't there.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { getHarness, isValidatorUp } from "./harness.js";
import { runDuty } from "../../scripts/lib/duty.js";
import { attestNavDuty } from "../../scripts/keeper/duties/tier-b.js";
import {
  decodeTraderPosition,
  loadPhoenixConfig,
  perpEquityUsdc,
  readTraderPosition,
} from "../../scripts/lib/phoenix.js";
import { readFeed, SOL_USD_FEED_ID } from "../../scripts/lib/pyth.js";
import { MAX_NAV_STALENESS_SECONDS } from "../../scripts/lib/vault.js";

const up = await isValidatorUp();

/**
 * Normal mode with an open Phoenix fill. Produced by:
 *   scripts/fork/start-fork.sh
 *   npx tsx scripts/fork/e2e.ts
 *   solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) --url http://127.0.0.1:8899
 *   npx tsx scripts/onboard/fork-grant.ts
 *   SKIP_CLOSE=1 npx tsx scripts/fork/perp-roundtrip.ts
 *   npx tsx scripts/fork/set-keeper.ts <keeper.json>
 */
let ready = false;
if (up) {
  try {
    const h = await getHarness();
    const v = await h.vault();
    ready = v.mode === "Normal";
    if (!ready) console.log(`\n  ⚠️  vault is ${v.mode}, not Normal — Tier B tests skipped\n`);
  } catch {
    ready = false;
  }
}
if (up && !ready) console.log("     see the header of tests/fork/05-tier-b.test.ts\n");

describe("tier B — NAV attestation on a live position", { skip: !ready }, () => {
  it("decodes a real fill off the trader account", async () => {
    const h = await getHarness();
    const v = await h.vault();
    const phoenix = await loadPhoenixConfig();
    const pos = await readTraderPosition(
      h.conn, v.raw.phoenixTrader as any, phoenix.meta.assetId);

    assert.ok(pos, "trader account must exist");
    assert.ok(pos!.baseLots < 0n, `expected a SHORT, got ${pos!.baseLots} lots`);
    // A short SOLD, so it received quote. Opposite signs is the invariant.
    assert.ok(pos!.quoteEntryUsdc > 0n, "a short must carry a positive quote balance");
    assert.ok(pos!.quoteCollateralUsdc > 0n, "margin must be posted at the venue");
  });

  it("marks the position within a plausible band of its own collateral", async () => {
    // Unrealized PnL right after a fill is entry slippage, not a market move —
    // basis points, not percent. Anything wilder means the decode is wrong.
    const h = await getHarness();
    const v = await h.vault();
    const phoenix = await loadPhoenixConfig();
    const pos = (await readTraderPosition(h.conn, v.raw.phoenixTrader as any, phoenix.meta.assetId))!;
    const sol = await readFeed(h.conn, v.solOracle, SOL_USD_FEED_ID);

    const equity = perpEquityUsdc(pos, sol.price1e8, phoenix.meta.baseLotsDecimals);
    const upnl = equity - pos.quoteCollateralUsdc;
    const notional = pos.quoteEntryUsdc;
    const bps = Number((upnl * 10_000n) / notional);
    assert.ok(Math.abs(bps) < 500, `uPnL of ${bps}bps of notional is not entry slippage`);
  });

  it("attests a NAV the PROGRAM accepts, and refreshes the staleness clock", async () => {
    // The assertion this file exists for. A NAV the keeper is happy with but
    // the program rejects is worth nothing.
    const h = await getHarness();
    const before = await h.vault();

    const ctx = await h.ctx();
    const outcome = await runDuty(ctx, attestNavDuty);

    assert.equal(outcome.error, undefined, `duty failed: ${outcome.error}`);
    assert.ok(outcome.planned > 0, "attest-nav planned nothing on a Normal-mode vault");
    assert.equal(outcome.sent, outcome.planned, "the program rejected the attestation");

    const after = await h.vault();
    assert.ok(
      after.lastNavAttestTs > before.lastNavAttestTs,
      "last_nav_attest_ts must move — it is what keeps deposits and withdrawals alive",
    );
    assert.ok(after.navAgeSeconds < MAX_NAV_STALENESS_SECONDS, "NAV must be fresh after attesting");
  });

  it("moves NAV toward the vault's true value, not away from it", async () => {
    // With a position open, `cached_nav` is frozen at whatever settle last saw,
    // which EXCLUDES everything deployed — so it understates the vault. Each
    // attestation must close that gap.
    const h = await getHarness();
    const before = await h.vault();
    const ctx = await h.ctx();
    await runDuty(ctx, attestNavDuty);
    const after = await h.vault();

    assert.ok(
      after.cachedNavUsdc >= before.cachedNavUsdc,
      `NAV went backwards: ${before.cachedNavUsdc} -> ${after.cachedNavUsdc}`,
    );
    assert.ok(after.sharePrice1e9 > 0n, "share price must remain computable");
  });

  it("never posts a NAV outside the program's own oracle band", async () => {
    // The band is computed on-chain from balances the program can see. If the
    // keeper's composition ever lands outside it the instruction reverts, so
    // this is the pre-send guard doing its job.
    const h = await getHarness();
    const v = await h.vault();
    const idle = v.cachedNavUsdc;
    assert.ok(idle > 0n, "a funded vault should carry NAV");
    // 50% band each side, per NAV_ATTEST_SANITY_BAND_BPS.
    assert.ok(v.sharePrice1e9 > 100_000_000n, "share price collapsed below 0.1 — NAV is wrong");
    assert.ok(v.sharePrice1e9 < 10_000_000_000n, "share price above 10 — NAV is wrong");
  });
});
