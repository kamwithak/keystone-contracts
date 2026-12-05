/**
 * Venue capacity and the dilution cap.
 *
 * These encode the two things that were wrong in the published $400k figure:
 *   1. the volume limb binds, not the OI limb, and
 *   2. it must be computed off a MEDIAN day, because perp volume is spiky
 *      enough that the mean is 2.4x the median.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  blendedNetApy,
  capacity,
  dilutionBreakeven,
  recommendedClipLots,
  SOL_PERP_BASE_LOT_LAMPORTS,
  vaultCapForHedge,
} from "../../scripts/lib/policy.js";

// Measured on Phoenix SOL-PERP, 2026-07-30.
const OI = 3.30e6;
const VOL_MEDIAN_30D = 0.79e6;
const VOL_MEAN_30D = 1.91e6;
const LEND = 0.0335;
const GROSS = 0.0656;
const FEE_BPS = 2000;

describe("capacity", () => {
  it("takes the smaller limb and names it", () => {
    const c = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEDIAN_30D });
    assert.equal(Math.round(c.oiLimbUsd), 495_000);
    assert.equal(Math.round(c.volumeLimbUsd), 197_500);
    assert.equal(Math.round(c.hedgeUsd), 197_500);
    assert.equal(c.binds, "volume");
  });

  it("mean-vs-median changes the answer by 2.4x — the whole point", () => {
    const onMedian = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEDIAN_30D });
    const onMean = capacity({ openInterestUsd: OI, dailyVolumeUsd: VOL_MEAN_30D });
    assert.equal(onMedian.binds, "volume");
    assert.ok(
      onMean.hedgeUsd / onMedian.hedgeUsd > 2.3,
      `mean basis inflates capacity ${(onMean.hedgeUsd / onMedian.hedgeUsd).toFixed(1)}x`,
    );
  });

  it("switches to the OI limb when volume is deep", () => {
    const c = capacity({ openInterestUsd: OI, dailyVolumeUsd: 10e6 });
    assert.equal(c.binds, "oi");
    assert.equal(Math.round(c.hedgeUsd), 495_000);
  });

  it("honours custom fractions", () => {
    const c = capacity({
      openInterestUsd: 1e6,
      dailyVolumeUsd: 1e6,
      oiFraction: 0.1,
      volumeFraction: 0.5,
    });
    assert.equal(c.oiLimbUsd, 100_000);
    assert.equal(c.volumeLimbUsd, 500_000);
    assert.equal(c.binds, "oi");
  });

  it("is zero on a dead venue", () => {
    const c = capacity({ openInterestUsd: 0, dailyVolumeUsd: 0 });
    assert.equal(c.hedgeUsd, 0);
  });
});

describe("dilutionBreakeven", () => {
  // The vault is configured with the hurdle AT the lending rate, which is the
  // whole point: the fee cannot bite the parked leg. These first tests assert
  // the flat-fee model explicitly (hurdleApy: 0) because that is the historical
  // behaviour the published $250k rationale was originally computed against.
  it("matches the measured 26.1% under the OLD flat fee", () => {
    const f = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS, hurdleApy: 0 });
    assert.ok(Math.abs(f - 0.261) < 0.001, `got ${f}`);
  });

  it("is ZERO once the hurdle reaches the lending rate", () => {
    // The holder-harm threshold disappears: a fully diluted vault converges to
    // lending instead of falling below it. Dilution still costs yield — it just
    // stops being worse than doing nothing.
    assert.equal(dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS }), 0);
  });

  it("defaults the hurdle to the lending rate", () => {
    const explicit = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS, hurdleApy: LEND });
    const implied = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS });
    assert.equal(explicit, implied);
  });

  it("a PARTIAL hurdle sits between the two", () => {
    // A hurdle that has gone stale — half the lending rate — leaves some drag.
    const partial = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS, hurdleApy: LEND / 2 });
    const flat = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS, hurdleApy: 0 });
    assert.ok(partial > 0 && partial < flat, `expected 0 < ${partial} < ${flat}`);
  });

  it("is zero with no performance fee — any hedge beats lending", () => {
    assert.equal(dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: 0, hurdleApy: 0 }), 0);
  });

  it("rises with the fee, under a flat schedule", () => {
    const lo = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: 1000, hurdleApy: 0 });
    const hi = dilutionBreakeven({ lendApy: LEND, grossApy: GROSS, perfFeeBps: 3000, hurdleApy: 0 });
    assert.ok(hi > lo, "a bigger fee demands a bigger hedged fraction");
  });

  it("is infinite when the basis cannot beat lending", () => {
    // The Ethereum case: stETH below Aave USDC, so gross <= lend. No fee
    // schedule rescues this — the hurdle cannot manufacture an edge.
    assert.equal(
      dilutionBreakeven({ lendApy: 0.0359, grossApy: 0.030, perfFeeBps: FEE_BPS }),
      Infinity,
    );
  });
});

describe("blendedNetApy", () => {
  const base = { hedgeUsd: 197_500, lendApy: LEND, grossApy: GROSS, perfFeeBps: FEE_BPS };
  const flat = { ...base, hurdleApy: 0 };

  it("is fully hedged at or below capacity", () => {
    const r = blendedNetApy({ ...base, vaultUsd: 150_000 });
    assert.equal(r.hedgedFraction, 1);
    // gross 6.56%, hurdle 3.35% -> fee on 321bps -> 6.56 - 0.64 = 5.92%.
    assert.ok(Math.abs(r.netApy - 0.0592) < 0.0003, `got ${r.netApy}`);
  });

  it("the hurdle is worth ~67bps at full hedge", () => {
    const withHurdle = blendedNetApy({ ...base, vaultUsd: 150_000 });
    const flatFee = blendedNetApy({ ...flat, vaultUsd: 150_000 });
    const gain = (withHurdle.netApy - flatFee.netApy) * 10_000;
    assert.ok(Math.abs(gain - 67) < 3, `got ${gain.toFixed(0)} bps`);
  });

  it("gives ~211 bps of edge at the recommended $240k cap", () => {
    const r = blendedNetApy({ ...base, vaultUsd: 240_000 });
    assert.ok(Math.abs(r.hedgedFraction - 0.823) < 0.01);
    assert.ok(Math.abs(r.edgeBps - 211) < 4, `got ${r.edgeBps.toFixed(0)} bps`);
    // Under the old flat fee the same cap gave ~144 bps.
    const old = blendedNetApy({ ...flat, vaultUsd: 240_000 });
    assert.ok(Math.abs(old.edgeBps - 144) < 4, `flat-fee baseline moved: ${old.edgeBps.toFixed(0)}`);
  });

  it("the old $400k cap only half-hedges", () => {
    const r = blendedNetApy({ ...base, vaultUsd: 400_000 });
    assert.ok(r.hedgedFraction < 0.5);
    // Still a thin edge, but no longer a LOSS versus lending — that is the
    // change. Flat-fee gave ~60 bps here and went negative not far past it.
    assert.ok(r.edgeBps > 100, `got ${r.edgeBps.toFixed(0)} bps`);
  });

  it("NEVER goes negative now, however diluted", () => {
    // The property that replaces "edge hits zero at the breakeven": with the
    // hurdle at the lending rate, an oversized vault converges to lending from
    // above. It cannot make a holder worse off than a plain deposit.
    for (const v of [400e3, 1e6, 2e6, 50e6]) {
      const r = blendedNetApy({ ...base, vaultUsd: v });
      assert.ok(r.edgeBps >= -0.001, `$${v}: ${r.edgeBps.toFixed(2)} bps`);
    }
    // ...whereas the flat fee did go negative, which is why the cap mattered.
    assert.ok(blendedNetApy({ ...flat, vaultUsd: 2e6 }).edgeBps < 0);
  });

  it("edge still decays toward zero as the vault grows — dilution costs yield", () => {
    const big = blendedNetApy({ ...base, vaultUsd: 50e6 });
    assert.ok(big.edgeBps < 5, `should approach lending, got ${big.edgeBps.toFixed(1)} bps`);
  });

  it("edge decreases monotonically as the vault grows past capacity", () => {
    let prev = Infinity;
    for (const v of [200e3, 300e3, 400e3, 600e3, 1e6, 2e6]) {
      const { edgeBps } = blendedNetApy({ ...base, vaultUsd: v });
      assert.ok(edgeBps < prev, `edge should fall monotonically, ${edgeBps} !< ${prev}`);
      prev = edgeBps;
    }
  });
});

describe("vaultCapForHedge", () => {
  it("recommends ~$240k at 82% hedged on measured capacity", () => {
    const v = vaultCapForHedge(197_500, 0.823);
    assert.ok(Math.abs(v - 240_000) < 2_000, `got ${Math.round(v)}`);
  });

  it("round-trips against blendedNetApy", () => {
    for (const f of [0.5, 0.7, 0.83, 1.0]) {
      const v = vaultCapForHedge(197_500, f);
      const r = blendedNetApy({
        vaultUsd: v,
        hedgeUsd: 197_500,
        lendApy: LEND,
        grossApy: GROSS,
        perfFeeBps: FEE_BPS,
      });
      assert.ok(Math.abs(r.hedgedFraction - f) < 1e-9, `f=${f} round-trip failed`);
    }
  });
});

/**
 * The clip bounds a SINGLE rebalance order. It matters more than its size
 * suggests: `rebalance_hedge` sends an IOC market order with
 * `min_base_lots_to_fill = 0` and builds no oracle price floor, so the clip is
 * the only thing limiting how far that order walks the book.
 *
 * `initialize` leaves it at 0, which means UNCLIPPED — so every guard below is
 * really a guard against silently recommending that same 0.
 */
