#!/usr/bin/env npx tsx
/**
 * Is Phoenix's SOL-PERP still a venue this hedge can live on?
 *
 * `capacity.ts` asks how much the book can hold. This asks whether the book is
 * healthy, on three measures the hedge is exposed to and nothing else watches:
 *
 *   LIQUIDATION LAG    How long positions sit past maintenance before the venue
 *                      closes them. Slow liquidation turns into bad debt, and bad
 *                      debt turns into ADL, which closes profitable positions.
 *                      That is the hedge, in a selloff.
 *   FUNDING BEHAVIOUR  What the short is paid, how persistently, and whether the
 *                      vault would be hedged at all right now.
 *   OI CONCENTRATION   Who is on the other side. A book that is a handful of
 *                      accounts can vanish in a handful of transactions.
 *
 * Pure reads. No keypair and no transactions, safe against mainnet. Works on the
 * public RPC, since the program allows filtered getProgramAccounts; set
 * SOLANA_RPC_URL for anything frequent.
 *
 * WHAT THE VENUE DOES NOT KEEP
 * `/v1/market/{symbol}/stats` serves about an hour of OI whatever you ask for, and
 * position concentration has no history at all. So every run appends a row to
 * data/book_samples.jsonl: those series exist only from when this starts running.
 *
 * HOW LAG IS MEASURED
 * The tape says when a liquidation landed but not when it became due. That has to
 * be reconstructed per position, from the account's own trades and collateral
 * events, as the trigger price `crossingLag` then finds on the 1-minute mark. It
 * is a bound one candle wide, and most of what can go wrong with it (a wrong
 * collateral figure, an unseen position elsewhere) shows up as the mark never
 * reaching the trigger, which rejects the event instead of reporting it.
 *
 * Check the report's equity/notional line before trusting the lag. It is not
 * fitted to anything, so if the reconstruction is right it lands on the venue's
 * maintenance fraction by itself, and if it does not, the lag means nothing.
 * `--watch` measures the same thing directly from the live book, going forward.
 *
 * The API allows about 1.5 requests a second and answers 429 with `retry-after`.
 * Everything here goes through one paced client that honours it.
 *
 *   npx tsx scripts/phoenix/monitor.ts                  # all panels
 *   npx tsx scripts/phoenix/monitor.ts --json
 *   npx tsx scripts/phoenix/monitor.ts --backfill       # walk the tape to inception, ~35 min from empty
 *   npx tsx scripts/phoenix/monitor.ts --lag-sample=200 # reconstruct lag for a sample of events
 *   npx tsx scripts/phoenix/monitor.ts --watch=30       # live: time positions past maintenance
 *   npx tsx scripts/phoenix/monitor.ts --cliff-n=100    # venue risk view for the 100 largest multi-asset accounts
 *   npx tsx scripts/phoenix/monitor.ts --no-record      # do not append to book_samples.jsonl
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { measureVenueCapacity, type VenueCapacity } from "../lib/phoenix.js";
import {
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
  quantile,
  reconcile,
  sideConcentration,
  solPositions,
  tapeWindow,
  TRADER_DISCRIMINATOR_B58,
  triggerPrice,
  type BookPosition,
  type FundingPrint,
  type LiquidationEvent,
  type MarginRead,
  type MarkCandle,
  type TapeFill,
  type TraderRecord,
} from "../lib/phoenix-book.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const API = process.env.PHOENIX_API || "https://perp-api.phoenix.trade";
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const SYMBOL = "SOL";
const PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const SECONDS_PER_YEAR = 31_536_000;

/** What a full vault would short, for sizing it against the book. */
const VAULT_HEDGE_USD = Number(process.env.VAULT_HEDGE_USD ?? "500000");
/** Same envs and defaults as the backtest's break-even and band. Set them together with LEND_APR and STAKE_APY. */
const STD_THRESHOLD = Number(process.env.STD_THRESHOLD ?? "0.0012");
const HYST = Number(process.env.HYST ?? "0.03");
/**
 * The venue moved this from 86,400 to 28,800 some time after 2026-10-13. Nothing
 * public says what that does to the rate, so a move is worth a line either way.
 * APRs here do not depend on it: they annualize off the hourly interval.
 */
const LAST_SEEN_FUNDING_PERIOD_SEC = 28_800;

/**
 * Alert lines. These are judgment calls, not derived values: nothing in the repo
 * or at the venue says what a safe concentration is. Tune them against the series
 * this monitor accumulates.
 */
const LIMITS = {
  /** One owner holding this share of either side. */
  top1Share: 0.25,
  top5Share: 0.6,
  /** Fewer equal-sized holders than this on either side. */
  effectiveHolders: 5,
  /** The launch rule's OI limb. */
  vaultOiShare: 0.15,
  /** Open positions already past maintenance, as a share of OI. */
  pastMaintenanceShare: 0.01,
  /** Share of OI within 5% of its trigger, on one side. */
  cliff5pctShare: 0.1,
  /** p90 of the lag's upper bound. */
  lagP90Sec: 300,
};

const arg = (k: string): string | undefined =>
  process.argv.slice(2).find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
const flag = (k: string): boolean => process.argv.includes(`--${k}`);

const DATA_DIR = arg("data-dir") ?? path.join(__dirname, "data");
const TAPE_FILE = path.join(DATA_DIR, "sol_forced_closes.jsonl");
const TAPE_META = path.join(DATA_DIR, "sol_forced_closes.meta.json");
const LAG_FILE = path.join(DATA_DIR, "sol_liquidation_lag.jsonl");
const SAMPLES_FILE = path.join(DATA_DIR, "book_samples.jsonl");
const WATCH_FILE = path.join(DATA_DIR, "live_lag.jsonl");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const JSON_OUT = flag("json");
const note = (s: string) => { if (!JSON_OUT) console.error(s); };

// ── Clients ──────────────────────────────────────────────────────────────────

const GAP_MS = Number(process.env.PHOENIX_GAP_MS ?? "700");
let nextRequestAt = 0;

/** One pace for every Phoenix call in the process, shared across concurrent callers. */
async function get<T>(route: string): Promise<T> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const wait = nextRequestAt - Date.now();
    nextRequestAt = Math.max(nextRequestAt, Date.now()) + GAP_MS;
    if (wait > 0) await sleep(wait);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45_000);
    try {
      const res = await fetch(`${API}${route}`, { signal: ctl.signal });
      if (res.status === 429 || res.status >= 500) {
        const after = Number(res.headers.get("retry-after")) || 2 ** Math.min(attempt, 4);
        await sleep(after * 1000 + 500);
        continue;
      }
      if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (e: any) {
      if (e?.name !== "AbortError" && !/fetch failed|terminated/.test(String(e?.message))) throw e;
      await sleep(2 ** Math.min(attempt, 4) * 1000);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${route}: gave up after repeated throttling`);
}

/** A refusal from the endpoint, which retrying will not change. */
class RpcRefused extends Error {}

const RPC_TIMEOUT_MS = 120_000;

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), RPC_TIMEOUT_MS);
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: ctl.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep((Number(res.headers.get("retry-after")) || 2 ** attempt) * 1000);
        continue;
      }
      if (!res.ok) throw new RpcRefused(`${method} -> HTTP ${res.status}: set SOLANA_RPC_URL to an endpoint that allows it`);
      // The timeout has to cover the body: the trader scan is tens of megabytes,
      // and a public endpoint that stalls does it mid-transfer, not on connect.
      const body = (await res.json()) as { result?: T; error?: { message: string } };
      if (body.error) throw new RpcRefused(`${method}: ${body.error.message}`);
      return body.result as T;
    } catch (e) {
      if (e instanceof RpcRefused) throw e;
      await sleep(2 ** attempt * 1000);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${method}: gave up after repeated failures`);
}

// ── Market ───────────────────────────────────────────────────────────────────

