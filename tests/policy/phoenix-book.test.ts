/**
 * The Phoenix monitor's decoding and risk arithmetic.
 *
 * The fixtures that matter are the hot-trader ones: a stale PDA is what makes a
 * naive read of the book wrong, and it looks entirely plausible when it happens.
 * The margin cases use real accounts from `/v1/view/trader`, 2026-11-04, so
 * `triggerPrice` is pinned to the venue's own liquidation price.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import {
  concentration,
  crossingLag,
  dailyFunding,
  decodeHotTraders,
  decodeTrader,
  equityFromSweep,
  fundingRegime,
  fundingWindow,
  groupEvents,
  isEscalation,
  isForcedClose,
  localMargin,
  mergeHotTraders,
  reconcile,
  sideConcentration,
  solPositions,
  tapeWindow,
  triggerPrice,
  type MarkCandle,
  type TapeFill,
} from "../../scripts/lib/phoenix-book.js";
import {
  BUFFER_INSTANT,
  BUFFER_TOTAL,
  buildDailySeries,
  MARGIN_FRACTION,
  runBacktest,
} from "../../scripts/simulations/backtest-v2-daily.js";

const key = (n: number) => new PublicKey(Buffer.alloc(32, n)).toBase58();

function traderAccount(a: {
  key?: number;
  authority: number;
  subaccount?: number;
  collateral: bigint;
  entries: Array<[number, bigint, bigint, bigint?]>;
  capacity?: number;
}): Buffer {
  const capacity = a.capacity ?? 8;
  const b = Buffer.alloc(240 + capacity * 40);
  Buffer.alloc(32, a.key ?? 250).copy(b, 24);
  Buffer.alloc(32, a.authority).copy(b, 56);
  b.writeBigInt64LE(a.collateral, 88);
  b.writeUInt8(a.subaccount ?? 0, 155);
  b.writeBigUInt64LE(BigInt(a.entries.length), 224);
  b.writeBigUInt64LE(BigInt(capacity), 232);
  a.entries.forEach(([asset, base, quote, snap], i) => {
    const o = 240 + i * 40;
    b.writeBigUInt64LE(BigInt(asset), o);
    b.writeBigInt64LE(base, o + 8);
    b.writeBigInt64LE(quote, o + 16);
    b.writeBigInt64LE(snap ?? 0n, o + 24);
  });
  return b;
}

/** Arena with `nodes` indexed from 1. `reachable` lists the live ones; the root links them in a chain. */
function arena(stride: number, nodes: Array<(b: Buffer, offset: number) => void>, reachable: number[]): Buffer {
  const b = Buffer.alloc(96 + stride * nodes.length);
  b.writeUInt32LE(reachable[0] ?? 0, 80);
  nodes.forEach((write, i) => write(b, 96 + stride * i));
  reachable.forEach((idx, i) => b.writeUInt32LE(reachable[i + 1] ?? 0, 96 + stride * (idx - 1)));
  return b;
}

const gtiNode = (trader: number, collateral: bigint) => (b: Buffer, o: number) => {
  Buffer.alloc(32, trader).copy(b, o + 16);
  b.writeBigInt64LE(collateral, o + 48);
};
const atbNode = (traderId: number, asset: number, base: bigint, quote: bigint) => (b: Buffer, o: number) => {
  b.writeUInt32LE(traderId, o + 16);
  b.writeUInt32LE(asset, o + 20);
  b.writeBigInt64LE(base, o + 24);
  b.writeBigInt64LE(quote, o + 32);
};

const SOL = { assetId: 0, baseLotsDecimals: 2, mark: 100 };

/** A trader account read back through the decoder, under the address it stores. */
const trader = (a: Parameters<typeof traderAccount>[0]) => decodeTrader(key(a.key ?? 250), traderAccount(a));

/** The first 320 bytes of a real Trader account, GT2Piu…, read from mainnet on 2026-11-04. */
const REAL_TRADER = Buffer.from(
  "KWFJaW7WcAkMAAAAAAAAAHikbhoAAAAA5Yn6hg1LKskKFVXardqGV+dYG9sNLmc+q7q0mn1jC2b+qb1CrKjKtJgAnZB28MgWNnJx15QG2duC0v2oDtZfuuXLQgIAAAAAPgAAAACDAAAAAAAAAAAAAIAAAAAAAAAAlNDrMQdrRFyd25nMAhfFgKTn1V4xAjNjXfFcNw5+x/sAAAAAlKjsgS34NM3OjoMmCoVSb4frEZxHLKF4YnhSK9P8s58AAAAAlZb5GQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAIAAAAAAAAAAAAD//wAAAAAA4fUFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAF+ZAAAAAAAAgwAAAAAAAAA=",
  "base64",
);

