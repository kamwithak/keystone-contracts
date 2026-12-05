#!/usr/bin/env npx tsx
/**
 * Refresh scripts/simulations/data/*.csv from Binance public APIs (SOL spot monthly,
 * SOLUSDT perp funding aggregated to monthly APR proxy).
 *
 * Usage: npx tsx scripts/simulations/fetch-data.ts
 */

import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

const ANCHOR_MONTH = process.env.ANCHOR_MONTH ?? "2022-12";

function lastCompletedMonth(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const prev = new Date(Date.UTC(y, m - 1, 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
}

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

async function fetchSolMonthly(): Promise<string> {
  const klines = await httpsGetJson<unknown[][]>(
    "https://api.binance.com/api/v3/klines?symbol=SOLUSDT&interval=1M&limit=80",
  );
  const lastMonth = lastCompletedMonth();
  const lines: string[] = [
    `# Month-end SOL/USD (Binance SOLUSDT 1M kline close). ${ANCHOR_MONTH} anchor through last completed month. Regenerate with fetch-data.ts`,
    "month,usd",
  ];
  for (const k of klines) {
    const t = new Date(Number(k[0]));
    const y = t.getUTCFullYear();
    const mo = String(t.getUTCMonth() + 1).padStart(2, "0");
    const monthKey = `${y}-${mo}`;
    if (monthKey < ANCHOR_MONTH) continue;
    if (monthKey > lastMonth) continue;
    const close = parseFloat(String(k[4]));
    lines.push(`${monthKey},${close}`);
  }
  return lines.join("\n") + "\n";
}

async function fetchFundingMonthly(): Promise<string> {
  const [yStr, mStr] = ANCHOR_MONTH.split("-");
  const start = Date.UTC(parseInt(yStr, 10), parseInt(mStr, 10) - 1, 1);
  const end = Date.now();
  const all: { fundingTime: string; fundingRate: string }[] = [];
  let t = start;
  while (t < end) {
    const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=SOLUSDT&startTime=${t}&limit=1000`;
    const chunk = await httpsGetJson<{ fundingTime: string; fundingRate: string }[]>(url);
    if (!chunk.length) break;
    all.push(...chunk);
    t = parseInt(chunk[chunk.length - 1].fundingTime, 10) + 1;
    await new Promise((r) => setTimeout(r, 120));
  }
  const byMonth = new Map<string, { sum: number; n: number }>();
  for (const f of all) {
    const m = new Date(parseInt(f.fundingTime, 10)).toISOString().slice(0, 7);
    const r = parseFloat(f.fundingRate);
    const cur = byMonth.get(m) ?? { sum: 0, n: 0 };
    cur.sum += r;
    cur.n += 1;
    byMonth.set(m, cur);
  }
  const lastMonth = lastCompletedMonth();
  const lines: string[] = [
    `# Approx annualized funding APR (avg 8h rate * 3 * 365). Binance SOLUSDT perp. ${ANCHOR_MONTH} anchor through last completed month.`,
    "month,apr",
  ];
  const months = [...byMonth.keys()].sort();
  for (const m of months) {
    if (m < ANCHOR_MONTH) continue;
    if (m > lastMonth) continue;
    const { sum, n } = byMonth.get(m)!;
    const avg = sum / n;
    const apr = avg * 3 * 365;
    lines.push(`${m},${apr}`);
  }
  return lines.join("\n") + "\n";
}

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const sol = await fetchSolMonthly();
  fs.writeFileSync(path.join(DATA_DIR, "sol_monthly.csv"), sol, "utf8");
  console.log("Wrote sol_monthly.csv");
  const fund = await fetchFundingMonthly();
  fs.writeFileSync(path.join(DATA_DIR, "funding_monthly_apr.csv"), fund, "utf8");
  console.log("Wrote funding_monthly_apr.csv");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