interface MarketRead {
  assetId: number;
  baseLotsDecimals: number;
  mark: number;
  spot: number;
  oiSol: number;
  slot: number;
  maxLeverage: number;
  /** Maintenance as a fraction of notional: half of 1/leverage at the top tier today. */
  maintenanceFraction: number;
  cumulativeFunding: number;
  intervalSec: number;
  periodSec: number;
  currentRate: number;
  /** The cap is fixed in lots per lot, so as a percentage it moves with the price. */
  capRate: number;
}

async function readMarket(): Promise<MarketRead> {
  const { slot, market: m } = await get<{ slot: number; market: any }>(`/v1/view/market/${SYMBOL}`);
  const maxLeverage = m.leverageTiers[0].maxLeverage;
  const scale = 10 ** m.units.baseLotsDecimals;
  return {
    assetId: m.assetId,
    baseLotsDecimals: m.units.baseLotsDecimals,
    mark: m.markPrice.price,
    spot: m.spotPrice.price,
    oiSol: Number(m.openInterest.ui),
    slot,
    maxLeverage,
    maintenanceFraction: (m.riskFactors.maintenance / 10_000) / maxLeverage,
    cumulativeFunding: m.cumulativeFundingRate,
    intervalSec: m.fundingIntervalSeconds,
    periodSec: m.fundingPeriodSeconds,
    currentRate: m.currentFundingRatePercentage / 100,
    capRate: m.maxFundingRatePerInterval / (m.markPrice.price * (1e6 / scale)),
  };
}

// ── The book ─────────────────────────────────────────────────────────────────

/** Two entries covers all but a few hundred of ~69k accounts; those get re-read in full. It keeps the scan near 25 MB. */
const SLICE_ENTRIES = 2;
const SLICE_OFFSET = 24;

interface BookRead {
  market: MarketRead;
  traders: TraderRecord[];
  positions: BookPosition[];
  hotTraders: number;
  stalePdaPositions: number;
  reconciliation: ReturnType<typeof reconcile>;
}

let arenaKeys: { index: string; buffer: string } | undefined;
async function loadArenaKeys(): Promise<{ index: string; buffer: string }> {
  if (arenaKeys) return arenaKeys;
  const snap = await get<{ exchange: { globalTraderIndex: string[]; activeTraderBuffer: string[] } }>(
    "/v1/view/exchange/snapshot",
  );
  const { globalTraderIndex: gti, activeTraderBuffer: atb } = snap.exchange;
  // A second arena would mean trader ids span accounts, which this does not model.
  if (gti.length !== 1 || atb.length !== 1) {
    throw new Error(`expected one trader index and one position buffer, got ${gti.length} and ${atb.length}`);
  }
  arenaKeys = { index: gti[0], buffer: atb[0] };
  return arenaKeys;
}

async function readBookOnce(): Promise<BookRead> {
  const keys = await loadArenaKeys();
  type Account = { data: [string, string] };
  const arenas = await rpc<{ value: Array<Account | null> }>("getMultipleAccounts", [
    [keys.index, keys.buffer],
    { encoding: "base64", commitment: "confirmed" },
  ]);
  if (!arenas.value[0] || !arenas.value[1]) throw new Error("trader index or position buffer not found");
  const hot = decodeHotTraders(
    Buffer.from(arenas.value[0].data[0], "base64"),
    Buffer.from(arenas.value[1].data[0], "base64"),
  );

  const accounts = await rpc<Array<{ pubkey: string; account: Account }>>("getProgramAccounts", [
    PROGRAM,
    {
      encoding: "base64",
      commitment: "confirmed",
      dataSlice: { offset: SLICE_OFFSET, length: 240 + 40 * SLICE_ENTRIES - SLICE_OFFSET },
      filters: [{ memcmp: { offset: 0, bytes: TRADER_DISCRIMINATOR_B58 } }],
    },
  ]);
  const cold = accounts.map((a) => decodeTrader(a.pubkey, Buffer.from(a.account.data[0], "base64"), SLICE_OFFSET));

  // A hot trader's PDA is stale, so only cold accounts are worth re-reading.
  const truncated = cold.filter((t) => t.declaredLen > t.entries.length && !hot.has(t.key));
  const full = new Map<string, TraderRecord>();
  for (let i = 0; i < truncated.length; i += 100) {
    const batch = truncated.slice(i, i + 100);
    const res = await rpc<{ value: Array<Account | null> }>("getMultipleAccounts", [
      batch.map((t) => t.key),
      { encoding: "base64", commitment: "confirmed" },
    ]);
    batch.forEach((t, j) => {
      const a = res.value[j];
      if (a) full.set(t.key, decodeTrader(t.key, Buffer.from(a.data[0], "base64")));
    });
  }

  const market = await readMarket();
  const merged = mergeHotTraders(cold.map((t) => full.get(t.key) ?? t), hot);
  const positions = solPositions(merged, market);
  const stalePdaPositions = cold.filter(
    (t) => hot.has(t.key) && t.entries.some((e) => e.assetKey === market.assetId && e.baseLots !== 0n),
  ).length;
  return {
    market,
    traders: merged,
    positions,
    hotTraders: hot.size,
    stalePdaPositions,
    reconciliation: reconcile(positions, market.oiSol),
  };
}

/** The reads are a few slots apart, so a trader activating in between can break one. Retry before believing it. */
async function readBook(): Promise<BookRead> {
  let last: BookRead | undefined;
  for (let i = 0; i < 4; i++) {
    last = await readBookOnce();
    if (last.reconciliation.ok) return last;
    await sleep(2000);
  }
  return last!;
}

// ── Margin cliff ─────────────────────────────────────────────────────────────

interface Risk {
  position: BookPosition;
  distance: number | null;
  liquidatable: boolean;
  source: "chain" | "venue" | "unknown";
}

/**
 * Distance to liquidation for every position we can price. Accounts holding only
 * this position are exact from chain data. Anything else asks the venue, largest
 * first, up to `venueLookups`, since that is what fits in the rate limit.
 */
async function assessRisk(book: BookRead, venueLookups: number): Promise<Risk[]> {
  const out: Risk[] = [];
  const multi: BookPosition[] = [];
  for (const position of book.positions) {
    const m: MarginRead | null = localMargin(position, book.market);
    if (m) out.push({ position, distance: m.distance, liquidatable: m.liquidatable, source: "chain" });
    else multi.push(position);
  }
  multi.sort((a, b) => b.notionalUsd - a.notionalUsd);
  for (const [i, position] of multi.entries()) {
    if (i >= venueLookups) {
      out.push({ position, distance: null, liquidatable: false, source: "unknown" });
      continue;
    }
    try {
      const v = await get<any>(`/v1/view/trader/${position.trader}`);
      const sol = (v.positions ?? []).find((p: any) => p.symbol === SYMBOL);
      const price = Number(sol?.liquidationPrice?.ui ?? -1);
      const { mark } = book.market;
      out.push({
        position,
        distance: price > 0 ? (position.size > 0 ? mark - price : price - mark) / mark : null,
        liquidatable: /liquidatable|highRisk/i.test(String(v.riskTier)),
        source: "venue",
      });
    } catch {
      out.push({ position, distance: null, liquidatable: false, source: "unknown" });
    }
  }
  return out;
}

const CLIFF_BANDS: Array<[string, number, number]> = [
  ["past trigger", -Infinity, 0],
  ["0-2%", 0, 0.02],
  ["2-5%", 0.02, 0.05],
  ["5-10%", 0.05, 0.1],
  ["10-20%", 0.1, 0.2],
  [">20%", 0.2, Infinity],
];

function cliffTable(risks: Risk[], side: "long" | "short"): Array<{ band: string; sol: number; share: number; n: number }> {
  const rows = risks.filter((r) => (side === "long" ? r.position.size > 0 : r.position.size < 0));
  const total = rows.reduce((a, r) => a + Math.abs(r.position.size), 0);
  const line = (band: string, xs: Risk[]) => {
    const sol = xs.reduce((a, r) => a + Math.abs(r.position.size), 0);
    return { band, sol, share: total ? sol / total : 0, n: xs.length };
  };
  return [
    ...CLIFF_BANDS.map(([band, lo, hi]) =>
      line(band, rows.filter((r) => r.distance !== null && r.distance >= lo && r.distance < hi))),
    line("no trigger", rows.filter((r) => r.distance === null && r.source !== "unknown")),
    line("not assessed", rows.filter((r) => r.source === "unknown")),
  ];
}

