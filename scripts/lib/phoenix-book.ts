/**
 * The pure half of the Phoenix venue monitor: decode who holds the book, and
 * turn fills, funding prints and mark candles into risk numbers. No network and
 * no filesystem, so a fixture can pin every rule. `scripts/phoenix/monitor.ts`
 * does the I/O.
 *
 * THE BOOK LIVES IN TWO PLACES
 * A trader's PDA holds its position only while the trader is COLD. A trader that
 * rests orders is activated ("hot"): it gets a node in the GlobalTraderIndex, its
 * live positions move to the ActiveTraderBuffer, and the PDA goes STALE without
 * being cleared. Summing PDAs alone looks plausible and is wrong — measured
 * 2026-11-04 it gave 60,842 SOL long against 76,409 SOL short, with 37 stale PDAs
 * carrying 17,157 SOL.
 *
 * Taking hot traders from the buffer and everyone else from the PDA gave
 * longs = shorts = the venue's reported OI = 68,418.13 SOL, to the lot. Neither
 * buffer layout is in the Rise SDK; both were read off the accounts, and that
 * reconciliation is the evidence for them. `reconcile` re-runs it on every read,
 * so a layout change shows up as a failed check rather than a wrong number.
 */

import { PublicKey } from "@solana/web3.js";
import {
  POSMAP,
  TRADER_CAPACITY_OFFSET,
  TRADER_POSMAP_ENTRIES_OFFSET,
  TRADER_POSMAP_STRIDE,
  TRADER_QUOTE_COLLATERAL_OFFSET,
} from "./phoenix.js";

// ── Layout ───────────────────────────────────────────────────────────────────

/** base58 of the Trader account discriminator, 29 61 49 69 6e d6 70 09. */
export const TRADER_DISCRIMINATOR_B58 = "7vSQjpi9Yx8";

const TRADER_KEY_OFFSET = 24;
const TRADER_AUTHORITY_OFFSET = 56;
const TRADER_SUBACCOUNT_OFFSET = 155;
const TRADER_POSMAP_LEN_OFFSET = 224;

/** Entries at or above this are spot-collateral slots, not perp positions. */
const SPOT_ENTRY_FLOOR = 0xff000000;

/** Both arenas: red-black tree, 1-indexed nodes after a 96-byte header. */
const ARENA_HEADER = 96;
const ARENA_ROOT_OFFSET = 80;
const ATB_STRIDE = 88;
const GTI_STRIDE = 64;

export interface PositionEntry {
  /** Perp asset id, or a spot slot at or above `SPOT_ENTRY_FLOOR`. */
  assetKey: number;
  baseLots: bigint;
  /** Signed virtual quote, USDC 6dp. Positive for a short. */
  quote: bigint;
  /** Cumulative funding index at the last settlement, quote lots per base lot. */
  fundingSnapshot: bigint;
}

export interface TraderRecord {
  key: string;
  authority: string;
  /** 0 is the cross account; anything else is an isolated subaccount. */
  subaccount: number;
  collateral: bigint;
  entries: PositionEntry[];
  hot: boolean;
  /** How many entries the account declares. Above `entries.length`, the read was a truncated slice. */
  declaredLen: number;
}

/**
 * Decode a Trader account, or a slice of one starting at `sliceOffset`. Pass the
 * full account to read every entry; a slice reads as many as it holds, and
 * `declaredLen` says whether that was all of them.
 *
 * The account stores its own address, which is checked against the one it was
 * read from. Nothing else here would notice these offsets being wrong: an
 * authority read two fields off is still 32 plausible bytes, and groups by account
 * while claiming to group by owner.
 */
