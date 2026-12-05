#!/usr/bin/env npx tsx
/**
 * What can the venue actually carry, and what deposit cap does that imply?
 *
 * Reads Phoenix live and prints the measured cap, so it is never quoted from
 * memory. Pure reads — no keypair, no transactions, safe against mainnet.
 *
 * WHY THIS EXISTS
 * Both inputs move fast enough that a hardcoded cap goes stale silently, and
 * they do not move together: on 2026-07-30 the median day was $0.79M against
 * $3.30M of OI, so the volume limb bound by 2.5x; on 2026-09-05 the median was
 * $5.24M against $4.15M of OI, so the OI limb binds by 2.1x. Which limb is
 * tighter is a measurement, not a property.
 *
 * THE STATISTIC MATTERS. The volume limb is an EXIT constraint: you must be able
 * to unwind on a normal day. Perp volume is spiky — three days at 10-20x
 * baseline pulled the 30-day mean to 2.4x the median — so the default basis is
 * the MEDIAN. `--basis=mean` reproduces the optimistic reading; it is not the
 * one to size on.
 *
 *   npx tsx scripts/phoenix/capacity.ts
 *   npx tsx scripts/phoenix/capacity.ts --json
 *   npx tsx scripts/phoenix/capacity.ts --basis=p25 --window=60
 *   npx tsx scripts/phoenix/capacity.ts --symbol=SOL --target-hedged=0.83
 */

import {
  blendedNetApy,
  dilutionBreakeven,
  vaultCapForHedge,
  recommendedClipLots,
  SOL_PERP_BASE_LOT_LAMPORTS,
} from "../lib/policy.js";
import { measureVenueCapacity, type VolumeBasis } from "../lib/phoenix.js";
import { readLendApy } from "../lib/rates.js";
import { loadEnv } from "../lib/env.js";
import { configureLogging, log } from "../lib/obs.js";

const KAMINO_USDC_RESERVE = "D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59";

/**
 * Gross APY of the fully-hedged strategy — the backtest figure it produces.
 * Keep in lockstep with the canonical run:
 *   npx tsx scripts/simulations/backtest-v2-daily.ts \
 *     --no-reverse --start=2025-11-19 --end=2026-09-30
 * → 7.84% gross / 7.19% net / −0.314% max DD / $100 → $106.19 over 316 days.
 */
const GROSS_APY = Number(process.env.GROSS_APY ?? "0.0784");
const PERF_FEE_BPS = Number(process.env.PERF_FEE_BPS ?? "2000");

const arg = (k: string, d?: string) =>
  process.argv.slice(2).find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d;
const JSON_OUT = process.argv.includes("--json");

const usd = (x: number): string =>
  x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : `$${(x / 1e3).toFixed(0)}k`;