// ── Funding ──────────────────────────────────────────────────────────────────

async function fetchFunding(): Promise<FundingPrint[]> {
  const seen = new Map<number, number>();
  let end = Math.floor(Date.now() / 1000);
  for (let page = 0; page < 20; page++) {
    const start = end - 365 * 86_400;
    const res = await get<{ rates: Array<{ timestamp: number | string; fundingRatePercentage: string }> }>(
      `/v1/funding/${SYMBOL}/rates?startTime=${start * 1000}&endTime=${end * 1000}&limit=10000`,
    );
    if (!res.rates?.length) break;
    let oldest = end;
    for (const r of res.rates) {
      const ts = typeof r.timestamp === "string" ? Math.floor(Date.parse(r.timestamp) / 1000) : r.timestamp;
      seen.set(ts, parseFloat(r.fundingRatePercentage) / 100);
      oldest = Math.min(oldest, ts);
    }
    if (res.rates.length < 10_000) break;
    end = oldest - 1;
  }
  return [...seen.entries()].map(([ts, rate]) => ({ ts, rate })).sort((a, b) => a.ts - b.ts);
}

// ── The tape ─────────────────────────────────────────────────────────────────

interface TapeMeta {
  /** Everything from `oldestMs` to `newestMs` has been walked. */
  newestMs: number;
  oldestMs: number;
  reachedInception: boolean;
}

function readTape(): TapeFill[] {
  if (!fs.existsSync(TAPE_FILE)) return [];
  return fs.readFileSync(TAPE_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TapeFill);
}

function readTapeMeta(): TapeMeta | null {
  return fs.existsSync(TAPE_META) ? (JSON.parse(fs.readFileSync(TAPE_META, "utf8")) as TapeMeta) : null;
}

interface RawFill {
  baseQty: string;
  quoteQty: string;
  price: string;
  timestamp: string;
  transactionSignature: string;
  instructionType: string;
}

function toTapeFill(f: RawFill): TapeFill {
  return {
    ts: Date.parse(f.timestamp),
    signature: f.transactionSignature,
    base: Number(f.baseQty),
    quote: Number(f.quoteQty),
    price: Number(f.price),
    type: f.instructionType,
  };
}

/**
 * Bring the tape up to now, and with `toInception` walk it back to the first
 * fill. The endpoint pages newest-first and has no filter, so this reads every
 * fill to keep the few that matter. Timestamps are whole seconds, so the seam
 * re-reads a second and drops what it already has, by exact content.
 */
async function updateTape(toInception: boolean): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const meta = readTapeMeta();
  const known = new Set(readTape().map((f) => JSON.stringify(f)));
  const fresh: TapeFill[] = [];
  const add = (f: RawFill) => {
    if (!isForcedClose(f.instructionType)) return;
    const row = toTapeFill(f);
    const k = JSON.stringify(row);
    if (!known.has(k)) { known.add(k); fresh.push(row); }
  };
  const flush = () => {
    if (fresh.length) fs.appendFileSync(TAPE_FILE, fresh.splice(0).map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const walk = async (startMs: number | undefined, endMs: number | undefined): Promise<number | null> => {
    let cursor: string | null = null;
    let oldest: number | null = null;
    for (let pages = 0; ; pages++) {
      const q = new URLSearchParams({ limit: "1000" });
      if (startMs !== undefined) q.set("startTime", String(startMs));
      if (endMs !== undefined) q.set("endTime", String(endMs));
      if (cursor) q.set("cursor", cursor);
      const res = await get<{ data: RawFill[]; nextCursor: string | null; hasMore: boolean }>(`/v1/trades/${SYMBOL}/fills?${q}`);
      res.data.forEach(add);
      if (res.data.length) oldest = Date.parse(res.data[res.data.length - 1].timestamp);
      flush();
      if (pages % 50 === 49) note(`  tape: ${pages + 1} pages, back to ${new Date(oldest!).toISOString()}`);
      if (!res.hasMore || !res.nextCursor) return oldest;
      cursor = res.nextCursor;
    }
  };

  const now = Date.now();
  if (meta) {
    await walk(meta.newestMs, now);
    meta.newestMs = now;
    if (toInception && !meta.reachedInception) {
      const oldest = await walk(undefined, meta.oldestMs);
      meta.oldestMs = oldest ?? meta.oldestMs;
      meta.reachedInception = true;
    }
    fs.writeFileSync(TAPE_META, JSON.stringify(meta, null, 2));
    return;
  }
  // No tape yet: walk only the recent window unless a full backfill was asked for.
  const start = toInception ? undefined : now - 30 * 86_400_000;
  const oldest = await walk(start, now);
  fs.writeFileSync(TAPE_META, JSON.stringify({
    newestMs: now,
    oldestMs: oldest ?? now,
    reachedInception: toInception,
  } satisfies TapeMeta, null, 2));
}

// ── Lag reconstruction ───────────────────────────────────────────────────────

interface LagRow {
  signature: string;
  sampledTs: number;
  liquidatedAt: number;
  trader?: string;
  subaccount?: number;
  liquidator?: string;
  side?: "long" | "short";
  sizeSol?: number;
  usd?: number;
  /** Where the equity came from: the post-close sweep, or the rolled-forward ledger. */
  anchor?: "sweep" | "ledger";
  /** Position state immediately before the first liquidation of the sequence. */
  size?: number;
  quoteUsd?: number;
  collateralUsd?: number;
  fundingPnlUsd?: number;
  markAtLiquidation?: number;
  /** Equity / notional at the liquidation mark: at most the maintenance fraction then in force. */
  impliedMargin?: number;
  fillPrice?: number;
  candles?: Array<[number, number, number]>;
  skipped?: string;
}

/** Fills closer than this, for one trader, are one liquidation being worked in pieces. */
const SEQUENCE_GAP_MS = 15 * 60_000;
const LOOKBACK_MIN = 240;
/** The sweep lands this soon after the close. Measured at 11-19 slots. */
const SWEEP_SLOTS = 120;
/** A deposit this close before the open funded it: about 10 minutes. */
const FUNDED_AT_OPEN_SLOTS = 1500;

interface TraderFill {
  marketSymbol: string;
  signature: string;
  timestamp: string;
  slot: number;
  slotIndex: number;
  eventIndex: number;
  traderPdaIndex: number;
  subaccountIndex: number;
  instructionType: string;
  tradeType: string;
  baseLotsBefore: string;
  baseLotsAfter: string;
  virtualQuoteLotsBefore: string;
  price: string;
  realizedPnl: string;
  fees: string;
}

interface CollateralEvent {
  slot: number;
  slotIndex: number;
  eventIndex: number;
  traderPdaIndex: number;
  traderSubaccountIndex: number;
  eventType: string;
  /** USDC lots. A transfer is negative out of the account it is recorded on. */
  amount: number;
  collateralAfter: number;
}

type Order = { slot: number; slotIndex: number; eventIndex: number };
const after = (a: Order, b: Order): boolean =>
  a.slot !== b.slot ? a.slot > b.slot
  : a.slotIndex !== b.slotIndex ? a.slotIndex > b.slotIndex
  : a.eventIndex > b.eventIndex;

interface Liquidatee {
  trader: string;
  authority: string;
  pdaIndex: number;
  subaccount: number;
  /** The cross account of this owner and PDA. An isolated subaccount's trades are only served through it. */
  parent: string;
  liquidator: string;
}

async function liquidateeOf(signature: string): Promise<Liquidatee | null> {
  const tx = await rpc<any>("getTransaction", [
    signature,
    { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
  ]);
  if (!tx) return null;
  const loaded = tx.meta?.loadedAddresses ?? {};
  const keys: string[] = [...tx.transaction.message.accountKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
  // Instruction accounts: program, log authority, global config, liquidator, then the liquidatee PDA.
  const ix = tx.transaction.message.instructions.find(
    (i: any) => keys[i.programIdIndex] === PROGRAM && i.accounts.length >= 6,
  );
  if (!ix) return null;

  const trader = keys[ix.accounts[4]];
  // Authority at 56, PDA index at 154, subaccount at 155.
  const info = await rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [
    trader,
    { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 56, length: 100 } },
  ]);
  if (!info.value) return null;
  const d = Buffer.from(info.value.data[0], "base64");
  const authority = new PublicKey(d.subarray(0, 32));
  const pdaIndex = d.readUInt8(98);
  const [parent] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), authority.toBuffer(), Buffer.from([pdaIndex, 0])],
    new PublicKey(PROGRAM),
  );
  return {
    trader,
    authority: authority.toBase58(),
    pdaIndex,
    subaccount: d.readUInt8(99),
    parent: parent.toBase58(),
    liquidator: keys[ix.accounts[3]],
  };
}