export function decodeTrader(key: string, data: Buffer, sliceOffset = 0): TraderRecord {
  const at = (absolute: number) => absolute - sliceOffset;
  const stored = new PublicKey(data.subarray(at(TRADER_KEY_OFFSET), at(TRADER_KEY_OFFSET) + 32)).toBase58();
  if (stored !== key) throw new Error(`trader ${key}: account stores ${stored}, so the layout has moved`);
  const declaredLen = Number(data.readBigUInt64LE(at(TRADER_POSMAP_LEN_OFFSET)));
  const capacity = Number(data.readBigUInt64LE(at(TRADER_CAPACITY_OFFSET)));
  if (declaredLen > capacity) throw new Error(`trader ${key}: posmap len ${declaredLen} > capacity ${capacity}`);

  const first = at(TRADER_POSMAP_ENTRIES_OFFSET);
  const held = Math.min(declaredLen, Math.floor((data.length - first) / TRADER_POSMAP_STRIDE));
  const entries: PositionEntry[] = [];
  for (let i = 0; i < held; i++) {
    const o = first + i * TRADER_POSMAP_STRIDE;
    entries.push({
      assetKey: Number(data.readBigUInt64LE(o + POSMAP.assetId) & 0xffffffffn),
      baseLots: data.readBigInt64LE(o + POSMAP.baseLots),
      quote: data.readBigInt64LE(o + POSMAP.quoteEntry),
      fundingSnapshot: data.readBigInt64LE(o + POSMAP.fundingSnapshot),
    });
  }
  return {
    key,
    authority: new PublicKey(data.subarray(at(TRADER_AUTHORITY_OFFSET), at(TRADER_AUTHORITY_OFFSET) + 32)).toBase58(),
    subaccount: data.readUInt8(at(TRADER_SUBACCOUNT_OFFSET)),
    collateral: data.readBigInt64LE(at(TRADER_QUOTE_COLLATERAL_OFFSET)),
    entries,
    hot: false,
    declaredLen,
  };
}

/** Walk from the root. A sequential scan would also read freed nodes, which keep their old contents. */
function arenaNodes(data: Buffer, stride: number): Array<{ index: number; offset: number }> {
  const out: Array<{ index: number; offset: number }> = [];
  const seen = new Set<number>();
  const stack = [data.readUInt32LE(ARENA_ROOT_OFFSET)];
  while (stack.length) {
    const index = stack.pop()!;
    if (index === 0 || seen.has(index)) continue;
    seen.add(index);
    const offset = ARENA_HEADER + stride * (index - 1);
    if (offset + stride > data.length) throw new Error(`arena node ${index} is past the end of the account`);
    stack.push(data.readUInt32LE(offset), data.readUInt32LE(offset + 4));
    out.push({ index, offset });
  }
  return out;
}

export interface HotTrader {
  collateral: bigint;
  entries: PositionEntry[];
}

/** Decode the two arenas into live state for every activated trader, by trader PDA. */
export function decodeHotTraders(globalTraderIndex: Buffer, activeTraderBuffer: Buffer): Map<string, HotTrader> {
  const byIndex = new Map<number, { key: string; hot: HotTrader }>();
  for (const { index, offset } of arenaNodes(globalTraderIndex, GTI_STRIDE)) {
    byIndex.set(index, {
      key: new PublicKey(globalTraderIndex.subarray(offset + 16, offset + 48)).toBase58(),
      hot: { collateral: globalTraderIndex.readBigInt64LE(offset + 48), entries: [] },
    });
  }
  for (const { offset } of arenaNodes(activeTraderBuffer, ATB_STRIDE)) {
    const traderId = activeTraderBuffer.readUInt32LE(offset + 16);
    const trader = byIndex.get(traderId);
    if (!trader) throw new Error(`position buffer names trader id ${traderId}, which is not in the index`);
    trader.hot.entries.push({
      assetKey: activeTraderBuffer.readUInt32LE(offset + 20),
      baseLots: activeTraderBuffer.readBigInt64LE(offset + 24),
      quote: activeTraderBuffer.readBigInt64LE(offset + 32),
      fundingSnapshot: activeTraderBuffer.readBigInt64LE(offset + 40),
    });
  }
  return new Map([...byIndex.values()].map(({ key, hot }) => [key, hot]));
}

