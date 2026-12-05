#!/usr/bin/env npx tsx
/**
 * Snapshot the jitoSOL redemption rate each epoch, and derive the staking APY
 * from the accumulated series.
 *
 * WHY THIS EXISTS
 * STAKE_APY in backtest-v2-daily.ts drives the mode threshold, and through it
 * every published figure. It was verified once, by hand, and the verification
 * lived in a code comment — four per-epoch steps someone read off an RPC and
 * typed in. Nobody could re-run it, so "is the rate still 4.94%?" cost an hour
 * of manual RPC work every time it was asked. This makes it `npm run rate:jito`.
 *
 * WHAT IT READS
 * The Jito stake pool account, Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb:
 *
 *     total_lamports     u64 @ 258
 *     pool_token_supply  u64 @ 266
 *     last_update_epoch  u64 @ 274
 *
 * Raw offsets rather than the SDK decode in scripts/oracle.ts, which is the
 * same thing prepare-pyth-fork.ts and rebalance-proof.ts already do. That path
 * logs to stdout, returns only a truncated ratio, and falls back to a hardcoded
 * 1.0 on devnet — a silent 1.0 written into this series would be poison.
 *
 * THE UNIT, AND THE TRAP
 * `total_lamports / pool_token_supply` is a CUMULATIVE INDEX, not a rate. It
 * steps ONLY at epoch boundaries, by ~2.08 bp. So:
 *
 *   - Annualize across EPOCHS, never across calendar days. The snapshots are
 *     irregularly spaced and a 7-day window catches three or four steps
 *     depending on where it lands, which is what makes naive daily differencing
 *     read anywhere from 3.9% to 4.7%.
 *   - A single epoch's step is too noisy to annualize (the observed range is
 *     2.07-2.09 bp, which spans ~5 bp of APY). --apy refuses to run on a span
 *     of fewer than MIN_EPOCH_SPAN epochs.
 *
 * The row records the epoch's FIRST slot and that slot's block time, not the
 * moment you happened to run this. The index steps at the boundary, so the
 * boundary is the honest timestamp, and it makes the epoch-length arithmetic
 * exact no matter when in the epoch the snapshot was taken.
 *
 * WHAT THIS IS NOT
 * Not the figure on Jito's website. That is a trailing MEV-inclusive estimator
 * and it runs above the redemption rate the vault actually earns — 4.99% there
 * against a 4.89-4.94% measured band on 2026-09-05. The vault earns the
 * redemption rate, so the redemption rate is what we publish.
 *
 * Not Solana's network rate either (getInflationRate / share staked, 5.30%),
 * which credits the vault with validator commission and Jito's fee it never
 * receives.
 *
 * Output: scripts/simulations/data/jitosol_redemption_rate.csv
 *         (epoch,epoch_start_slot,epoch_start_time,total_lamports,pool_token_supply,ratio)
 *
 * Usage:
 *   npx tsx scripts/simulations/fetch-jito-stake-rate.ts          # append a snapshot
 *   npx tsx scripts/simulations/fetch-jito-stake-rate.ts --apy    # derive from the series
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const OUT = path.join(DATA_DIR, "jitosol_redemption_rate.csv");
const HEADER =
  "epoch,epoch_start_slot,epoch_start_time,total_lamports,pool_token_supply,ratio";

const POOL = "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb";
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

// Field offsets into the SPL stake pool account.
const OFF_TOTAL_LAMPORTS = 258;
const OFF_POOL_TOKEN_SUPPLY = 266;
const OFF_LAST_UPDATE_EPOCH = 274;

// 365-day year. The docs' 231.04 epochs/yr is 31_536_000/136_495, so this has
// to match or the published figure cannot be reproduced from this script.
const SECONDS_PER_YEAR = 31_536_000;

// Two rows one epoch apart give a step, but a step from one observation is
// noise — the range across four consecutive epochs was 2.07-2.09 bp, about 5 bp
// of APY. Three epochs is the floor for saying anything.
const MIN_EPOCH_SPAN = 3;

interface Row {
  epoch: number;
  epochStartSlot: number;
  epochStartTime: number;
  totalLamports: bigint;
  poolTokenSupply: bigint;
  ratio: number;
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const json = (await res.json()) as { result?: T; error?: { message: string } };
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  if (json.result === undefined) throw new Error(`${method}: empty result`);
  return json.result;
}

/**
 * Block time for a slot, walking forward past skipped slots. An epoch's first
 * slot is frequently empty, and getBlockTime returns null rather than erroring
 * on those.
 */
async function blockTimeNear(slot: number): Promise<{ slot: number; time: number }> {
  for (let i = 0; i < 12; i++) {
    const t = await rpc<number | null>("getBlockTime", [slot + i]);
    if (t !== null && t !== undefined) return { slot: slot + i, time: t };
  }
  throw new Error(`no block within 12 slots of ${slot}`);
}

function readRows(): Row[] {
  if (!fs.existsSync(OUT)) return [];
  return fs
    .readFileSync(OUT, "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [epoch, slot, time, total, supply, ratio] = line.split(",");
      return {
        epoch: Number(epoch),
        epochStartSlot: Number(slot),
        epochStartTime: Number(time),
        totalLamports: BigInt(total),
        poolTokenSupply: BigInt(supply),
        ratio: Number(ratio),
      };
    })
    .sort((a, b) => a.epoch - b.epoch);
}