/** What an isolated account sent back to its parent right after going flat, in USDC lots. */
async function findSweep(parent: string, closedAtSlot: number): Promise<number | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 6; page++) {
    const q = new URLSearchParams({ limit: "100" });
    if (cursor) q.set("cursor", cursor);
    const res = await get<{ data: CollateralEvent[]; nextCursor: string | null; hasMore: boolean }>(
      `/v1/traders/${parent}/collateral-history?${q}`,
    );
    const inWindow = res.data.filter((c) =>
      c.eventType === "transfer" && c.amount > 0 && c.slot >= closedAtSlot && c.slot <= closedAtSlot + SWEEP_SLOTS);
    // Newest first, so the last match is the one closest to the close.
    if (inWindow.length) return inWindow[inWindow.length - 1].amount;
    if (!res.hasMore || !res.nextCursor || res.data.some((c) => c.slot < closedAtSlot)) return null;
    cursor = res.nextCursor;
  }
  return null;
}

/** Newest-first history for one subaccount, read a page at a time as the reconstruction needs it. */
class TradePager {
  rows: TraderFill[] = [];
  done = false;
  pages = 0;
  private cursor: string | null = null;
  constructor(private who: Liquidatee, private maxPages = 8) {}

  async more(): Promise<boolean> {
    if (this.done) return false;
    if (this.pages >= this.maxPages) { this.done = true; return false; }
    const q = new URLSearchParams({ limit: "100" });
    if (this.cursor) q.set("cursor", this.cursor);
    const res = await get<{ data: TraderFill[]; nextCursor: string | null; hasMore: boolean }>(
      `/v1/traders/${this.who.parent}/trades_v2?${q}`,
    );
    this.pages++;
    this.rows.push(...res.data.filter(
      (t) => t.subaccountIndex === this.who.subaccount && t.traderPdaIndex === this.who.pdaIndex,
    ));
    this.cursor = res.nextCursor;
    if (!res.hasMore || !res.nextCursor) this.done = true;
    return true;
  }
}