/** Overlay live arena state on the PDAs. A hot trader's PDA is stale and must not be read. */
export function mergeHotTraders(traders: TraderRecord[], hot: Map<string, HotTrader>): TraderRecord[] {
  return traders.map((t) => {
    const live = hot.get(t.key);
    return live
      ? { ...t, hot: true, collateral: live.collateral, entries: live.entries, declaredLen: live.entries.length }
      : t;
  });
}

// ── The book ─────────────────────────────────────────────────────────────────

export interface BookPosition {
  trader: string;
  authority: string;
  subaccount: number;
  hot: boolean;
  /** Signed, in SOL. */
  size: number;
  /** |size| x mark. */
  notionalUsd: number;
  record: TraderRecord;
  entry: PositionEntry;
}

export function solPositions(
  traders: TraderRecord[],
  m: { assetId: number; baseLotsDecimals: number; mark: number },
): BookPosition[] {
  const scale = 10 ** m.baseLotsDecimals;
  const out: BookPosition[] = [];
  for (const record of traders) {
    const entry = record.entries.find((e) => e.assetKey === m.assetId && e.baseLots !== 0n);
    if (!entry) continue;
    const size = Number(entry.baseLots) / scale;
    out.push({
      trader: record.key,
      authority: record.authority,
      subaccount: record.subaccount,
      hot: record.hot,
      size,
      notionalUsd: Math.abs(size) * m.mark,
      record,
      entry,
    });
  }
  return out;
}

export interface Reconciliation {
  longs: number;
  shorts: number;
  reported: number;
  /** Longs against shorts: every perp position has a counterparty, whatever the slot. */
  sidesAgree: boolean;
  /** Against the venue's OI, which is read a few slots later and so gets a tolerance. */
  matchesVenue: boolean;
  ok: boolean;
}

export function reconcile(positions: BookPosition[], reportedOi: number, tolerance = 0.005): Reconciliation {
  const longs = positions.reduce((a, p) => a + Math.max(p.size, 0), 0);
  const shorts = positions.reduce((a, p) => a + Math.max(-p.size, 0), 0);
  const sidesAgree = Math.abs(longs - shorts) <= Math.max(longs, shorts) * tolerance;
  const matchesVenue = Math.abs(longs - reportedOi) <= reportedOi * tolerance;
  return { longs, shorts, reported: reportedOi, sidesAgree, matchesVenue, ok: sidesAgree && matchesVenue };
}

export interface Concentration {
  holders: number;
  total: number;
  top1: number;
  top3: number;
  top5: number;
  top10: number;
  /** Herfindahl index on shares, 0..1. */
  hhi: number;
  /** 1/HHI: how many equal holders would be this concentrated. */
  effectiveHolders: number;
  largest: Array<{ holder: string; size: number; share: number }>;
}

export function concentration(sizes: Map<string, number>): Concentration {
  const rows = [...sizes.entries()].map(([holder, size]) => ({ holder, size })).sort((a, b) => b.size - a.size);
  const total = rows.reduce((a, r) => a + r.size, 0);
  const share = (n: number) => (total ? rows.slice(0, n).reduce((a, r) => a + r.size, 0) / total : 0);
  const hhi = total ? rows.reduce((a, r) => a + (r.size / total) ** 2, 0) : 0;
  return {
    holders: rows.length,
    total,
    top1: share(1),
    top3: share(3),
    top5: share(5),
    top10: share(10),
    hhi,
    effectiveHolders: hhi ? 1 / hhi : 0,
    largest: rows.slice(0, 10).map((r) => ({ ...r, share: total ? r.size / total : 0 })),
  };
}

/** Per side, summed by `key`. Group by authority to see one owner across subaccounts. */
export function sideConcentration(
  positions: BookPosition[],
  side: "long" | "short",
  key: (p: BookPosition) => string,
): Concentration {
  const sizes = new Map<string, number>();
  for (const p of positions) {
    if (side === "long" ? p.size <= 0 : p.size >= 0) continue;
    sizes.set(key(p), (sizes.get(key(p)) ?? 0) + Math.abs(p.size));
  }
  return concentration(sizes);
}

