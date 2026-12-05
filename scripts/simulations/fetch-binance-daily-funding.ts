#!/usr/bin/env npx tsx
/**
 * Fetch Binance SOLUSDT-perp funding history and aggregate to a DAILY APR CSV.
 *
 * Companion to fetch-data.ts (which produces the monthly proxy). This is the
 * higher-resolution version used to replace the monthly Binance fallback in
 * backtest-v2-daily.ts, so the synthetic portion of the window (pre-2022-11 and
 * the full SOL-perp funding history) is modelled on real daily
 * funding instead of a single monthly average.
 *
 * Why daily matters: the 7-day mode-classification smoother and the parked/basis
 * split both depend on intra-month funding swings that a monthly mean erases.
 *
 * Convention (MUST match fetch-data.ts so the monthly and daily series stay
 * valid): daily apr = mean(8h fundingRate on that UTC day) × 3 × 365.
 *
 * Source: https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT (public, no auth).
 * Output: scripts/simulations/data/binance_funding_daily.csv  (columns: date,apr,n_records)
 *
 * Usage: npx tsx scripts/simulations/fetch-binance-daily-funding.ts
 */

import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

const ANCHOR = process.env.ANCHOR ?? "2022-01-01";

function httpsGetJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(d) as T);
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const start = Date.parse(ANCHOR + "T00:00:00Z");
  const end = Date.now();

  const all: { fundingTime: number; fundingRate: number }[] = [];
  let t = start;
  while (t < end) {
    const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT&startTime=${t}&limit=1000`;
    const chunk = await httpsGetJson<{ fundingTime: string; fundingRate: string }[]>(url);
    if (!chunk.length) break;
    for (const c of chunk) {
      all.push({ fundingTime: parseInt(c.fundingTime, 10), fundingRate: parseFloat(c.fundingRate) });
    }
    const lastTime = parseInt(chunk[chunk.length - 1].fundingTime, 10);
    if (lastTime + 1 <= t) break; // no forward progress
    t = lastTime + 1;
    if (all.length % 5000 < 1000) console.error(`  fetched ${all.length} records, up to ${new Date(lastTime).toISOString().slice(0, 10)}`);
    await new Promise((r) => setTimeout(r, 120));
  }

  // Bucket by UTC day: apr = mean(8h rate) × 3 × 365.
  const byDate = new Map<string, { sum: number; n: number }>();
  for (const f of all) {
    const d = new Date(f.fundingTime).toISOString().slice(0, 10);
    const cur = byDate.get(d) ?? { sum: 0, n: 0 };
    cur.sum += f.fundingRate;
    cur.n += 1;
    byDate.set(d, cur);
  }

  const dates = [...byDate.keys()].sort();
  const out: string[] = [
    `# Binance SOLUSDT-perp daily funding APR. apr = mean(8h fundingRate on that UTC day) × 3 × 365.`,
    `# Source: https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT`,
    `# Same annualization convention as funding_monthly_apr.csv.`,
    `# Coverage: ${dates[0]} → ${dates[dates.length - 1]}. Regenerate with fetch-binance-daily-funding.ts`,
    `date,apr,n_records`,
  ];
  for (const d of dates) {
    const { sum, n } = byDate.get(d)!;
    const apr = (sum / n) * 3 * 365;
    out.push(`${d},${apr.toFixed(6)},${n}`);
  }
  const outPath = path.join(DATA_DIR, "binance_funding_daily.csv");
  fs.writeFileSync(outPath, out.join("\n") + "\n", "utf8");
  console.error(`\nWrote ${outPath} — ${dates.length} days from ${dates[0]} to ${dates[dates.length - 1]}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