describe("decodeTrader", () => {
  it("reads a real account the way the venue's own view does", () => {
    // /v1/view/trader/GT2Piu… reports this authority, subaccount 0, and 37.932005 collateral.
    const t = decodeTrader("GT2PiuaPdZPzWYz2KzMEqHxQMwtpVTPDXmxoYb4UMdam", REAL_TRADER);
    assert.equal(t.authority, "J96g4kJcGFKtpTRJ4wZCT5v1FU6tb3Sd4ebrpxgXcDPP");
    assert.equal(t.subaccount, 0);
    assert.equal(t.collateral, 37_932_005n);
  });

  it("refuses an account that does not store the address it was read from", () => {
    assert.throws(() => decodeTrader(key(9), traderAccount({ key: 8, authority: 1, collateral: 0n, entries: [] })), /layout has moved/);
  });

  it("reads authority, subaccount, collateral and entries", () => {
    const t = trader({
      authority: 7, subaccount: 3, collateral: 5_000_000n, entries: [[0, -250n, 2_500_000n, 42n]],
    });
    assert.equal(t.authority, key(7));
    assert.equal(t.subaccount, 3);
    assert.equal(t.collateral, 5_000_000n);
    assert.deepEqual(t.entries[0], { assetKey: 0, baseLots: -250n, quote: 2_500_000n, fundingSnapshot: 42n });
  });

  it("decodes a slice the same way, and says when the slice ran out", () => {
    const entries: Array<[number, bigint, bigint]> = Array.from({ length: 5 }, (_, i) => [i, 1n, 1n]);
    const full = traderAccount({ authority: 1, collateral: 1n, entries });
    const slice = decodeTrader(key(250), full.subarray(24, 240 + 2 * 40), 24);
    assert.equal(slice.authority, key(1));
    assert.equal(slice.entries.length, 2);
    assert.equal(slice.declaredLen, 5);
  });

  it("refuses a length past the capacity, which means this is not a Trader account", () => {
    const b = traderAccount({ authority: 1, collateral: 0n, entries: [] });
    b.writeBigUInt64LE(9n, 224);
    assert.throws(() => decodeTrader(key(250), b), /posmap len/);
  });
});

describe("hot traders", () => {
  const gti = arena(64, [gtiNode(1, 900n), gtiNode(2, 800n)], [1, 2]);

  it("maps buffer positions to traders through the 1-indexed index", () => {
    const atb = arena(88, [atbNode(2, 0, 300n, -30n)], [1]);
    const hot = decodeHotTraders(gti, atb);
    assert.equal(hot.get(key(1))!.entries.length, 0);
    assert.equal(hot.get(key(2))!.entries[0].baseLots, 300n);
    assert.equal(hot.get(key(2))!.collateral, 800n);
  });

  it("ignores freed nodes, which keep their old contents", () => {
    const atb = arena(88, [atbNode(1, 0, 100n, 0n), atbNode(1, 0, 999_999n, 0n)], [1]);
    assert.deepEqual(decodeHotTraders(gti, atb).get(key(1))!.entries.map((e) => e.baseLots), [100n]);
  });

  it("refuses a position naming a trader that is not in the index", () => {
    const atb = arena(88, [atbNode(44, 0, 100n, 0n)], [1]);
    assert.throws(() => decodeHotTraders(gti, atb), /not in the index/);
  });

  it("uses the buffer over a stale PDA, and only that reconciles", () => {
    // PDA says 50 lots long. The live position is 300 lots long.
    const staleLong = trader({ key: 1, authority: 1, collateral: 1n, entries: [[0, 50n, 0n]] });
    const coldShort = trader({ key: 3, authority: 3, collateral: 1n, entries: [[0, -300n, 0n]] });
    const hot = decodeHotTraders(gti, arena(88, [atbNode(1, 0, 300n, 0n)], [1]));

    const naive = solPositions([staleLong, coldShort], SOL);
    assert.equal(reconcile(naive, 3).sidesAgree, false);

    const merged = solPositions(mergeHotTraders([staleLong, coldShort], hot), SOL);
    assert.equal(merged.find((p) => p.trader === key(1))!.size, 3);
    assert.equal(merged.find((p) => p.trader === key(1))!.hot, true);
    assert.equal(reconcile(merged, 3).ok, true);
  });
});