// ── Margin ───────────────────────────────────────────────────────────────────

/**
 * The SOL price at which equity meets maintenance, for a position alone in its
 * account. Solves `C + Q + F + S*m = r*|S|*m`, the condition behind the venue's
 * own figure — it reproduces `/v1/view/trader`'s `liquidationPrice` on the
 * accounts in the test file. Null when no such price exists (a fully collateralized long).
 *
 * Above the tier's first size band this would understate maintenance. SOL has one
 * real tier, up to the OI cap, so that does not arise today.
 */
export function triggerPrice(a: {
  size: number;
  quoteUsd: number;
  collateralUsd: number;
  fundingPnlUsd?: number;
  maintenanceFraction: number;
}): number | null {
  const held = a.collateralUsd + a.quoteUsd + (a.fundingPnlUsd ?? 0);
  const price = a.size > 0
    ? -held / (a.size * (1 - a.maintenanceFraction))
    : held / (-a.size * (1 + a.maintenanceFraction));
  return price > 0 && Number.isFinite(price) ? price : null;
}

/**
 * A closed position's margin state, recovered from what it left behind. An isolated
 * subaccount that ends flat sweeps its remainder to the parent within a few slots,
 * and that remainder is its equity at the exit prices:
 *
 *     E(m) = sweep + fees + sum[ closed_i x (m - fill_i) ]
 *
 * Returned in the shape `triggerPrice` takes (`E(m) = collateral + quote + S*m`).
 * Everything funding and any margin added along the way did is already in the
 * sweep, which is why this is preferred over rolling a ledger forward.
 */
export function equityFromSweep(
  closes: Array<{ before: number; after: number; price: number; fees: number }>,
  sweepUsd: number,
): { collateralUsd: number; quoteUsd: number; fundingPnlUsd: number } {
  return {
    collateralUsd: sweepUsd + closes.reduce((a, c) => a + c.fees, 0),
    quoteUsd: -closes.reduce((a, c) => a + (c.before - c.after) * c.price, 0),
    fundingPnlUsd: 0,
  };
}

export interface MarginRead {
  equityUsd: number;
  maintenanceUsd: number;
  trigger: number | null;
  /** Fraction SOL must move against the position to reach the trigger. Negative: already through it. */
  distance: number | null;
  liquidatable: boolean;
}

/**
 * Margin for a position that is the only thing in its account, computed entirely
 * from chain data. Null otherwise: spot collateral and other markets change the
 * answer, so those accounts go to the venue's risk view instead of getting a guess.
 */
export function localMargin(
  p: BookPosition,
  m: { mark: number; maintenanceFraction: number; cumulativeFunding: number },
): MarginRead | null {
  const others = p.record.entries.some((e) => e !== p.entry && (e.baseLots !== 0n || e.assetKey >= SPOT_ENTRY_FLOOR));
  if (others || p.record.declaredLen > p.record.entries.length) return null;

  const collateralUsd = Number(p.record.collateral) / 1e6;
  const quoteUsd = Number(p.entry.quote) / 1e6;
  const fundingPnlUsd = (-Number(p.entry.baseLots) * (m.cumulativeFunding - Number(p.entry.fundingSnapshot))) / 1e6;
  const equityUsd = collateralUsd + quoteUsd + fundingPnlUsd + p.size * m.mark;
  const maintenanceUsd = p.notionalUsd * m.maintenanceFraction;
  const trigger = triggerPrice({
    size: p.size,
    quoteUsd,
    collateralUsd,
    fundingPnlUsd,
    maintenanceFraction: m.maintenanceFraction,
  });
  return {
    equityUsd,
    maintenanceUsd,
    trigger,
    distance: trigger === null ? null : ((p.size > 0 ? m.mark - trigger : trigger - m.mark) / m.mark),
    liquidatable: equityUsd < maintenanceUsd,
  };
}

