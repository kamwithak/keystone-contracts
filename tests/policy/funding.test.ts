/**
 * Cross-venue funding selection.
 *
 * REGRESSION (found live 2026-07-27): the keeper was comparing Binance's last
 * SETTLED rate against OKX's `fundingRate`, which under `method:
 * "current_period"` is the PREDICTED rate for the next settlement. Different
 * quantities. Live that produced Binance +4.20% vs OKX -6.28% — an apparent
 * 10.5-point venue disagreement that was entirely the mismatch. With two
 * sources the "median" is the midpoint, so the keeper would have fed
 * **-1.04% APR** into the on-chain EMA that gates `open_position` — a number
 * neither venue reported, and the wrong SIGN.
 *
 * Two fixes, both pinned here:
 *   1. read OKX's `settFundingRate` so both sides are settled rates
 *      (after the fix: binance +4.20%, okx +1.81%, median +3.01%)
 *   2. tighten the disagreement bar from 5000 bps to 1000 bps, and on breach
 *      fall back to the deeper book instead of averaging
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { FUNDING_DISAGREEMENT_BPS, selectFunding } from "../../scripts/lib/rates.js";

const s = (source: string, aprBps: number) => ({ source, aprBps });

describe("selectFunding", () => {
  it("takes the midpoint when the venues agree", () => {
    // The real post-fix reading from 2026-07-27.
    const r = selectFunding([s("binance", 420), s("okx", 181)]);
    assert.equal(r.aprBps, 301);
    assert.equal(r.degraded, false);
  });

  it("does NOT average a wide disagreement — that invents a number", () => {
    // The pre-fix live case. Averaging gave -104 bps: wrong sign, reported by
    // nobody, and it would have driven the on-chain regime gate.
    const r = selectFunding([s("binance", 420), s("okx", -628)]);
    assert.notEqual(r.aprBps, -104, "must not silently midpoint a 10-point spread");
    assert.equal(r.aprBps, 420, "falls back to the deeper book");
    assert.equal(r.degraded, true, "and flags the reading as unconfirmed");
  });

  it("prefers Binance regardless of argument order", () => {
    const r = selectFunding([s("okx", -628), s("binance", 420)]);
    assert.equal(r.aprBps, 420);
  });

  it("uses the tightened 1000 bps bar", () => {
    assert.equal(FUNDING_DISAGREEMENT_BPS, 1_000);
    // Just inside -> still averaged.
    const ok = selectFunding([s("binance", 0), s("okx", 1_000)]);
    assert.equal(ok.degraded, false);
    assert.equal(ok.aprBps, 500);
    // Just outside -> fall back.
    const bad = selectFunding([s("binance", 0), s("okx", 1_001)]);
    assert.equal(bad.degraded, true);
    assert.equal(bad.aprBps, 0);
  });

  it("marks a single surviving source as degraded", () => {
    const r = selectFunding([s("binance", 250)]);
    assert.equal(r.aprBps, 250);
    assert.equal(r.degraded, true, "one unconfirmed source must not look authoritative");
  });

  it("throws rather than guessing when every source failed", () => {
    assert.throws(() => selectFunding([]), /no funding samples/);
  });

  it("never returns a value outside the range the venues reported", () => {
    for (let i = 0; i < 2_000; i++) {
      const a = Math.round((Math.random() - 0.5) * 40_000);
      const b = Math.round((Math.random() - 0.5) * 40_000);
      const r = selectFunding([s("binance", a), s("okx", b)]);
      assert.ok(
        r.aprBps >= Math.min(a, b) && r.aprBps <= Math.max(a, b),
        `selected ${r.aprBps} outside [${Math.min(a, b)}, ${Math.max(a, b)}]`,
      );
    }
  });

  it("a sign flip between venues is always treated as degraded at scale", () => {
    // Opposite signs more than 10 points apart is the exact failure we hit.
    const r = selectFunding([s("binance", 600), s("okx", -600)]);
    assert.equal(r.degraded, true);
    assert.ok(r.aprBps > 0, "must not return a negative when the deep book is positive");
  });
});