describe("reconcile", () => {
  const book = (sizes: number[]) =>
    solPositions(
      sizes.map((s, i) => trader({ key: i + 1, authority: i + 1, collateral: 0n, entries: [[0, BigInt(s), 0n]] })),
      SOL,
    );

  it("passes when both sides match the venue", () => {
    assert.equal(reconcile(book([500, -500]), 5).ok, true);
  });
  it("fails when the sides agree but the venue reports something else", () => {
    const r = reconcile(book([500, -500]), 50);
    assert.equal(r.sidesAgree, true);
    assert.equal(r.ok, false);
  });
});

describe("concentration", () => {
  it("computes shares, HHI and effective holders", () => {
    const c = concentration(new Map([["a", 50], ["b", 30], ["c", 20]]));
    assert.equal(c.total, 100);
    assert.equal(c.top1, 0.5);
    assert.equal(c.top3, 1);
    assert.ok(Math.abs(c.hhi - 0.38) < 1e-12);
    assert.ok(Math.abs(c.effectiveHolders - 1 / 0.38) < 1e-12);
  });

  it("treats n equal holders as n effective holders", () => {
    assert.ok(Math.abs(concentration(new Map([["a", 1], ["b", 1], ["c", 1], ["d", 1]])).effectiveHolders - 4) < 1e-12);
  });

  it("sums one authority across subaccounts when asked to", () => {
    const positions = solPositions([
      trader({ key: 11, authority: 1, subaccount: 1, collateral: 0n, entries: [[0, 100n, 0n]] }),
      trader({ key: 12, authority: 1, subaccount: 2, collateral: 0n, entries: [[0, 100n, 0n]] }),
      trader({ key: 13, authority: 2, collateral: 0n, entries: [[0, 100n, 0n]] }),
    ], SOL);
    assert.equal(sideConcentration(positions, "long", (p) => p.trader).holders, 3);
    const byOwner = sideConcentration(positions, "long", (p) => p.authority);
    assert.equal(byOwner.holders, 2);
    assert.ok(Math.abs(byOwner.top1 - 2 / 3) < 1e-12);
  });
});

describe("triggerPrice against the venue's own liquidation price", () => {
  const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 0.02, `${a} vs ${b}`);

  it("reproduces an isolated long", () => {
    // 4oXKPjk2…: venue says 43.92.
    close(triggerPrice({
      size: 2675.46, quoteUsd: -269836.7424, collateralUsd: 154741.075428,
      fundingPnlUsd: -63.408402, maintenanceFraction: 0.02,
    }), 43.92);
  });
  it("reproduces a second isolated long", () => {
    // AA1U4n9x…: venue says 89.26.
    close(triggerPrice({
      size: 2302.46, quoteUsd: -215506.1997, collateralUsd: 14095.967077,
      fundingPnlUsd: -6.90738, maintenanceFraction: 0.02,
    }), 89.26);
  });
  it("reproduces a short", () => {
    // 5HHyEAPQ…: venue says 118.66.
    close(triggerPrice({
      size: -10000, quoteUsd: 933170, collateralUsd: 276977.819847,
      fundingPnlUsd: 86, maintenanceFraction: 0.02,
    }), 118.66);
  });
  it("returns null for a long that cannot be liquidated", () => {
    assert.equal(triggerPrice({ size: 1, quoteUsd: -100, collateralUsd: 500, maintenanceFraction: 0.02 }), null);
  });
});

