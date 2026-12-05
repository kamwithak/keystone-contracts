/**
 * Daily SOL-USDT perp OHLC from Binance -> data/sol_daily_ohlc.csv
 *
 * Written to settle a claim the repo has been repeating without a source: "a
 * 10x short liquidates on a 5% adverse move, which SOL made on 139 of the last
 * 730 days" (KSUSD_PRD.md, add_margin.rs, margin-health.ts, PRE_MAINNET_AUDIT.md).
 * Nothing in the repo could reproduce 139/730 — sol_monthly.csv is month-end
 * closes, so there was no intraday range to count against.
 *
 * The short is the leg that liquidates, so the adverse direction is SOL UP.
 * We record the intraday high relative to the previous close, which is what a
 * short's margin actually faces during the day.
 *
 *   npm run fund:fetch-sol
 *
 * Public endpoint, no auth, 1500 klines per call.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, "data", "sol_daily_ohlc.csv");
const URL_BASE = "https://fapi.binance.com/fapi/v1/klines?symbol=SOLUSDT&interval=1d&limit=1500";
const ANCHOR = process.env.ANCHOR ?? "2022-01-01";

type Kline = [number, string, string, string, string, ...unknown[]];

async function main(): Promise<void> {
  let start = Date.parse(ANCHOR);
  const rows: { date: string; open: number; high: number; low: number; close: number }[] = [];
  for (;;) {
    const res = await fetch(`${URL_BASE}&startTime=${start}`);
    if (!res.ok) throw new Error(`binance ${res.status}: ${await res.text()}`);
    const batch = (await res.json()) as Kline[];
    if (!batch.length) break;
    for (const k of batch) {
      rows.push({
        date: new Date(k[0]).toISOString().slice(0, 10),
        open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
      });
    }
    console.log(`  fetched ${rows.length} rows, up to ${rows[rows.length - 1].date}`);
    if (batch.length < 1500) break;
    start = batch[batch.length - 1][0] + 86_400_000;
  }
  const seen = new Set<string>();
  const uniq = rows.filter((r) => !seen.has(r.date) && seen.add(r.date));
  const head = [
    "# Daily SOL-USDT perp OHLC (Binance fapi /klines, interval=1d).",
    "# Exists to make the liquidation-frequency claim reproducible; see stress.ts.",
    `# Coverage: ${uniq[0].date} -> ${uniq[uniq.length - 1].date}. Regenerate with fetch-binance-daily-sol.ts`,
    "date,open,high,low,close",
  ].join("\n");
  fs.writeFileSync(OUT, `${head}\n${uniq.map((r) => `${r.date},${r.open},${r.high},${r.low},${r.close}`).join("\n")}\n`);
  console.log(`\nWrote ${OUT} — ${uniq.length} days`);
}
main().catch((e) => { console.error(e); process.exit(1); });