async function main(): Promise<void> {
  const env = loadEnv();
  configureLogging({ logJson: false });

  const symbol = arg("symbol", "SOL")!;
  const basis = arg("basis", "median") as VolumeBasis;
  const windowDays = Number(arg("window", "30"));
  const targetHedged = Number(arg("target-hedged", "0.83"));
  if (!["median", "p25", "mean"].includes(basis)) throw new Error(`--basis must be median|p25|mean`);

  const m = await measureVenueCapacity({ symbol, basis, windowDays });
  const cap = { oiLimbUsd: m.oiLimbUsd, volumeLimbUsd: m.volumeLimbUsd, hedgeUsd: m.hedgeUsd, binds: m.binds };

  // Lending rate measured live; it sets the bar the strategy has to clear.
  // Only the lend leg — `readYields` also decodes the Jito stake pool, which
  // logs to stdout and would corrupt `--json`.
  let lendApy = 0.035, lendSource = "default";
  try {
    const y = await readLendApy(env, undefined, KAMINO_USDC_RESERVE);
    lendApy = y.apy;
    lendSource = y.source;
  } catch (e: any) {
    if (!JSON_OUT) {
      log.warn("could not read the live lending rate; using the conservative default", {
        error: e?.message,
      });
    }
  }

  // The hurdle defaults to the lending rate, which is how the program is
  // configured. Under that schedule dilution can never push a holder BELOW a
  // plain Kamino deposit, so the old "hard ceiling" is 0 / Infinity. Keep the
  // flat-fee number too — it is what the original $250k rationale was
  // originally argued from, and it is still the honest figure if the hurdle is
  // ever set to 0.
  const fBreak = dilutionBreakeven({ lendApy, grossApy: GROSS_APY, perfFeeBps: PERF_FEE_BPS });
  const fBreakFlat = dilutionBreakeven({
    lendApy, grossApy: GROSS_APY, perfFeeBps: PERF_FEE_BPS, hurdleApy: 0,
  });
  const recommended = vaultCapForHedge(cap.hedgeUsd, targetHedged);
  const neverExceed = vaultCapForHedge(cap.hedgeUsd, fBreak);
  const neverExceedFlat = vaultCapForHedge(cap.hedgeUsd, fBreakFlat);

  if (JSON_OUT) {
    console.log(JSON.stringify({
      symbol, measuredAt: m.measuredAt, basis, windowDays,
      markPrice: m.markPrice,
      openInterestSol: m.openInterestSol, openInterestUsd: m.openInterestUsd,
      dailyVolumeUsd: m.dailyVolumeUsd,
      oiLimbUsd: cap.oiLimbUsd, volumeLimbUsd: cap.volumeLimbUsd,
      hedgeCapacityUsd: cap.hedgeUsd, binds: cap.binds,
      lendApy, lendSource, grossApy: GROSS_APY, perfFeeBps: PERF_FEE_BPS,
      dilutionBreakevenFraction: fBreak,
      dilutionBreakevenFractionFlatFee: fBreakFlat,
      recommendedVaultCapUsd: recommended,
      neverExceedVaultUsd: neverExceed,
      neverExceedVaultUsdFlatFee: neverExceedFlat,
    }, null, 2));
    return;
  }

  console.log(`\nPhoenix ${symbol}-PERP capacity — measured ${m.measuredAt}`);
  console.log("─".repeat(66));
  console.log(`  mark                 $${m.markPrice.toFixed(2)}`);
  console.log(`  open interest        ${m.openInterestSol.toFixed(0)} ${symbol} = ${usd(m.openInterestUsd)}`);

  console.log(`\n  daily volume (quote) — the spread here is why the statistic matters`);
  console.log(`    window     mean      median     p25`);
  for (const s of m.volumeStats) {
    const flag = s.days === windowDays ? "  <- used" : "";
    console.log(
      `    ${String(s.days).padStart(2)}d     ${usd(s.mean).padStart(7)}   ${usd(s.median).padStart(7)}   ${usd(s.p25).padStart(7)}${flag}`,
    );
  }

  console.log(`\n  capacity = min(15% OI, 25% volume)   [basis: ${windowDays}d ${basis}]`);
  console.log(`    OI limb          ${usd(cap.oiLimbUsd).padStart(8)}${cap.binds === "oi" ? "   <- BINDS" : ""}`);
  console.log(`    volume limb      ${usd(cap.volumeLimbUsd).padStart(8)}${cap.binds === "volume" ? "   <- BINDS" : ""}`);
  console.log(`    hedge capacity   ${usd(cap.hedgeUsd).padStart(8)}`);

  // The clip bounds a SINGLE rebalance order, which is a different question
  // from how large the position may get — and the program cannot answer it,
  // because it never sees the book. Admin sets it; this is where the number
  // comes from.
  const clipLots = recommendedClipLots({
    dailyVolumeUsd: m.dailyVolumeUsd,
    markPrice: m.markPrice,
    baseLotLamports: SOL_PERP_BASE_LOT_LAMPORTS,
  });
  const clipUsd =
    (Number(clipLots) * Number(SOL_PERP_BASE_LOT_LAMPORTS)) / 1e9 * m.markPrice;
  console.log(`\n  rebalance clip   (1% of a typical day, per order)`);
  console.log(`    max_rebalance_clip_lots   ${String(clipLots).padStart(8)}  ~${usd(clipUsd)} per order`);
  console.log(`\n    The clip is 0 after \`initialize\`, which means UNCLIPPED — one order`);
  console.log(`    may take the whole correction through whatever the book holds. Set it:`);
  console.log(`      npm run params:set -- --clip=${clipLots}`);

  console.log(`\n  vault sizing   (lend ${(lendApy * 100).toFixed(2)}% via ${lendSource}, gross ${(GROSS_APY * 100).toFixed(2)}%, ${PERF_FEE_BPS / 100}% perf fee above a ${(lendApy * 100).toFixed(2)}% hurdle)`);
  console.log(`    vault      hedged%   net APY   vs lending`);
  const ladder = [...new Set([
    Math.round(cap.hedgeUsd * 0.75), Math.round(cap.hedgeUsd), Math.round(recommended),
    300e3, 400e3, 500e3, Math.round(neverExceedFlat),
  ])].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  for (const v of ladder) {
    const r = blendedNetApy({ vaultUsd: v, hedgeUsd: cap.hedgeUsd, lendApy, grossApy: GROSS_APY, perfFeeBps: PERF_FEE_BPS });
    const note = Math.abs(v - recommended) < 1000 ? "  <- recommended cap"
      : Math.abs(v - neverExceedFlat) < 1000 ? "  <- flat-fee breakeven (no longer a floor)" : "";
    console.log(
      `    ${usd(v).padStart(7)}    ${(r.hedgedFraction * 100).toFixed(0).padStart(4)}%    ${(r.netApy * 100).toFixed(2).padStart(5)}%    ${(r.edgeBps >= 0 ? "+" : "")}${r.edgeBps.toFixed(0).padStart(4)} bps${note}`,
    );
  }

  console.log(`\n  → launch cap  ${usd(recommended)}   (${(targetHedged * 100).toFixed(0)}% hedged)`);
  if (Number.isFinite(neverExceed) && fBreak > 0) {
    console.log(`  → hard ceiling ${usd(neverExceed)}   (below ${(fBreak * 100).toFixed(1)}% hedged the vault is worse than a plain Kamino deposit)`);
  } else {
    // No holder-harm ceiling exists under the hurdle. Say why, rather than
    // printing an infinity and letting someone read it as "no limit".
    console.log(
      `  → no hard ceiling: with the fee hurdle at the lending rate, dilution makes the`,
    );
    console.log(
      `    vault CONVERGE to ${(lendApy * 100).toFixed(2)}% rather than fall below it. Under the old flat fee it`,
    );
    console.log(
      `    turned holder-negative past ${usd(neverExceedFlat)} (${(fBreakFlat * 100).toFixed(1)}% hedged). The cap is now about`,
    );
    console.log(
      `    EARNING the edge, not avoiding harm — matching the benchmark is not a product.`,
    );
  }
  console.log("");
}

main().catch((e) => {
  console.error(`capacity failed: ${e?.message ?? e}`);
  process.exit(1);
});
