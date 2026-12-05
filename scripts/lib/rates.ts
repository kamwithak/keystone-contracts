/**
 * Rate inputs to the regime decision: perp funding, USDC lending APY, jitoSOL
 * staking APY.
 *
 * Replaces three weak spots in the old keeper:
 *   - funding came from a single unauthenticated Binance call with NO timeout
 *     (a hung socket blocked the tick forever) and `rows[0]` was indexed blind;
 *   - `readUsdcLendApy` / `readJitoStakeApy` were `TODO` env constants, yet
 *     they are the only inputs to the open/close threshold;
 *   - the 8h funding interval was assumed rather than read.
 */

import { Connection } from "@solana/web3.js";
import { log } from "./obs.js";
import type { KeeperEnv } from "./env.js";
import type { KeeperState } from "./state.js";

/** settle.rs: FUNDING_APR_SANITY_BPS — outside this the program reverts. */
export const FUNDING_APR_SANITY_BPS = 50_000;
/** Cross-venue disagreement above this = one source is wrong; don't average. */
export const FUNDING_DISAGREEMENT_BPS = 1_000;

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface FundingSample {
  source: string;
  /** Annualized bps a short receives. Positive = longs pay shorts. */
  aprBps: number;
}

/**
 * Binance SOLUSDT. Reads the real funding interval from `premiumIndex`
 * rather than assuming 8h — Binance moved several pairs to 4h, and assuming
 * 8h would understate the APR by 2x.
 */
async function binanceFunding(timeoutMs: number): Promise<FundingSample> {
  const rows = await fetchJson<Array<{ fundingRate: string; fundingTime: number }>>(
    "https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT&limit=2",
    timeoutMs,
  );
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("empty funding history");

  const last = rows[rows.length - 1];
  const rate = parseFloat(last.fundingRate);
  if (!Number.isFinite(rate)) throw new Error(`unparseable fundingRate "${last.fundingRate}"`);

  let intervalHours = 8;
  if (rows.length >= 2) {
    const dtH = (rows[1].fundingTime - rows[0].fundingTime) / 3_600_000;
    if (dtH >= 0.5 && dtH <= 24) intervalHours = dtH;
  }
  const periodsPerYear = (24 / intervalHours) * 365;
  return { source: "binance", aprBps: Math.round(rate * periodsPerYear * 10_000) };
}

/**
 * OKX SOL-USDT-SWAP — an independent second source so one feed can't steer us.
 *
 * IMPORTANT: use `settFundingRate`, not `fundingRate`. With
 * `method: "current_period"` OKX's `fundingRate` is the CURRENT/PREDICTED rate
 * for the next settlement, whereas Binance's `/fundingRate` history returns
 * SETTLED rates. Comparing the two is apples-to-oranges — observed live on
 * 2026-07-27 as an apparent 10.5-point "disagreement" (Binance +4.20% settled
 * vs OKX -6.28% predicted) that was purely this mismatch. Settled is also the
 * right input for the EMA: it is what actually got paid.
 */