describe("equityFromSweep, on real liquidations", () => {
  const marginAt = (a: ReturnType<typeof equityFromSweep>, size: number, mark: number) =>
    (a.collateralUsd + a.quoteUsd + a.fundingPnlUsd + size * mark) / (Math.abs(size) * mark);

  it("lands on maintenance for a small isolated long", () => {
    // hPbuGt…, 2026-10-29: 0.26 SOL closed at 96.35, 0.468148 swept, mark 96.39.
    const e = equityFromSweep([{ before: 0.26, after: 0, price: 96.35, fees: 0.007892 }], 0.468148);
    assert.ok(Math.abs(marginAt(e, 0.26, 96.39) - 0.0194) < 0.0005);
  });

  it("is unaffected by margin the ledger would have missed", () => {
    // EfxriX…, 2026-10-08: funded by deposits plus a later 13.83 transfer. The ledger
    // read this as -1.0%; the sweep gives the right answer without knowing about it.
    const e = equityFromSweep([{ before: 4.14, after: 0, price: 112.02, fees: 0.162 }], 9.21);
    const margin = marginAt(e, 4.14, 111.98);
    assert.ok(margin > 0.018 && margin < 0.021, String(margin));
  });

  it("gives the trigger the mark actually reached", () => {
    const e = equityFromSweep([{ before: 0.26, after: 0, price: 96.35, fees: 0.007892 }], 0.468148);
    const trigger = triggerPrice({ size: 0.26, ...e, maintenanceFraction: 0.02 })!;
    assert.ok(trigger > 96.2 && trigger < 96.5, String(trigger));
  });

  it("handles a liquidation worked in pieces", () => {
    // 10 SOL long from a mark of 100: half out at 100, half at 98, $5 left, no fees.
    const e = equityFromSweep([
      { before: 10, after: 5, price: 100, fees: 0 },
      { before: 5, after: 0, price: 98, fees: 0 },
    ], 5);
    // E(m) = 5 + 5(m-100) + 5(m-98), which is $15 at m=100.
    assert.equal(e.collateralUsd + e.quoteUsd + 10 * 100, 15);
  });

  it("is direction-aware for a short", () => {
    // 10 SOL short closed at 100 with $20 swept: equity $20 at 100, $10 at 101.
    const e = equityFromSweep([{ before: -10, after: 0, price: 100, fees: 0 }], 20);
    assert.equal(e.collateralUsd + e.quoteUsd - 10 * 100, 20);
    assert.equal(e.collateralUsd + e.quoteUsd - 10 * 101, 10);
  });
});

describe("localMargin", () => {
  const market = { mark: 100, maintenanceFraction: 0.02, cumulativeFunding: 0 };
  const one = (entries: Array<[number, bigint, bigint, bigint?]>, collateral: bigint) =>
    solPositions([trader({ authority: 1, collateral, entries })], SOL)[0];

  it("flags a position through maintenance as liquidatable", () => {
    // 10 SOL long from $100, $15 collateral, mark falls to $99: equity $5 < maintenance $19.8.
    const m = localMargin(one([[0, 1000n, -1_000_000_000n]], 15_000_000n), { ...market, mark: 99 })!;
    assert.ok(Math.abs(m.equityUsd - 5) < 1e-9);
    assert.equal(m.liquidatable, true);
    assert.ok(m.distance! < 0);
  });

  it("leaves a healthy position alone and reports the distance", () => {
    const m = localMargin(one([[0, 1000n, -1_000_000_000n]], 200_000_000n), market)!;
    assert.equal(m.liquidatable, false);
    assert.ok(Math.abs(m.distance! - (100 - 800 / 9.8) / 100) < 1e-9);
  });

  it("credits funding to a short when the index has risen", () => {
    const flat = localMargin(one([[0, -1000n, 1_000_000_000n, 0n]], 100_000_000n), market)!;
    const paid = localMargin(one([[0, -1000n, 1_000_000_000n, 0n]], 100_000_000n), { ...market, cumulativeFunding: 1000 })!;
    assert.ok(Math.abs(paid.equityUsd - flat.equityUsd - 1) < 1e-9);
  });

  it("declines accounts it cannot price: another market, spot collateral, or a truncated read", () => {
    assert.equal(localMargin(one([[0, 1000n, 0n], [3, 5n, 0n]], 1n), market), null);
    assert.equal(localMargin(one([[0, 1000n, 0n], [0xffff0000, 5n, 0n]], 1n), market), null);
    const p = one([[0, 1000n, 0n]], 1n);
    assert.equal(localMargin({ ...p, record: { ...p.record, declaredLen: 9 } }, market), null);
  });
});