// ── Funding ──────────────────────────────────────────────────────────────────

export interface FundingPrint {
  /** Seconds. */
  ts: number;
  /** Fraction per interval. Positive: longs pay shorts. */
  rate: number;
}

export interface FundingWindow {
  hours: number;
  n: number;
  meanApr: number;
  medianApr: number;
  p5Apr: number;
  p95Apr: number;
  positiveShare: number;
  largestAbsRate: number;
}

const pick = (sorted: number[], p: number): number =>
  sorted.length ? sorted[Math.floor((sorted.length - 1) * p)] : 0;

export function fundingWindow(prints: FundingPrint[], hours: number, periodsPerYear: number, nowSec: number): FundingWindow {
  const rates = prints.filter((p) => p.ts > nowSec - hours * 3600).map((p) => p.rate);
  const sorted = [...rates].sort((a, b) => a - b);
  const apr = (x: number) => x * periodsPerYear;
  return {
    hours,
    n: rates.length,
    meanApr: rates.length ? apr(rates.reduce((a, b) => a + b, 0) / rates.length) : 0,
    medianApr: apr(pick(sorted, 0.5)),
    p5Apr: apr(pick(sorted, 0.05)),
    p95Apr: apr(pick(sorted, 0.95)),
    positiveShare: rates.length ? rates.filter((r) => r > 0).length / rates.length : 0,
    largestAbsRate: rates.reduce((a, r) => Math.max(a, Math.abs(r)), 0),
  };
}

export interface FundingDay {
  date: string;
  apr: number;
  n: number;
}