async function snapshot(): Promise<void> {
  const info = await rpc<{ absoluteSlot: number; slotIndex: number; epoch: number }>(
    "getEpochInfo",
    [],
  );
  const rows = readRows();
  if (rows.some((r) => r.epoch === info.epoch)) {
    console.log(`epoch ${info.epoch} already recorded — nothing to do`);
    console.log(`${rows.length} epoch(s) in ${path.relative(process.cwd(), OUT)}`);
    return;
  }

  const acct = await rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [
    POOL,
    { encoding: "base64" },
  ]);
  if (!acct.value) throw new Error(`stake pool ${POOL} not found — wrong cluster?`);
  const raw = Buffer.from(acct.value.data[0], "base64");

  const totalLamports = raw.readBigUInt64LE(OFF_TOTAL_LAMPORTS);
  const poolTokenSupply = raw.readBigUInt64LE(OFF_POOL_TOKEN_SUPPLY);
  const lastUpdateEpoch = Number(raw.readBigUInt64LE(OFF_LAST_UPDATE_EPOCH));
  if (poolTokenSupply === 0n) throw new Error("zero pool token supply — bad decode");

  // The index is only meaningful once the pool has updated for this epoch. If
  // it hasn't, the value still belongs to the previous epoch and filing it
  // under this one would fabricate a zero step.
  if (lastUpdateEpoch !== info.epoch) {
    console.log(
      `pool last updated in epoch ${lastUpdateEpoch}, current is ${info.epoch} — ` +
        `not yet stepped, skipping rather than recording a stale index`,
    );
    return;
  }

  const epochStart = info.absoluteSlot - info.slotIndex;
  const { slot, time } = await blockTimeNear(epochStart);
  const ratio = Number(totalLamports) / Number(poolTokenSupply);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(OUT)) fs.writeFileSync(OUT, `${HEADER}\n`);
  fs.appendFileSync(
    OUT,
    `${info.epoch},${slot},${time},${totalLamports},${poolTokenSupply},${ratio.toFixed(12)}\n`,
  );

  console.log(`recorded epoch ${info.epoch}`);
  console.log(`  ratio             ${ratio.toFixed(12)} SOL/jitoSOL`);
  console.log(`  epoch start slot  ${slot} @ ${new Date(time * 1000).toISOString()}`);
  console.log(`  ${readRows().length} epoch(s) in ${path.relative(process.cwd(), OUT)}`);
}

function deriveApy(): void {
  const rows = readRows();
  if (rows.length < 2) {
    console.error(
      `Need at least 2 epochs to measure a step; have ${rows.length}.\n` +
        `Run without --apy once per epoch (~1.58 days) to accumulate the series.`,
    );
    process.exitCode = 1;
    return;
  }

  const first = rows[0];
  const last = rows[rows.length - 1];
  const span = last.epoch - first.epoch;
  if (span < MIN_EPOCH_SPAN) {
    console.error(
      `Refusing to annualize a ${span}-epoch span (minimum ${MIN_EPOCH_SPAN}).\n` +
        `One or two steps is noise: the observed per-epoch range is 2.07-2.09 bp,\n` +
        `which is about 5 bp of APY. Keep sampling.`,
    );
    process.exitCode = 1;
    return;
  }

  // Per-epoch steps between consecutive samples, so gaps in the series are
  // handled by their own epoch count rather than assumed contiguous.
  const steps: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const n = rows[i].epoch - rows[i - 1].epoch;
    if (n <= 0) continue;
    steps.push((rows[i].ratio / rows[i - 1].ratio) ** (1 / n) - 1);
  }

  const epochLen = (last.epochStartTime - first.epochStartTime) / span;
  const epochsPerYear = SECONDS_PER_YEAR / epochLen;
  const meanStep = (last.ratio / first.ratio) ** (1 / span) - 1;
  const apy = (r: number) => ((1 + r) ** epochsPerYear - 1) * 100;

  const lo = Math.min(...steps);
  const hi = Math.max(...steps);

  console.log(`jitoSOL staking APY, from ${rows.length} samples over ${span} epochs`);
  console.log(`  ${first.epoch} -> ${last.epoch}`);
  console.log(`  epoch length      ${epochLen.toFixed(0)} s (${(epochLen / 86400).toFixed(4)} d)`);
  console.log(`  epochs per year   ${epochsPerYear.toFixed(2)}`);
  console.log(
    `  step per epoch    ${(meanStep * 10000).toFixed(4)} bp ` +
      `(range ${(lo * 10000).toFixed(4)}-${(hi * 10000).toFixed(4)})`,
  );
  console.log(`  IMPLIED APY       ${apy(meanStep).toFixed(3)}%`);
  console.log(`  band              ${apy(lo).toFixed(3)}% - ${apy(hi).toFixed(3)}%`);
  console.log(
    `\nPublished STAKE_APY is 4.94% (the pool's own figure). It should sit at or\n` +
      `inside the band above; if it drifts outside, re-cut rather than re-label —\n` +
      `the mode threshold is derived from it. See gitbook/reference/historical-simulation.md`,
  );
}

async function main(): Promise<void> {
  if (process.argv.includes("--apy")) deriveApy();
  else await snapshot();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