describe("funding", () => {
  const hourly = (rates: number[], endSec: number) =>
    rates.map((rate, i) => ({ ts: endSec - (rates.length - 1 - i) * 3600, rate }));

  it("annualizes per interval and honours the window", () => {
    const now = 1_000_000 * 3600;
    const w = fundingWindow(hourly([1, 1, 0.00001, 0.00001], now), 2, 8760, now);
    assert.equal(w.n, 2);
    assert.ok(Math.abs(w.meanApr - 0.0876) < 1e-12);
    assert.equal(w.positiveShare, 1);
  });

  it("aggregates to UTC days", () => {
    const d0 = Date.UTC(2026, 0, 1) / 1000;
    const days = dailyFunding([{ ts: d0, rate: 0.0001 }, { ts: d0 + 3600, rate: 0.0003 }, { ts: d0 + 86_400, rate: 0.0005 }], 8760);
    assert.equal(days.length, 2);
    assert.equal(days[0].n, 2);
    assert.ok(Math.abs(days[0].apr - 0.0002 * 8760) < 1e-12);
  });

  const series = (aprs: number[]) => aprs.map((apr, i) => ({ date: `d${String(i).padStart(4, "0")}`, apr, n: 24 }));

  it("holds inside the band and leaves only below it", () => {
    const inside = fundingRegime(series([0.1, 0.1, 0.1, -0.1]), 0.0012, 2, 0.03);
    assert.ok(Math.abs(inside.smoothedApr) < 1e-12);
    assert.equal(inside.hedged, true); // 0% is under the threshold, but inside the band
    assert.equal(inside.switches30d, 0); // the first day's entry is not a switch, in the backtest either

    const below = fundingRegime(series([0.1, 0.1, 0.1, -0.2]), 0.0012, 2, 0.03);
    assert.equal(below.hedged, false);
    assert.equal(below.daysInRegime, 1);
    assert.equal(below.lastSwitch?.to, "parked");
  });

  it("enters only above the band, starting from parked", () => {
    assert.equal(fundingRegime(series([0.02, 0.02, 0.02]), 0.0012, 1, 0.03).hedged, false);
    assert.equal(fundingRegime(series([0.02, 0.02, 0.04]), 0.0012, 1, 0.03).hedged, true);
  });

  it("measures the longest parked stretch", () => {
    assert.equal(fundingRegime(series([1, -1, -1, -1, 1, -1]), 0, 1, 0).longestParkedDays, 3);
  });

  it("agrees with the backtest over the canonical window, day for day", () => {
    const start = "2025-11-19";
    const end = "2026-09-30";
    const record = buildDailySeries(start, end);
    const result = runBacktest(record, {
      allowReverse: false, smoothDays: 7, marginHaircut: true, marginFraction: MARGIN_FRACTION,
      bufferTotal: BUFFER_TOTAL, bufferInstant: BUFFER_INSTANT, windowStart: start, windowEnd: end,
    });
    const days = record.map((d) => ({ date: d.date, apr: d.fundingApr, n: 24 }));
    const regime = fundingRegime(days, 0.0012);
    assert.equal(regime.switchesAll, result.switches);
    assert.ok(Math.abs(regime.hedgedShareAll - result.modeShare.STANDARD) < 1e-9);
  });

  it("reads a persistent series as positively autocorrelated, an alternating one as negative", () => {
    const flat = (n: number, f: (i: number) => number) => series(Array.from({ length: n }, (_, i) => f(i)));
    assert.ok(fundingRegime(flat(40, (i) => (i < 20 ? 1 : -1)), 0, 1).dayToDayAutocorrelation > 0.8);
    assert.ok(fundingRegime(flat(40, (i) => (i % 2 ? 1 : -1)), 0, 1).dayToDayAutocorrelation < -0.8);
  });
});