export function dailyFunding(prints: FundingPrint[], periodsPerYear: number): FundingDay[] {
  const byDate = new Map<string, number[]>();
  for (const p of prints) {
    const date = new Date(p.ts * 1000).toISOString().slice(0, 10);
    (byDate.get(date) ?? byDate.set(date, []).get(date)!).push(p.rate);
  }
  return [...byDate.entries()]
    .map(([date, rates]) => ({
      date,
      apr: (rates.reduce((a, b) => a + b, 0) / rates.length) * periodsPerYear,
      n: rates.length,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export interface FundingRegime {
  smoothDays: number;
  threshold: number;
  band: number;
  /** Trailing rolling mean at the latest day. */
  smoothedApr: number;
  hedged: boolean;
  /** Days since the last switch. */
  daysInRegime: number;
  /** Mode switches over the trailing window. */
  switches30d: number;
  switches90d: number;
  switchesAll: number;
  lastSwitch: { date: string; to: "hedged" | "parked" } | null;
  hedgedShare30d: number;
  hedgedShare90d: number;
  hedgedShareAll: number;
  longestParkedDays: number;
  /** Lag-1 autocorrelation of daily APR: how far today says anything about tomorrow. */
  dayToDayAutocorrelation: number;
}

/**
 * The backtest's mode rule, including its band: starting parked, enter when the
 * rolling mean reaches `threshold + band`, leave when it falls below
 * `threshold - band`, hold in between. A test runs this against `runBacktest` on
 * the tracked data, because without the band the same series switches 22 times
 * instead of 4.
 */
export function fundingRegime(days: FundingDay[], threshold: number, smoothDays = 7, band = 0.03): FundingRegime {
  const smoothed = days.map((_, i) => {
    const win = days.slice(Math.max(0, i - smoothDays + 1), i + 1);
    return win.reduce((a, d) => a + d.apr, 0) / win.length;
  });
  const hedged: boolean[] = [];
  for (const s of smoothed) {
    const was = hedged[hedged.length - 1] ?? false;
    hedged.push(was ? s >= threshold - band : s >= threshold + band);
  }
  let lastSwitch: FundingRegime["lastSwitch"] = null;
  for (let i = hedged.length - 1; i > 0 && !lastSwitch; i--) {
    if (hedged[i] !== hedged[i - 1]) lastSwitch = { date: days[i].date, to: hedged[i] ? "hedged" : "parked" };
  }
  const switches = (n: number) => {
    let c = 0;
    for (let i = Math.max(1, hedged.length - n); i < hedged.length; i++) if (hedged[i] !== hedged[i - 1]) c++;
    return c;
  };
  const share = (n: number) => {
    const win = hedged.slice(-n);
    return win.length ? win.filter(Boolean).length / win.length : 0;
  };

  let daysInRegime = 0;
  for (let i = hedged.length - 1; i >= 0 && hedged[i] === hedged[hedged.length - 1]; i--) daysInRegime++;
  let longestParkedDays = 0;
  let run = 0;
  for (const h of hedged) {
    run = h ? 0 : run + 1;
    longestParkedDays = Math.max(longestParkedDays, run);
  }

  const x = days.map((d) => d.apr);
  const mean = x.reduce((a, b) => a + b, 0) / (x.length || 1);
  let num = 0;
  let den = 0;
  for (let i = 0; i < x.length; i++) {
    den += (x[i] - mean) ** 2;
    if (i > 0) num += (x[i] - mean) * (x[i - 1] - mean);
  }

  return {
    smoothDays,
    threshold,
    band,
    smoothedApr: smoothed[smoothed.length - 1] ?? 0,
    hedged: hedged[hedged.length - 1] ?? false,
    daysInRegime,
    switches30d: switches(30),
    switches90d: switches(90),
    switchesAll: switches(hedged.length),
    lastSwitch,
    hedgedShare30d: share(30),
    hedgedShare90d: share(90),
    hedgedShareAll: share(hedged.length),
    longestParkedDays,
    dayToDayAutocorrelation: den ? num / den : 0,
  };
}

// ── The liquidation tape ─────────────────────────────────────────────────────

export interface TapeFill {
  /** Milliseconds. */
  ts: number;
  signature: string;
  /** Signed from the taker's side: a liquidation that BUYS is closing a short. */
  base: number;
  quote: number;
  price: number;
  type: string;
}

/**
 * Anything that takes a position away from its owner involuntarily. The name is
 * matched broadly on purpose: only `LiquidateViaMarketOrder` has been seen on the
 * tape, but an ADL against a profitable short is the event that would break a
 * hedge, so an unfamiliar spelling must land here rather than be dropped.
 */
export const isForcedClose = (type: string): boolean => /liquidat|adl|backstop|deleverag/i.test(type);

/** ADL and backstop mean the book could not absorb a liquidation. Market liquidations are routine. */
export const isEscalation = (type: string): boolean => /adl|backstop|deleverag/i.test(type);

export interface LiquidationEvent {
  ts: number;
  signature: string;
  type: string;
  closed: "long" | "short";
  sizeSol: number;
  usd: number;
  vwap: number;
  fills: number;
}

export function groupEvents(fills: TapeFill[]): LiquidationEvent[] {
  const bySig = new Map<string, TapeFill[]>();
  for (const f of fills) (bySig.get(f.signature) ?? bySig.set(f.signature, []).get(f.signature)!).push(f);
  return [...bySig.entries()]
    .map(([signature, rows]) => {
      const sizeSol = rows.reduce((a, r) => a + Math.abs(r.base), 0);
      const usd = rows.reduce((a, r) => a + Math.abs(r.quote), 0);
      return {
        ts: Math.min(...rows.map((r) => r.ts)),
        signature,
        type: rows[0].type,
        // Net over the transaction, since a transaction may hold several fills.
        closed: (rows.reduce((a, r) => a + r.base, 0) > 0 ? "short" : "long") as "long" | "short",
        sizeSol,
        usd,
        vwap: sizeSol ? usd / sizeSol : 0,
        fills: rows.length,
      };
    })
    .sort((a, b) => a.ts - b.ts);
}

export interface TapeWindow {
  days: number;
  events: number;
  usd: number;
  longsClosedUsd: number;
  shortsClosedUsd: number;
  escalations: number;
  largestUsd: number;
}

export function tapeWindow(events: LiquidationEvent[], days: number, nowMs: number): TapeWindow {
  const rows = events.filter((e) => e.ts > nowMs - days * 86_400_000);
  const sum = (xs: LiquidationEvent[]) => xs.reduce((a, e) => a + e.usd, 0);
  return {
    days,
    events: rows.length,
    usd: sum(rows),
    longsClosedUsd: sum(rows.filter((e) => e.closed === "long")),
    shortsClosedUsd: sum(rows.filter((e) => e.closed === "short")),
    escalations: rows.filter((e) => isEscalation(e.type)).length,
    largestUsd: rows.reduce((a, e) => Math.max(a, e.usd), 0),
  };
}

// ── Liquidation lag ──────────────────────────────────────────────────────────

export interface MarkCandle {
  /** Milliseconds, minute open. */
  time: number;
  markHigh: number;
  markLow: number;
  markClose: number;
}

export interface LagReading {
  ok: boolean;
  reason?: string;
  /** Latest the position can have crossed: the end of the first unhealthy minute. */
  lagMinSec?: number;
  /** Earliest it can have crossed: the start of that minute. */
  lagMaxSec?: number;
  /** How far past the trigger the mark sat in the liquidation's own minute, bps. */
  overshootBps?: number;
}

/**
 * How long a position sat past its trigger before the liquidation landed.
 *
 * Walks back from the liquidation through consecutive minutes that traded through
 * the trigger; the start of that run is when the position became liquidatable.
 * Candles are one minute wide, so this is a bound and not a point: [lagMinSec,
 * lagMaxSec]. An earlier dip that recovered does not count; the position was
 * healthy again in between.
 *
 * Also the validity check on the reconstruction. If the mark never reached the
 * trigger in the liquidation's own minute, then the collateral was wrong, or the
 * account held something else. `tolerance` allows for a mark that printed between
 * candle extremes. That case is rejected rather than reported as a zero.
 */
export function crossingLag(a: {
  candles: MarkCandle[];
  liquidatedAtMs: number;
  trigger: number;
  side: "long" | "short";
  tolerance?: number;
  maxLookbackMinutes?: number;
}): LagReading {
  const tolerance = a.tolerance ?? 0.0025;
  const maxLookback = a.maxLookbackMinutes ?? 24 * 60;
  const byMinute = new Map(a.candles.map((c) => [c.time, c]));
  const unhealthy = (c: MarkCandle, slack = 0): boolean =>
    a.side === "long" ? c.markLow <= a.trigger * (1 + slack) : c.markHigh >= a.trigger * (1 - slack);

  const minute = Math.floor(a.liquidatedAtMs / 60_000) * 60_000;
  const own = byMinute.get(minute);
  if (!own) return { ok: false, reason: "no mark candle for the liquidation's minute" };
  if (!unhealthy(own, tolerance)) return { ok: false, reason: "mark never reached the reconstructed trigger" };

  let start = minute;
  for (let i = 1; i <= maxLookback; i++) {
    const c = byMinute.get(minute - i * 60_000);
    if (!c || !unhealthy(c)) break;
    start = c.time;
    if (i === maxLookback) return { ok: false, reason: "past the trigger for the whole lookback" };
  }

  const extreme = a.side === "long" ? own.markLow : own.markHigh;
  const past = a.side === "long" ? a.trigger - extreme : extreme - a.trigger;
  return {
    ok: true,
    lagMaxSec: Math.max(0, (a.liquidatedAtMs - start) / 1000),
    lagMinSec: Math.max(0, (a.liquidatedAtMs - start) / 1000 - 60),
    overshootBps: (Math.max(0, past) / a.trigger) * 10_000,
  };
}

export function quantile(xs: number[], p: number): number {
  return pick([...xs].sort((a, b) => a - b), p);
}