async function reconstruct(event: LiquidationEvent, prints: FundingPrint[]): Promise<LagRow> {
  const row: LagRow = { signature: event.signature, sampledTs: event.ts, liquidatedAt: event.ts };
  const who = await liquidateeOf(event.signature);
  if (!who) return { ...row, skipped: "transaction not found" };
  row.trader = who.trader;
  row.subaccount = who.subaccount;
  row.liquidator = who.liquidator;

  const pager = new TradePager(who);
  const isSol = (t: TraderFill) => t.marketSymbol === SYMBOL;
  let hit: TraderFill | undefined;
  while (!hit && (await pager.more())) hit = pager.rows.find((t) => t.signature === event.signature && isSol(t));
  if (!hit) return { ...row, skipped: "fill not in the trader's recent history" };

  // Walk to the head of the sequence: the first liquidation is when it became due.
  const isLiq = (t: TraderFill) => t.tradeType === "liquidation" || /liquidat/i.test(t.instructionType);
  const headOf = (from: TraderFill): TraderFill => {
    const mine = pager.rows.filter(isSol);
    let head = from;
    for (let i = mine.indexOf(from) + 1; i < mine.length; i++) {
      const t = mine[i];
      if (Date.parse(head.timestamp) - Date.parse(t.timestamp) > SEQUENCE_GAP_MS) break;
      if (isLiq(t)) head = t;
    }
    return head;
  };
  // The history must reach past the sequence for the head to be trustworthy.
  let first = headOf(hit);
  while (Date.parse(first.timestamp) - Date.parse(pager.rows[pager.rows.length - 1].timestamp) <= SEQUENCE_GAP_MS && (await pager.more())) {
    first = headOf(hit);
  }

  const size = Number(first.baseLotsBefore);
  if (!size) return { ...row, skipped: "position was already flat" };
  row.liquidatedAt = Date.parse(first.timestamp);
  row.size = size;
  row.quoteUsd = Number(first.virtualQuoteLotsBefore);
  row.side = size > 0 ? "long" : "short";
  row.sizeSol = Math.abs(size);
  row.usd = Math.abs(size) * Number(first.price);
  row.fillPrice = Number(first.price);

  // Best anchor, when it exists. See `equityFromSweep`.
  const mine = pager.rows.filter(isSol);
  const headAt = mine.indexOf(first);
  let endAt = headAt;
  while (endAt > 0 && Number(mine[endAt].baseLotsAfter) !== 0) endAt--;
  const sequence = mine.slice(endAt, headAt + 1);
  const sweep = who.subaccount > 0 && Number(mine[endAt].baseLotsAfter) === 0 && sequence.every(isLiq)
    ? await findSweep(who.parent, mine[endAt].slot)
    : null;

  if (sweep !== null) {
    const recovered = equityFromSweep(
      sequence.map((t) => ({
        before: Number(t.baseLotsBefore),
        after: Number(t.baseLotsAfter),
        price: Number(t.price),
        fees: Number(t.fees),
      })),
      sweep / 1e6,
    );
    row.anchor = "sweep";
    row.collateralUsd = recovered.collateralUsd;
    row.quoteUsd = recovered.quoteUsd;
    row.fundingPnlUsd = recovered.fundingPnlUsd;
  } else {
    // Otherwise the last ledger event before the liquidation, rolled forward by
    // what traded since. A cross account's history is complete. An isolated
    // subaccount's is not: it is mostly funded by transfers that only the parent
    // records, so a deposit is only believed if it funded this position.
    const route = who.subaccount === 0
      ? `/v1/traders/${who.parent}/collateral-history`
      : `/v1/users/${who.authority}/collateral-history`;
    let anchor: CollateralEvent | undefined;
    let cursor: string | null = null;
    for (let page = 0; page < 6 && !anchor; page++) {
      const q = new URLSearchParams({ limit: "100" });
      if (cursor) q.set("cursor", cursor);
      const res = await get<{ data: CollateralEvent[]; nextCursor: string | null; hasMore: boolean }>(`${route}?${q}`);
      anchor = res.data.find((c) =>
        c.traderSubaccountIndex === who.subaccount && c.traderPdaIndex === who.pdaIndex && after(first, c));
      if (!res.hasMore || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    if (!anchor) return { ...row, skipped: "no collateral event before the liquidation" };

    while (!pager.done && after(pager.rows[pager.rows.length - 1], anchor)) await pager.more();
    if (after(pager.rows[pager.rows.length - 1], anchor) && pager.pages >= 8) {
      return { ...row, skipped: "too active to reconstruct" };
    }

    const earlier = pager.rows.filter((t) => after(first, t));
    const open = earlier.find((t) => isSol(t) && Number(t.baseLotsBefore) === 0);
    if (who.subaccount > 0 && (!open || anchor.slot < open.slot - FUNDED_AT_OPEN_SLOTS)) {
      return { ...row, skipped: "isolated position with no attributable funding" };
    }
    // Anything else open in the account changes the margin arithmetic.
    const latestBySymbol = new Map<string, TraderFill>();
    for (const t of earlier) if (!latestBySymbol.has(t.marketSymbol)) latestBySymbol.set(t.marketSymbol, t);
    for (const [sym, t] of latestBySymbol) {
      if (sym !== SYMBOL && Number(t.baseLotsAfter) !== 0) return { ...row, skipped: "another market was open" };
    }
    row.anchor = "ledger";
    row.collateralUsd = anchor.collateralAfter / 1e6
      + earlier.filter((t) => after(t, anchor!)).reduce((a, t) => a + Number(t.realizedPnl) - Number(t.fees), 0);

    // Funding over the holding period, from the hourly prints, on the average of
    // entry and exit value. The account's own funding ledger would be exact but
    // costs a request per event; this is a small term except on very long holds.
    const fromSec = (open ? Date.parse(open.timestamp) : row.liquidatedAt - 86_400_000) / 1000;
    const toSec = row.liquidatedAt / 1000;
    const rateSum = prints.filter((p) => p.ts > fromSec && p.ts <= toSec).reduce((a, p) => a + p.rate, 0);
    const avgNotional = (Math.abs(row.quoteUsd) + row.usd) / 2;
    row.fundingPnlUsd = -Math.sign(size) * avgNotional * rateSum;
  }

  const startMs = row.liquidatedAt - LOOKBACK_MIN * 60_000;
  const candles = await get<Array<{ time: number; markHigh: number; markLow: number; markClose: number }>>(
    `/v1/candles/${SYMBOL}?timeframe=1m&startTime=${startMs}&endTime=${row.liquidatedAt + 60_000}&limit=${LOOKBACK_MIN + 2}`,
  );
  row.candles = candles.map((c) => [c.time / 60_000, c.markLow, c.markHigh]);
  const minute = Math.floor(row.liquidatedAt / 60_000);
  const own = candles.find((c) => c.time / 60_000 === minute);
  if (own) {
    row.markAtLiquidation = own.markClose;
    const equity = row.collateralUsd + row.quoteUsd + row.fundingPnlUsd + size * own.markClose;
    row.impliedMargin = equity / (Math.abs(size) * own.markClose);
  }
  return row;
}

/**
 * Which events to reconstruct. The largest ones matter most, the recent ones say
 * how the venue behaves now, and a random draw keeps the rest honest. Deterministic,
 * so a rerun extends the same sample.
 */
function sampleEvents(events: LiquidationEvent[], n: number, nowMs: number): LiquidationEvent[] {
  let state = 12345;
  const rand = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const shuffled = (xs: LiquidationEvent[]) => xs
    .map((e) => [rand(), e] as const).sort((a, b) => a[0] - b[0]).map(([, e]) => e);
  const chosen = new Map<string, LiquidationEvent>();
  const take = (xs: LiquidationEvent[], k: number) => { for (const e of xs.slice(0, k)) chosen.set(e.signature, e); };
  take([...events].sort((a, b) => b.usd - a.usd), Math.ceil(n * 0.3));
  take(shuffled(events.filter((e) => e.ts > nowMs - 30 * 86_400_000)), Math.ceil(n * 0.35));
  take(shuffled(events), n - chosen.size);
  return [...chosen.values()];
}

/** Maintenance in force on a date. `--maintenance-from=2026-03-01:0.02,...` overrides today's single value. */
function maintenanceAt(ms: number, current: number): number {
  const spec = arg("maintenance-from") ?? process.env.PHOENIX_MAINTENANCE_HISTORY;
  if (!spec) return current;
  const steps = spec.split(",").map((s) => s.split(":")).map(([d, r]) => [Date.parse(d), Number(r)] as const)
    .sort((a, b) => a[0] - b[0]);
  let r = steps[0]?.[1] ?? current;
  for (const [from, value] of steps) if (ms >= from) r = value;
  return r;
}

interface LagReport {
  sampled: number;
  valid: number;
  rejected: Record<string, number>;
  medianMaxSec: number;
  p90MaxSec: number;
  maxMaxSec: number;
  medianMinSec: number;
  p90MinSec: number;
  bands: Array<{ band: string; n: number }>;
  anchors: { sweep: number; ledger: number };
  /** Closed with equity below zero at the exit: the loss the venue had to absorb. */
  underwater: { n: number; deficitUsd: number };
  impliedMarginMedian: number;
  impliedMarginP10: number;
  impliedMarginP90: number;
  overshootMedianBps: number;
  overshootP90Bps: number;
  fillSlippageMedianBps: number;
  fillSlippageP90Bps: number;
  liquidators: Array<{ key: string; n: number }>;
  byPeriod: Array<{ period: string; n: number; medianMaxSec: number; p90MaxSec: number; maxImpliedMargin: number }>;
  largest: Array<{ when: string; usd: number; side: string; lagMaxSec: number; overshootBps: number }>;
}

function lagReport(rows: LagRow[], currentMaintenance: number): LagReport {
  const rejected: Record<string, number> = {};
  const reject = (why: string) => { rejected[why] = (rejected[why] ?? 0) + 1; };
  type Good = LagRow & { lagMaxSec: number; lagMinSec: number; overshootBps: number; slippageBps: number };
  const good: Good[] = [];
  const seen = new Set<string>();

  for (const r of rows) {
    if (r.skipped) { reject(r.skipped); continue; }
    // Two sampled fills from one sequence resolve to the same head; count it once.
    const id = `${r.trader}:${r.liquidatedAt}`;
    if (seen.has(id)) { reject("same sequence as another sampled event"); continue; }
    seen.add(id);
    const trigger = triggerPrice({
      size: r.size!, quoteUsd: r.quoteUsd!, collateralUsd: r.collateralUsd!,
      fundingPnlUsd: r.fundingPnlUsd, maintenanceFraction: maintenanceAt(r.liquidatedAt, currentMaintenance),
    });
    if (trigger === null) { reject("no trigger price for the reconstructed state"); continue; }
    const candles: MarkCandle[] = (r.candles ?? []).map(([min, markLow, markHigh]) => ({
      time: min * 60_000, markLow, markHigh, markClose: markLow,
    }));
    const lag = crossingLag({
      candles, liquidatedAtMs: r.liquidatedAt, trigger, side: r.side!, maxLookbackMinutes: LOOKBACK_MIN,
    });
    if (!lag.ok) { reject(lag.reason!); continue; }
    const mark = r.markAtLiquidation ?? trigger;
    const adverse = r.side === "long" ? (mark - r.fillPrice!) / mark : (r.fillPrice! - mark) / mark;
    good.push({
      ...r,
      lagMaxSec: lag.lagMaxSec!,
      lagMinSec: lag.lagMinSec!,
      overshootBps: lag.overshootBps!,
      slippageBps: adverse * 10_000,
    });
  }

  const maxes = good.map((g) => g.lagMaxSec);
  const margins = good.map((g) => g.impliedMargin).filter((m): m is number => m !== undefined);
  const underwater = good.filter((g) => (g.impliedMargin ?? 0) < 0);
  const liquidators = new Map<string, number>();
  for (const r of rows) if (r.liquidator) liquidators.set(r.liquidator, (liquidators.get(r.liquidator) ?? 0) + 1);

  const periods = new Map<string, Good[]>();
  for (const g of good) {
    const p = new Date(g.liquidatedAt).toISOString().slice(0, 7);
    (periods.get(p) ?? periods.set(p, []).get(p)!).push(g);
  }
  const band = (band: string, lo: number, hi: number) => ({
    band, n: good.filter((g) => g.lagMaxSec >= lo && g.lagMaxSec < hi).length,
  });

  return {
    sampled: rows.length,
    valid: good.length,
    rejected,
    medianMaxSec: quantile(maxes, 0.5),
    p90MaxSec: quantile(maxes, 0.9),
    maxMaxSec: maxes.length ? Math.max(...maxes) : 0,
    medianMinSec: quantile(good.map((g) => g.lagMinSec), 0.5),
    p90MinSec: quantile(good.map((g) => g.lagMinSec), 0.9),
    bands: [
      band("under 1 min", 0, 60), band("1-2 min", 60, 120), band("2-5 min", 120, 300),
      band("5-15 min", 300, 900), band("15-60 min", 900, 3600), band("over 1 h", 3600, Infinity),
    ],
    anchors: { sweep: good.filter((g) => g.anchor === "sweep").length, ledger: good.filter((g) => g.anchor === "ledger").length },
    underwater: {
      n: underwater.length,
      deficitUsd: underwater.reduce((a, g) => a + -(g.impliedMargin! * Math.abs(g.size!) * g.markAtLiquidation!), 0),
    },
    impliedMarginMedian: quantile(margins, 0.5),
    impliedMarginP10: quantile(margins, 0.1),
    impliedMarginP90: quantile(margins, 0.9),
    overshootMedianBps: quantile(good.map((g) => g.overshootBps), 0.5),
    overshootP90Bps: quantile(good.map((g) => g.overshootBps), 0.9),
    fillSlippageMedianBps: quantile(good.map((g) => g.slippageBps), 0.5),
    fillSlippageP90Bps: quantile(good.map((g) => g.slippageBps), 0.9),
    liquidators: [...liquidators.entries()].map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n),
    byPeriod: [...periods.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([period, xs]) => ({
      period,
      n: xs.length,
      medianMaxSec: quantile(xs.map((x) => x.lagMaxSec), 0.5),
      p90MaxSec: quantile(xs.map((x) => x.lagMaxSec), 0.9),
      maxImpliedMargin: Math.max(...xs.map((x) => x.impliedMargin ?? -Infinity)),
    })),
    largest: [...good].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0)).slice(0, 8).map((g) => ({
      when: new Date(g.liquidatedAt).toISOString().slice(0, 16),
      usd: g.usd ?? 0,
      side: g.side ?? "?",
      lagMaxSec: g.lagMaxSec,
      overshootBps: g.overshootBps,
    })),
  };
}

