#!/usr/bin/env npx tsx
/**
 * Fetch Drift SOL-PERP funding history from Drift's public S3 archive and
 * aggregate to a DAILY APR CSV.
 *
 * WHY THIS EXISTS
 * Every funding input in the backtest is Binance (`binance_funding_daily.csv`,
 * `funding_monthly_apr.csv`), scaled by a hand-set factor — SCALE_POS/SCALE_NEG
 * = 0.10 in backtest-v2-daily.ts — that stands for "what a Solana on-chain book
 * pays relative to a mature CEX book". That factor came from a spot reading of
 * Phoenix's median hourly funding, and the deck calls it the softest input in
 * the model.
 *
 * Drift was the largest on-chain SOL-PERP book on Solana and its archive is
 * still public. Pairing it against the Binance series over the overlap turns
 * that 0.10x from an assumption into a measurement.
 *
 * COVERAGE, AND ITS LIMIT
 * The archive runs 2022-11-04 -> 2025-01-08 and then stops. Drift itself kept
 * trading until the April 2026 exploit (it relaunched as Velocity in Q3 2026),
 * but the published archive does not cover that tail. So this series calibrates
 * the scale factor; it does not extend the backtest window.
 *
 * CONVENTION
 * Drift's fundingRate is PRICE-denominated, so the fractional hourly rate is
 * fundingRate / oraclePriceTwap. This is the same correction locked by
 * `layout_tests` in drift_cpi.rs (getting it wrong overstates APR ~84x).
 * Annualized to match the Binance CSVs, which use mean(rate) x periods/yr:
 *
 *   daily apr = mean(fundingRate / oraclePriceTwap on that UTC day) x 24 x 365
 *
 * Source: https://drift-historical-data-v2.s3.eu-west-1.amazonaws.com (public, no auth)
 * Output: scripts/simulations/data/drift_funding_daily.csv  (columns: date,apr,n_records)
 *
 * Usage: npx tsx scripts/simulations/fetch-drift-daily-funding.ts
 */

import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as zlib from "zlib";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

const BUCKET = "https://drift-historical-data-v2.s3.eu-west-1.amazonaws.com";
const PROGRAM = "dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH";
const MARKET = process.env.MARKET ?? "SOL-PERP";
const PREFIX = `program/${PROGRAM}/market/${MARKET}/fundingRateRecords`;

const PERIODS_PER_YEAR = 24 * 365; // Drift funding settles hourly
const CONCURRENCY = 8;

function get(url: string, gunzip: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`http ${res.statusCode} for ${url}`));
        }
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          if (!gunzip) return resolve(body);
          zlib.gunzip(body, (e, out) => (e ? reject(e) : resolve(out)));
        });
      })
      .on("error", reject);
  });
}

/** Walk the bucket listing for every daily object under the funding prefix. */
async function listKeys(): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const url =
      `${BUCKET}/?list-type=2&prefix=${encodeURIComponent(PREFIX + "/")}&max-keys=1000` +
      (token ? `&continuation-token=${encodeURIComponent(token)}` : "");
    const xml = (await get(url, false)).toString("utf8");
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    token = xml.includes("<IsTruncated>true</IsTruncated>") && next ? next[1] : undefined;
  } while (token);
  return keys.sort();
}

interface Day {
  date: string;
  apr: number;
  n: number;
}

/**
 * One archive object = one UTC day of hourly funding records.
 * Rows whose oracle TWAP is missing or zero are dropped rather than divided by.
 */
function parseDay(key: string, csv: string): Day | null {
  const lines = csv.split("\n").filter((l) => l.trim());
  if (lines.length < 2) return null;
  const cols = lines[0].split(",");
  const iRate = cols.indexOf("fundingRate");
  const iTwap = cols.indexOf("oraclePriceTwap");
  if (iRate < 0 || iTwap < 0) return null;

  const rates: number[] = [];
  for (const line of lines.slice(1)) {
    const f = line.split(",");
    const rate = parseFloat(f[iRate]);
    const twap = parseFloat(f[iTwap]);
    if (!Number.isFinite(rate) || !Number.isFinite(twap) || twap === 0) continue;
    rates.push(rate / twap); // price-denominated -> fractional hourly rate
  }
  if (!rates.length) return null;

  const ymd = key.slice(-8); // .../2024/20240615
  const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
  return { date, apr: mean * PERIODS_PER_YEAR, n: rates.length };
}

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  console.log(`listing ${MARKET} funding records...`);
  const keys = await listKeys();
  console.log(`  ${keys.length} daily objects`);
  if (!keys.length) throw new Error("archive listing returned nothing — did the bucket move?");

  const days: Day[] = [];
  let done = 0;
  for (let i = 0; i < keys.length; i += CONCURRENCY) {
    const batch = keys.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async (k) => parseDay(k, (await get(`${BUCKET}/${k}`, true)).toString("utf8"))),
    );
    for (const s of settled) if (s.status === "fulfilled" && s.value) days.push(s.value);
    done += batch.length;
    if (done % 200 < CONCURRENCY) console.log(`  ${done}/${keys.length}`);
  }

  days.sort((a, b) => a.date.localeCompare(b.date));
  const out = path.join(DATA_DIR, "drift_funding_daily.csv");
  const header = [
    `# Drift ${MARKET} daily funding APR. apr = mean(fundingRate / oraclePriceTwap on that UTC day) x 24 x 365.`,
    `# fundingRate is PRICE-denominated — dividing by the oracle TWAP is required (see drift_cpi.rs layout_tests).`,
    `# Source: ${BUCKET}/${PREFIX}`,
    `# Archive coverage stops 2025-01-08; Drift traded past that but did not publish it.`,
    `# Same annualization convention as binance_funding_daily.csv (mean rate x periods/yr).`,
    "date,apr,n_records",
  ].join("\n");
  fs.writeFileSync(out, `${header}\n${days.map((d) => `${d.date},${d.apr.toFixed(6)},${d.n}`).join("\n")}\n`);

  const aprs = days.map((d) => d.apr);
  const mean = aprs.reduce((a, b) => a + b, 0) / aprs.length;
  console.log(`\nwrote ${days.length} days -> ${path.relative(process.cwd(), out)}`);
  console.log(`  range   ${days[0].date} .. ${days[days.length - 1].date}`);
  console.log(`  mean    ${(mean * 100).toFixed(2)}% APR`);
  console.log(`  positive days ${((aprs.filter((a) => a > 0).length / aprs.length) * 100).toFixed(1)}%`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