describe("the tape", () => {
  const fill = (over: Partial<TapeFill>): TapeFill => ({
    ts: 1000, signature: "a", base: 1, quote: -100, price: 100, type: "LiquidateViaMarketOrder", ...over,
  });

  it("reads a liquidation that buys as a short being closed", () => {
    const [e] = groupEvents([fill({ base: 27.83, quote: -2275.5 })]);
    assert.equal(e.closed, "short");
    assert.equal(groupEvents([fill({ base: -3 })])[0].closed, "long");
  });

  it("groups fills by transaction", () => {
    const events = groupEvents([fill({ base: 1, quote: -100 }), fill({ base: 3, quote: -330, ts: 1001 }), fill({ signature: "b", ts: 2000 })]);
    assert.equal(events.length, 2);
    assert.equal(events[0].fills, 2);
    assert.equal(events[0].sizeSol, 4);
    assert.equal(events[0].usd, 430);
    assert.equal(events[0].vwap, 107.5);
  });

  it("catches forced closes by any plausible name, and separates escalations", () => {
    for (const t of ["LiquidateViaMarketOrder", "BackstopLiquidate", "ExecuteADL", "AutoDeleverage"]) assert.equal(isForcedClose(t), true, t);
    for (const t of ["PlaceMarketOrder", "ExecuteStopLoss", "UncrossCrank"]) assert.equal(isForcedClose(t), false, t);
    assert.equal(isEscalation("LiquidateViaMarketOrder"), false);
    assert.equal(isEscalation("BackstopLiquidate"), true);
    assert.equal(isEscalation("ExecuteADL"), true);
  });

  it("windows and splits by side", () => {
    const day = 86_400_000;
    const events = groupEvents([
      fill({ signature: "old", ts: 0, base: -1, quote: 500 }),
      fill({ signature: "new", ts: 10 * day, base: 1, quote: -100 }),
      fill({ signature: "adl", ts: 10 * day, base: -1, quote: 300, type: "ExecuteADL" }),
    ]);
    const w = tapeWindow(events, 2, 10 * day + 1);
    assert.equal(w.events, 2);
    assert.equal(w.shortsClosedUsd, 100);
    assert.equal(w.longsClosedUsd, 300);
    assert.equal(w.escalations, 1);
  });
});

describe("crossingLag", () => {
  const T = 100 * 60_000;
  const candles = (rows: Array<[number, number, number]>): MarkCandle[] =>
    rows.map(([min, markLow, markHigh]) => ({ time: min * 60_000, markLow, markHigh, markClose: markLow }));

  it("bounds the lag by the width of a candle", () => {
    const r = crossingLag({
      candles: candles([[97, 101, 103], [98, 99, 102], [99, 98, 100], [100, 97, 99]]),
      liquidatedAtMs: T + 30_000, trigger: 100, side: "long",
    });
    assert.equal(r.ok, true);
    assert.equal(r.lagMaxSec, 150); // from the open of minute 98
    assert.equal(r.lagMinSec, 90);
    assert.equal(r.overshootBps, 300);
  });

  it("does not count an earlier dip the position recovered from", () => {
    const r = crossingLag({
      candles: candles([[97, 98, 99], [98, 101, 103], [99, 101, 103], [100, 99, 101]]),
      liquidatedAtMs: T, trigger: 100, side: "long",
    });
    assert.equal(r.lagMaxSec, 0);
    assert.equal(r.lagMinSec, 0);
  });

  it("is direction-aware for a short", () => {
    const r = crossingLag({
      candles: candles([[98, 90, 99], [99, 95, 101], [100, 96, 102]]),
      liquidatedAtMs: T + 10_000, trigger: 100, side: "short",
    });
    assert.equal(r.lagMaxSec, 70);
    assert.equal(r.overshootBps, 200);
  });

  it("rejects a trigger the mark never reached, instead of calling it zero lag", () => {
    const r = crossingLag({ candles: candles([[100, 110, 120]]), liquidatedAtMs: T, trigger: 100, side: "long" });
    assert.equal(r.ok, false);
    assert.match(r.reason!, /never reached/);
  });

  it("rejects when there is no candle for the minute", () => {
    assert.equal(crossingLag({ candles: [], liquidatedAtMs: T, trigger: 100, side: "long" }).ok, false);
  });

  it("gives up on a position past its trigger for the whole lookback", () => {
    const r = crossingLag({
      candles: candles([[97, 90, 95], [98, 90, 95], [99, 90, 95], [100, 90, 95]]),
      liquidatedAtMs: T, trigger: 100, side: "long", maxLookbackMinutes: 2,
    });
    assert.equal(r.ok, false);
    assert.match(r.reason!, /whole lookback/);
  });
});