async function okxFunding(timeoutMs: number): Promise<FundingSample> {
  const body = await fetchJson<{
    data?: Array<{
      fundingRate: string;
      settFundingRate?: string;
      fundingTime: string;
      nextFundingTime: string;
      prevFundingTime?: string;
    }>;
  }>("https://www.okx.com/api/v5/public/funding-rate?instId=SOL-USDT-SWAP", timeoutMs);

  const row = body.data?.[0];
  if (!row) throw new Error("empty funding response");

  const raw = row.settFundingRate ?? row.fundingRate;
  const rate = parseFloat(raw);
  if (!Number.isFinite(rate)) throw new Error(`unparseable settFundingRate "${raw}"`);

  // Interval from the settlement cadence, not from now -> next.
  let intervalHours = 8;
  const dtH =
    row.prevFundingTime !== undefined
      ? (Number(row.fundingTime) - Number(row.prevFundingTime)) / 3_600_000
      : (Number(row.nextFundingTime) - Number(row.fundingTime)) / 3_600_000;
  if (Number.isFinite(dtH) && dtH >= 0.5 && dtH <= 24) intervalHours = dtH;

  const periodsPerYear = (24 / intervalHours) * 365;
  return { source: "okx", aprBps: Math.round(rate * periodsPerYear * 10_000) };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

export interface FundingReading {
  aprBps: number;
  samples: FundingSample[];
  /** True when only one source answered — the value is unconfirmed. */
  degraded: boolean;
}

/**
 * Median funding across sources, bounded by the on-chain sanity band so we
 * never spend a transaction on a value `settle` will reject.
 *
 * Only the authorized keeper's value moves the on-chain EMA (audit finding
 * F6), so a bad reading here would steer the regime gate — hence two sources
 * and outlier rejection.
 */
export async function readFunding(env: KeeperEnv): Promise<FundingReading> {
  const settled = await Promise.allSettled([
    binanceFunding(env.fundingTimeoutMs),
    okxFunding(env.fundingTimeoutMs),
  ]);

  const samples: FundingSample[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") samples.push(r.value);
    else log.warn("funding source failed", { error: String(r.reason?.message ?? r.reason) });
  }
  if (samples.length === 0) throw new Error("all funding sources failed");

  const picked = selectFunding(samples);
  if (picked.degraded && samples.length === 2) {
    log.warn("funding sources disagree materially, using binance", {
      samples: samples.map((s) => `${s.source}=${s.aprBps}`),
    });
  }
  return { aprBps: clampFunding(picked.aprBps), samples, degraded: picked.degraded };
}

/**
 * Pure selection across samples — the part worth unit-testing.
 *
 * With two sources a "median" IS the midpoint, so a wide disagreement silently
 * produces a number NEITHER venue reported, and that number feeds the on-chain
 * EMA gating `open_position`. So past `FUNDING_DISAGREEMENT_BPS` we stop
 * averaging and fall back to the deeper book (Binance), flagged degraded.
 */
export function selectFunding(samples: FundingSample[]): { aprBps: number; degraded: boolean } {
  if (samples.length === 0) throw new Error("no funding samples");
  if (samples.length === 1) return { aprBps: samples[0].aprBps, degraded: true };

  const spread = Math.max(...samples.map((s) => s.aprBps)) - Math.min(...samples.map((s) => s.aprBps));
  if (spread > FUNDING_DISAGREEMENT_BPS) {
    const b = samples.find((s) => s.source === "binance") ?? samples[0];
    return { aprBps: b.aprBps, degraded: true };
  }
  return { aprBps: median(samples.map((s) => s.aprBps)), degraded: false };
}

function clampFunding(bps: number): number {
  if (Math.abs(bps) >= FUNDING_APR_SANITY_BPS) {
    const clamped = Math.sign(bps) * (FUNDING_APR_SANITY_BPS - 1);
    log.warn("funding outside the on-chain sanity band, clamping", { raw: bps, clamped });
    return clamped;
  }
  return bps;
}

// ── Yield inputs ─────────────────────────────────────────────────────────────

export interface YieldReading {
  lendApy: number;
  stakeApy: number;
  lendSource: string;
  stakeSource: string;
}

/**
 * USDC lending APY.
 *
 * Preference order, best first:
 *   1. env override (operator knows something we don't)
 *   2. REALIZED — measured from our own harvests. This is the truest possible
 *      input: what the vault actually earned, net of everything.
 *   3. Kamino's public reserve metrics
 *   4. a conservative constant
 */
export async function readLendApy(env: KeeperEnv, state: KeeperState | undefined, reserve: string): Promise<{ apy: number; source: string }> {
  if (env.lendApyOverride !== undefined) return { apy: env.lendApyOverride, source: "env" };

  const realized = state?.data.realizedLendApy;
  if (realized !== undefined && realized > 0) return { apy: realized, source: "realized" };

  try {
    // The endpoint returns { reserve, history: [{ timestamp, metrics }] } — NOT
    // a bare array. Parsing it as an array silently yielded `undefined` and fell
    // through to the constant below, so the keeper reported a hardcoded 4% while
    // the live supply rate was 3.34%.
    //
    // SEVEN-DAY MEDIAN, NOT A SIX-HOUR MEAN. The mean was here to smooth the
    // utilisation spikes this reserve prints, and it does not: a mean over six
    // points has no resistance to one outlier, and six points is a short enough
    // window that a single spiking hour is a sixth of the sample. Observed
    // 2026-08-21 — the latest hourly print was 30.41%, which dragged the
    // six-hour mean to 9.62% against a 7-day median of 4.20% and a 30-day
    // median of 4.10%. A median over a week ignores the spike by construction.
    //
    // Both callers that reach this path want the durable rate, and one of them
    // cannot take the number back: init-v1.ts measures here to set
    // `hurdle_apr_bps` at deploy, and the hurdle ratchets ONE WAY. Reading 9.62%
    // for six spiking hours would have written a hurdle the strategy's ~6% gross
    // can never clear, permanently. capacity.ts sizes the cap off it. The keeper
    // itself is not exposed — it short-circuits on the realizedLendApy EMA above.
    const body = await fetchJson<{
      history?: Array<{ timestamp: string; metrics?: { supplyInterestAPY?: string } }>;
    }>(
      `https://api.kamino.finance/kamino-market/7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF/reserves/${reserve}/metrics/history` +
        `?env=mainnet-beta&start=${new Date(Date.now() - 7 * 864e5).toISOString()}&end=${new Date().toISOString()}`,
      env.fundingTimeoutMs,
    );

    const series = (body.history ?? [])
      .map((r) => parseFloat(r.metrics?.supplyInterestAPY ?? ""))
      .filter((n) => Number.isFinite(n) && n >= 0 && n < 1);

    if (series.length > 0) {
      const sorted = [...series].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const apy = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      return { apy, source: "kamino-api" };
    }
    log.warn("kamino metrics returned no usable supplyInterestAPY rows");
  } catch (e: any) {
    log.debug("kamino metrics unavailable", { error: e?.message });
  }

  // Last resort. Deliberately conservative: under-stating the parked yield makes
  // the threshold rule slightly MORE willing to run the basis, which is the safe
  // direction for a number we could not measure.
  return { apy: 0.035, source: "default" };
}

/**
 * jitoSOL staking APY from the stake-pool exchange rate.
 * `scripts/oracle.ts` already decodes the pool; we only need the ratio drift,
 * so we track it in keeper state across ticks rather than adding a data source.
 */
async function readStakeApy(
  env: KeeperEnv,
  conn: Connection,
  state: KeeperState | undefined,
): Promise<{ apy: number; source: string }> {
  if (env.stakeApyOverride !== undefined) return { apy: env.stakeApyOverride, source: "env" };

  try {
    const { getJitosolSolRatio } = await import("../oracle.js");
    const ratio = await getJitosolSolRatio(conn);
    // The pool ratio is a cumulative index, not a rate, so the reading is fed
    // to the keeper's own baseline and the APY comes from the drift between
    // samples. `noteStakeRatio` returns undefined until a full window has
    // closed (see STAKE_SAMPLE_MIN_SEC) — roughly the keeper's first three days
    // — and on devnet, where the ratio is a constant mock, it never resolves.
    const realized = state?.noteStakeRatio(ratio);
    if (realized !== undefined) return { apy: realized, source: "drift" };
  } catch (e: any) {
    log.debug("jito stake pool read failed", { error: e?.message });
  }

  // jitoSOL's published pool APY, matching backtest-v2-daily.ts STAKE_APY.
  // Note the asymmetry with the lending fallback above: there, under-stating is
  // safe. Here, OVER-stating the staking rate lowers the open-threshold and
  // holds a hedge that may not pay — so this is the POOL's rate, never Solana's
  // 5.30% network rate, which the vault does not receive. Re-measure with
  // `npm run rate:jito -- --apy` and override with STAKE_APY if it has moved
  // before the drift window closes.
  return { apy: 0.0494, source: "default" };
}

export async function readYields(
  env: KeeperEnv,
  conn: Connection,
  state: KeeperState | undefined,
  kaminoReserve: string,
): Promise<YieldReading> {
  const [lend, stake] = await Promise.all([
    readLendApy(env, state, kaminoReserve),
    readStakeApy(env, conn, state),
  ]);
  return {
    lendApy: lend.apy,
    stakeApy: stake.apy,
    lendSource: lend.source,
    stakeSource: stake.source,
  };
}