describe("recommendedClipLots", () => {
  const MARK = 180;

  it("takes 1% of a typical day by default", () => {
    const lots = recommendedClipLots({
      dailyVolumeUsd: 3.48e6,
      markPrice: MARK,
      baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS,
    });
    // 1% of $3.48M = $34.8k; one 0.01-SOL lot is $1.80 → 19_333 lots.
    assert.equal(lots, 19_333n);
  });

  it("scales linearly with the order fraction", () => {
    const base = { dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS };
    const onePct = recommendedClipLots(base);
    const twoPct = recommendedClipLots({ ...base, orderFraction: 0.02 });
    // Within a lot of exactly double — the gap is flooring, not a scaling error.
    const drift = twoPct - onePct * 2n;
    assert.ok(drift >= 0n && drift <= 1n, `expected ~2x, got ${twoPct} vs ${onePct}`);
  });

  it("a thinner book gives a smaller clip", () => {
    const thin = recommendedClipLots({
      dailyVolumeUsd: 0.79e6,
      markPrice: MARK,
      baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS,
    });
    const thick = recommendedClipLots({
      dailyVolumeUsd: 3.48e6,
      markPrice: MARK,
      baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS,
    });
    assert.ok(thin < thick, `thin ${thin} should be below thick ${thick}`);
  });

  it("a bigger lot means fewer lots for the same notional", () => {
    const small = recommendedClipLots({
      dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: 10_000_000n,
    });
    const big = recommendedClipLots({
      dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: 100_000_000n,
    });
    assert.equal(small / 10n, big);
  });

  it("returns 0 on unusable inputs rather than a garbage clip", () => {
    const ok = { dailyVolumeUsd: 3.48e6, markPrice: MARK, baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS };
    assert.equal(recommendedClipLots({ ...ok, markPrice: 0 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, markPrice: -1 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, dailyVolumeUsd: 0 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, dailyVolumeUsd: -1 }), 0n);
    assert.equal(recommendedClipLots({ ...ok, baseLotLamports: 0n }), 0n);
  });

  it("never rounds a real book down to an unclipped 0", () => {
    // A dust-thin day still has to produce at least one lot: 0 would read as
    // "no clip" on-chain, which is the opposite of what a thin book wants.
    const lots = recommendedClipLots({
      dailyVolumeUsd: 1, markPrice: MARK, baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS,
    });
    assert.equal(lots, 1n);
  });

  it("matches the lot size the program writes at initialize", () => {
    assert.equal(SOL_PERP_BASE_LOT_LAMPORTS, 10_000_000n);
  });
});