function readLagRows(): LagRow[] {
  if (!fs.existsSync(LAG_FILE)) return [];
  return fs.readFileSync(LAG_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LagRow);
}

async function extendLagSample(n: number, events: LiquidationEvent[], prints: FundingPrint[]): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const done = new Set(readLagRows().map((r) => r.signature));
  const todo = sampleEvents(events, n, Date.now()).filter((e) => !done.has(e.signature));
  note(`  lag: reconstructing ${todo.length} events (${done.size} already done)`);
  for (const [i, e] of todo.entries()) {
    let row: LagRow;
    try {
      row = await reconstruct(e, prints);
    } catch (err: any) {
      row = { signature: e.signature, sampledTs: e.ts, liquidatedAt: e.ts, skipped: `error: ${String(err?.message).slice(0, 80)}` };
    }
    fs.appendFileSync(LAG_FILE, JSON.stringify(row) + "\n");
    if (i % 25 === 24) note(`  lag: ${i + 1}/${todo.length}`);
  }
}

// ── Watch: the same lag, measured directly ───────────────────────────────────

/**
 * Poll the book and time every position from first seen past maintenance to the
 * position shrinking. Only single-position accounts, which are exact from chain
 * data. The reading is good to one poll interval. A position that recovers on its
 * own is logged as `recovered`, not as a liquidation.
 */
async function watch(intervalSec: number): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const open = new Map<string, { since: number; size: number; usd: number; side: string }>();
  note(`watching every ${intervalSec}s, logging to ${WATCH_FILE}. Ctrl-C to stop.`);
  const tick = async () => {
    const book = await readBook();
    const now = Date.now();
    if (!book.reconciliation.ok) {
      note(`${new Date(now).toISOString()}  book did not reconcile this tick; skipping`);
      return;
    }
    const current = new Map<string, { size: number; usd: number; past: boolean }>();
    for (const p of book.positions) {
      const m = localMargin(p, book.market);
      if (m) current.set(p.trader, { size: p.size, usd: p.notionalUsd, past: m.liquidatable });
    }
    for (const [key, o] of open) {
      const c = current.get(key);
      const shrank = !c || Math.abs(c.size) < Math.abs(o.size) - 1e-9;
      if (!shrank && c!.past) continue;
      const row = {
        trader: key,
        side: o.side,
        usd: o.usd,
        firstSeenPast: new Date(o.since).toISOString(),
        endedAt: new Date(now).toISOString(),
        dwellSec: (now - o.since) / 1000,
        resolution: intervalSec,
        outcome: shrank ? "closed" : "recovered",
      };
      fs.appendFileSync(WATCH_FILE, JSON.stringify(row) + "\n");
      note(`${row.endedAt}  ${row.outcome}  ${key.slice(0, 8)} $${Math.round(o.usd)} after ~${Math.round(row.dwellSec)}s`);
      open.delete(key);
    }
    for (const [key, c] of current) {
      if (c.past && !open.has(key)) open.set(key, { since: now, size: c.size, usd: c.usd, side: c.size > 0 ? "long" : "short" });
    }
    const pastUsd = [...open.values()].reduce((a, o) => a + o.usd, 0);
    note(`${new Date(now).toISOString()}  mark $${book.market.mark.toFixed(2)}  OI ${Math.round(book.market.oiSol)} SOL  past maintenance: ${open.size} ($${Math.round(pastUsd)})`);
  };
  const stopAfter = Number(arg("watch-for") ?? "0");
  const started = Date.now();
  for (;;) {
    await tick().catch((e) => note(`tick failed: ${e?.message ?? e}`));
    if (stopAfter && Date.now() - started > stopAfter * 1000) return;
    await sleep(intervalSec * 1000);
  }
}

// ── Report ───────────────────────────────────────────────────────────────────

const usd = (x: number): string =>
  Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : Math.abs(x) >= 1e3 ? `$${(x / 1e3).toFixed(0)}k` : `$${x.toFixed(0)}`;
const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const mins = (s: number): string => (s < 90 ? `${Math.round(s)}s` : `${(s / 60).toFixed(1)}m`);
const short = (k: string): string => `${k.slice(0, 4)}…${k.slice(-4)}`;
const head = (s: string) => console.log(`\n${s}\n${"─".repeat(72)}`);

interface Alert { severity: "warn" | "page"; message: string }

async function main(): Promise<void> {
  if (arg("watch")) {
    await watch(Number(arg("watch")));
    return;
  }

  const venueLookups = Number(arg("cliff-n") ?? "40");
  note("reading the book…");
  const book = await readBook();
  const { market, positions, reconciliation: rec } = book;
  const nowMs = Date.now();
  const nowSec = nowMs / 1000;
  const periodsPerYear = SECONDS_PER_YEAR / market.intervalSec;

  note("reading funding…");
  const prints = await fetchFunding();

  note("reading capacity…");
  // The same measurement capacity.ts prints. That client has no 429 handling of
  // its own, so give it a couple of tries.
  let capacity: VenueCapacity | null = null;
  for (let i = 0; i < 4 && !capacity; i++) {
    capacity = await measureVenueCapacity({ symbol: SYMBOL }).catch(async () => { await sleep(4000); return null; });
  }

  note("updating the tape…");
  await updateTape(flag("backfill"));
  const fills = readTape();
  const events = groupEvents(fills);
  const meta = readTapeMeta();

  if (arg("lag-sample")) await extendLagSample(Number(arg("lag-sample")), events, prints);
  const lag = lagReport(readLagRows(), market.maintenanceFraction);

  note(`pricing risk (${venueLookups} venue lookups at most)…`);
  const risks = await assessRisk(book, venueLookups);

  // ── Numbers ────────────────────────────────────────────────────────────────
  const windows = [24, 24 * 7, 24 * 30, 24 * 90, 24 * 365 * 5].map((h) => fundingWindow(prints, h, periodsPerYear, nowSec));
  // Complete days only, as the backtest classifies: a partial day is a noisier
  // mean, and the first day of the market is one too.
  const days = dailyFunding(prints, periodsPerYear).filter((d) => d.n * market.intervalSec >= 86_400);
  const regime = fundingRegime(days, STD_THRESHOLD, 7, HYST);

  const ownerLongs = sideConcentration(positions, "long", (p) => p.authority);
  const ownerShorts = sideConcentration(positions, "short", (p) => p.authority);
  const acctLongs = sideConcentration(positions, "long", (p) => p.trader);
  const acctShorts = sideConcentration(positions, "short", (p) => p.trader);
  const oiUsd = market.oiSol * market.mark;
  const vaultSol = VAULT_HEDGE_USD / market.mark;
  const vaultRank = ownerShorts.largest.filter((h) => h.size > vaultSol).length + 1;

  const cliffLong = cliffTable(risks, "long");
  const cliffShort = cliffTable(risks, "short");
  const pastSol = risks.filter((r) => r.liquidatable).reduce((a, r) => a + Math.abs(r.position.size), 0);
  const pastCount = risks.filter((r) => r.liquidatable).length;
  const within5 = (t: typeof cliffLong) => t.filter((r) => ["past trigger", "0-2%", "2-5%"].includes(r.band)).reduce((a, r) => a + r.share, 0);
  const assessedSol = risks.filter((r) => r.source !== "unknown").reduce((a, r) => a + Math.abs(r.position.size), 0);
  const totalSol = risks.reduce((a, r) => a + Math.abs(r.position.size), 0);

  const tape = [1, 7, 30, 90, 3650].map((d) => tapeWindow(events, d, nowMs));

  // ── Alerts ─────────────────────────────────────────────────────────────────
  const alerts: Alert[] = [];
  if (!rec.ok) {
    alerts.push({
      severity: "page",
      message: `the book did not reconcile (longs ${rec.longs.toFixed(0)}, shorts ${rec.shorts.toFixed(0)}, venue ${rec.reported.toFixed(0)}): do not trust the concentration figures`,
    });
  }
  if (!regime.hedged) {
    alerts.push({ severity: "warn", message: `${regime.smoothDays}d funding ${pct(regime.smoothedApr, 2)} has the vault parked; it re-enters at ${pct(regime.threshold + regime.band, 2)}` });
  }
  if (Math.abs(market.currentRate) >= market.capRate * 0.5) {
    alerts.push({ severity: "warn", message: `current funding is ${pct(Math.abs(market.currentRate) / market.capRate, 0)} of the per-interval cap` });
  }
  if (market.periodSec !== LAST_SEEN_FUNDING_PERIOD_SEC) {
    alerts.push({
      severity: "warn",
      message: `funding period is now ${market.periodSec / 3600}h, last confirmed at ${LAST_SEEN_FUNDING_PERIOD_SEC / 3600}h: the venue changed a funding parameter`,
    });
  }
  for (const [name, c] of [["longs", ownerLongs], ["shorts", ownerShorts]] as const) {
    if (c.top1 > LIMITS.top1Share) alerts.push({ severity: "warn", message: `one owner holds ${pct(c.top1)} of ${name}` });
    if (c.top5 > LIMITS.top5Share) alerts.push({ severity: "warn", message: `five owners hold ${pct(c.top5)} of ${name}` });
    if (c.effectiveHolders < LIMITS.effectiveHolders) alerts.push({ severity: "warn", message: `${name} behave like ${c.effectiveHolders.toFixed(1)} equal holders` });
  }
  if (VAULT_HEDGE_USD / oiUsd > LIMITS.vaultOiShare) {
    alerts.push({ severity: "warn", message: `a ${usd(VAULT_HEDGE_USD)} hedge would be ${pct(VAULT_HEDGE_USD / oiUsd)} of OI, over the ${pct(LIMITS.vaultOiShare, 0)} rule` });
  }
  if (totalSol && pastSol / totalSol > LIMITS.pastMaintenanceShare) {
    alerts.push({ severity: "page", message: `${pct(pastSol / totalSol)} of OI is past maintenance and still open` });
  }
  if (within5(cliffLong) > LIMITS.cliff5pctShare) alerts.push({ severity: "warn", message: `${pct(within5(cliffLong))} of longs are within 5% of their trigger` });
  if (within5(cliffShort) > LIMITS.cliff5pctShare) alerts.push({ severity: "warn", message: `${pct(within5(cliffShort))} of shorts are within 5% of their trigger` });
  if (tape[2].escalations > 0) alerts.push({ severity: "page", message: `${tape[2].escalations} ADL or backstop events in the last 30 days` });
  if (lag.underwater.n > 0) {
    alerts.push({ severity: "warn", message: `${lag.underwater.n} sampled liquidations closed with negative equity, ${usd(lag.underwater.deficitUsd)} combined` });
  }
  if (lag.valid >= 20 && lag.p90MaxSec > LIMITS.lagP90Sec) {
    alerts.push({ severity: "warn", message: `liquidation lag p90 is up to ${mins(lag.p90MaxSec)}, over the ${mins(LIMITS.lagP90Sec)} line` });
  }
  if (lag.liquidators.length === 1 && lag.liquidators[0].n >= 20) {
    alerts.push({ severity: "warn", message: `every sampled liquidation came from one key (${short(lag.liquidators[0].key)}): liquidation has a single operator` });
  }

  const summary = {
    measuredAt: new Date(nowMs).toISOString(),
    slot: market.slot,
    mark: market.mark,
    oiSol: market.oiSol,
    oiUsd,
    reconciled: rec.ok,
    positions: positions.length,
    longs: { owners: ownerLongs.holders, top1: ownerLongs.top1, top5: ownerLongs.top5, top10: ownerLongs.top10, effective: ownerLongs.effectiveHolders },
    shorts: { owners: ownerShorts.holders, top1: ownerShorts.top1, top5: ownerShorts.top5, top10: ownerShorts.top10, effective: ownerShorts.effectiveHolders },
    fundingApr: { current: market.currentRate * periodsPerYear, d1: windows[0].meanApr, d7: windows[1].meanApr, d30: windows[2].meanApr, d90: windows[3].meanApr, all: windows[4].meanApr },
    hedged: regime.hedged,
    capacity: capacity && { hedgeUsd: capacity.hedgeUsd, binds: capacity.binds, oiLimbUsd: capacity.oiLimbUsd, volumeLimbUsd: capacity.volumeLimbUsd, dailyVolumeUsd: capacity.dailyVolumeUsd },
    pastMaintenanceSol: pastSol,
    within5pct: { longs: within5(cliffLong), shorts: within5(cliffShort) },
  };
  if (!flag("no-record")) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(SAMPLES_FILE, JSON.stringify(summary) + "\n");
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({
      ...summary,
      market,
      funding: { windows, regime, recentDays: days.slice(-14) },
      concentration: { ownerLongs, ownerShorts, acctLongs, acctShorts },
      cliff: { long: cliffLong, short: cliffShort, assessedShare: totalSol ? assessedSol / totalSol : 0 },
      tape: { windows: tape, coverage: meta },
      lag,
      alerts,
    }, null, 2));
    return;
  }

  // ── Print ──────────────────────────────────────────────────────────────────
  console.log(`\nPhoenix ${SYMBOL}-PERP monitor, ${summary.measuredAt}  (slot ${market.slot})`);
  console.log(`mark $${market.mark.toFixed(2)}  ·  OI ${market.oiSol.toFixed(0)} SOL = ${usd(oiUsd)}  ·  ${market.maxLeverage}x max  ·  maintenance ${pct(market.maintenanceFraction)} of notional`);

  head("FUNDING BEHAVIOUR  (positive: longs pay the short)");
  console.log(`  now    ${pct(market.currentRate * periodsPerYear, 2)} APR, ${pct(Math.abs(market.currentRate) / market.capRate, 1)} of the per-interval cap (${pct(market.capRate, 3)})`);
  console.log(`  cadence  accrues ${market.intervalSec / 3600}h, period ${market.periodSec / 3600}h`);
  console.log(`\n  window      mean    median      p5      p95   hours>0     n`);
  const labels = ["24h", "7d", "30d", "90d", "all"];
  windows.forEach((w, i) => console.log(
    `  ${labels[i].padEnd(6)} ${pct(w.meanApr, 2).padStart(8)} ${pct(w.medianApr, 2).padStart(8)} ${pct(w.p5Apr, 1).padStart(8)} ${pct(w.p95Apr, 1).padStart(8)}   ${pct(w.positiveShare, 0).padStart(5)} ${String(w.n).padStart(6)}`,
  ));
  console.log(`\n  vault regime (${regime.smoothDays}d mean; enter ${pct(regime.threshold + regime.band, 2)}, exit ${pct(regime.threshold - regime.band, 2)}): ${regime.hedged ? "HEDGED" : "PARKED"} at ${pct(regime.smoothedApr, 2)}, ${regime.daysInRegime} days in this state`);
  console.log(`  time hedged   30d ${pct(regime.hedgedShare30d, 0)}  ·  90d ${pct(regime.hedgedShare90d, 0)}  ·  all ${pct(regime.hedgedShareAll, 0)}`);
  console.log(`  switches      30d ${regime.switches30d}  ·  90d ${regime.switches90d}  ·  all ${regime.switchesAll}  ·  longest parked stretch ${regime.longestParkedDays}d`);
  console.log(`  day-to-day autocorrelation ${regime.dayToDayAutocorrelation.toFixed(2)}`);

  head("OI CONCENTRATION");
  console.log(`  book check   longs ${rec.longs.toFixed(2)}  shorts ${rec.shorts.toFixed(2)}  venue ${rec.reported.toFixed(2)}  ->  ${rec.ok ? "RECONCILES" : "DOES NOT RECONCILE"}`);
  console.log(`  ${positions.length} positions  ·  ${book.hotTraders} hot traders  ·  ${book.stalePdaPositions} stale PDAs ignored`);
  console.log(`\n  by owner     holders    top1    top3    top5   top10   effective`);
  for (const [name, c] of [["longs", ownerLongs], ["shorts", ownerShorts]] as const) {
    console.log(`  ${name.padEnd(10)} ${String(c.holders).padStart(8)} ${pct(c.top1).padStart(7)} ${pct(c.top3).padStart(7)} ${pct(c.top5).padStart(7)} ${pct(c.top10).padStart(7)} ${c.effectiveHolders.toFixed(1).padStart(10)}`);
  }
  console.log(`\n  largest owners`);
  for (const [name, c] of [["long", ownerLongs], ["short", ownerShorts]] as const) {
    console.log(`  ${name.padEnd(6)} ${c.largest.slice(0, 5).map((h) => `${short(h.holder)} ${pct(h.share, 0)}`).join("  ")}`);
  }
  console.log(`\n  a ${usd(VAULT_HEDGE_USD)} hedge is ${vaultSol.toFixed(0)} SOL: ${pct(VAULT_HEDGE_USD / oiUsd)} of OI, and ${vaultRank === 11 ? "outside the top 10" : `#${vaultRank}`} among short owners`);
  if (capacity) {
    console.log(`  capacity (capacity.ts) ${usd(capacity.hedgeUsd)}: OI limb ${usd(capacity.oiLimbUsd)}, volume limb ${usd(capacity.volumeLimbUsd)}, ${capacity.binds} binds`);
  }

  console.log(`\n  distance to liquidation, share of each side (${pct(totalSol ? assessedSol / totalSol : 0, 0)} of OI assessed)`);
  console.log(`  band            longs      shorts`);
  cliffLong.forEach((row, i) => console.log(
    `  ${row.band.padEnd(13)} ${pct(row.share).padStart(7)} ${pct(cliffShort[i].share).padStart(10)}`,
  ));
  console.log(`  past maintenance and still open: ${pastCount} positions, ${pastSol.toFixed(0)} SOL`);

  head("LIQUIDATION LAG");
  const coverage = meta
    ? `${new Date(meta.oldestMs).toISOString().slice(0, 10)} to ${new Date(meta.newestMs).toISOString().slice(0, 10)}${meta.reachedInception ? " (inception)" : ", run --backfill for the rest"}`
    : "none";
  console.log(`  tape coverage ${coverage}`);
  console.log(`  window   events    closed     longs    shorts   largest   ADL/backstop`);
  ["24h", "7d", "30d", "90d", "all"].forEach((l, i) => {
    const w = tape[i];
    console.log(`  ${l.padEnd(6)} ${String(w.events).padStart(8)} ${usd(w.usd).padStart(9)} ${usd(w.longsClosedUsd).padStart(9)} ${usd(w.shortsClosedUsd).padStart(9)} ${usd(w.largestUsd).padStart(9)} ${String(w.escalations).padStart(14)}`);
  });
  const types = new Map<string, number>();
  for (const f of fills) types.set(f.type, (types.get(f.type) ?? 0) + 1);
  console.log(`  by type: ${[...types.entries()].map(([t, n]) => `${t} ${n}`).join("  ") || "none"}`);
  console.log(`  of those, escalated past a market liquidation: ${fills.filter((f) => isEscalation(f.type)).length}`);

  if (lag.sampled) {
    console.log(`\n  reconstructed lag: ${lag.valid} of ${lag.sampled} sampled events survive the checks (${lag.anchors.sweep} from the post-close sweep, ${lag.anchors.ledger} from the ledger)`);
    console.log(`    equity/notional at liquidation: p10 ${pct(lag.impliedMarginP10, 2)}, median ${pct(lag.impliedMarginMedian, 2)}, p90 ${pct(lag.impliedMarginP90, 2)}  (maintenance today ${pct(market.maintenanceFraction, 2)})`);
    console.log(`    closed underwater: ${lag.underwater.n} events, ${usd(lag.underwater.deficitUsd)} combined deficit`);
    console.log(`    median   ${mins(lag.medianMinSec)} to ${mins(lag.medianMaxSec)}`);
    console.log(`    p90      ${mins(lag.p90MinSec)} to ${mins(lag.p90MaxSec)}`);
    console.log(`    longest  up to ${mins(lag.maxMaxSec)}`);
    console.log(`    upper bound: ${lag.bands.map((b) => `${b.band} ${b.n}`).join("  ·  ")}`);
    console.log(`    mark past trigger in the liquidation's minute: median ${lag.overshootMedianBps.toFixed(0)} bps, p90 ${lag.overshootP90Bps.toFixed(0)} bps`);
    console.log(`    fill vs mark, adverse to the liquidatee: median ${lag.fillSlippageMedianBps.toFixed(1)} bps, p90 ${lag.fillSlippageP90Bps.toFixed(1)} bps`);
    console.log(`    liquidators: ${lag.liquidators.map((l) => `${short(l.key)} ${l.n}`).join("  ")}`);
    console.log(`    rejected: ${Object.entries(lag.rejected).map(([k, v]) => `${k} ${v}`).join("; ") || "none"}`);
    console.log(`\n    month     n   median<=     p90<=   max equity/notional`);
    for (const p of lag.byPeriod) {
      console.log(`    ${p.period} ${String(p.n).padStart(4)} ${mins(p.medianMaxSec).padStart(9)} ${mins(p.p90MaxSec).padStart(9)} ${pct(p.maxImpliedMargin, 2).padStart(10)}`);
    }
  } else {
    console.log(`\n  no lag sample yet: run with --lag-sample=200`);
  }

  head(alerts.length ? `ALERTS (${alerts.length})` : "ALERTS: none");
  for (const a of alerts) console.log(`  [${a.severity}] ${a.message}`);
  console.log("");
}

main().catch((e) => {
  console.error(`monitor failed: ${e?.message ?? e}`);
  process.exit(1);
});
