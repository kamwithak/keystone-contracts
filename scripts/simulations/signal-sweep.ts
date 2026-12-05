#!/usr/bin/env npx tsx
/**
 * Regime-signal sweep — tunes both knobs of the mode rule against real funding:
 * the threshold and the hysteresis band.
 *
 * The vault runs a short SOL-PERP on Phoenix against an unlevered jitoSOL spot
 * leg when funding pays, and parks USDC in Kamino when it doesn't. Two
 * parameters decide which: the funding threshold, and the band around it.
 *
 * The band is the expensive one. The keeper enters at `threshold + band` and
 * exits at `threshold − band` (scripts/lib/policy.ts `desiredRegime`), and
 * because every crossing pays a round-trip cost, a narrow band churns away more
 * than it captures: at band 0 the 24-month net APY collapses from +5.4% to
 * +0.2% on switch costs alone.
 *
 * Funding stand-in: **daily Binance SOL-perp at face value (×1.0)**. Phoenix
 * only launched Dec 2025, so it has too little history of its own — but it
 * anchors its funding to CEX index feeds, so Binance references the same prices.
 *
 * Signal: a 7-day **EMA**, matching the on-chain
 * `vault.funding_apr_smoothed_bps` that `settle` maintains and the keeper reads.
 * `--smoothing=mean` switches to a rolling mean for comparison.
 *
 *   npm run fund:signal-sweep                                  # band sweep at break-even threshold
 *   npm run fund:signal-sweep -- --grid                         # 2D threshold x band
 *   npm run fund:signal-sweep -- --threshold=0.02               # pin the threshold
 *   npm run fund:signal-sweep -- --start=2025-07-11 --end=2026-07-10
 *   npm run fund:signal-sweep -- --lend=0.0335 --stake=0.07     # live-measured rates
 *   npm run fund:signal-sweep -- --switch=50                    # thin-venue cost sensitivity
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

const arg = (k: string, d?: string) =>
  process.argv.slice(2).find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d;
const num = (k: string, d: number) => {
  const v = arg(k);
  return v === undefined ? d : Number(v);
};

// ── Model constants (override any of them with --flag=value) ──
const STAKE_APY = num("stake", 0.058);
const LEND_APR = num("lend", 0.04);
const MARGIN_FRACTION = num("margin", 0.091);
const PERP_FEE_BPS_PER_SIDE = 5;
const PERF_FEE_BPS = 2000;
const SWITCH_COST_BPS = num("switch", 20);
const SMOOTH_DAYS = num("smooth", 7);
const SMOOTHING = (arg("smoothing", "ema") as "ema" | "mean");

type Mode = "STANDARD" | "PARKED";

function loadCsv(file: string): Map<string, number> {
  const p = path.join(DATA_DIR, file);
  const m = new Map<string, number>();
  if (!fs.existsSync(p)) return m;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("date,") || line.startsWith("month,")) continue;
    const [k, v] = line.split(",");
    const n = parseFloat(v);
    if (Number.isFinite(n)) m.set(k.trim(), n);
  }
  return m;
}

/** Daily funding APR series, Binance at face value. */
function series(start: string, end: string): Array<{ date: string; fundingApr: number }> {
  const daily = loadCsv("binance_funding_daily.csv");
  const monthly = loadCsv("funding_monthly_apr.csv");
  const out: Array<{ date: string; fundingApr: number }> = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const v = daily.get(d) ?? monthly.get(d.slice(0, 7));
    if (v !== undefined) out.push({ date: d, fundingApr: v });
  }
  return out;
}

function smooth(f: number[]): number[] {
  if (SMOOTHING === "mean") {
    return f.map((_, i) => {
      const lo = Math.max(0, i - SMOOTH_DAYS + 1);
      let s = 0;
      for (let k = lo; k <= i; k++) s += f[k];
      return s / (i - lo + 1);
    });
  }
  const alpha = 2 / (SMOOTH_DAYS + 1);
  const out: number[] = [];
  let ema: number | undefined;
  for (const x of f) {
    ema = ema === undefined ? x : ema + alpha * (x - ema);
    out.push(ema);
  }
  return out;
}

function dailyYield(mode: Mode, fundingApr: number): number {
  const dt = 1 / 365;
  if (mode === "PARKED") return LEND_APR * dt;
  const perpDrag = (2 * PERP_FEE_BPS_PER_SIDE) / 10_000;
  return (STAKE_APY + fundingApr - perpDrag) * (1 - MARGIN_FRACTION) * dt;
}

export interface Result {
  apyNet: number;
  apyGross: number;
  parked: number;
  switches: number;
  switchCostPct: number;
  maxDd: number;
}

/** Run the shipped rule: enter at threshold+band, exit at threshold−band. */
function run(
  days: Array<{ fundingApr: number }>,
  thresholdApr: number,
  bandApr: number,
): Result {
  const sm = smooth(days.map((d) => d.fundingApr));
  const enter = thresholdApr + bandApr;
  const exit = thresholdApr - bandApr;

  let navG = 1, navN = 1, peak = 1, hwm = 1, maxDd = 0;
  let mode: Mode = "PARKED";
  let first = true;
  let switches = 0, switchBps = 0, parkedDays = 0;

  for (let i = 0; i < days.length; i++) {
    const want: Mode = mode === "STANDARD" ? (sm[i] >= exit ? "STANDARD" : "PARKED")
                                           : (sm[i] >= enter ? "STANDARD" : "PARKED");
    let r = dailyYield(want, days[i].fundingApr);
    if (!first && want !== mode) {
      r -= SWITCH_COST_BPS / 10_000;
      switchBps += SWITCH_COST_BPS;
      switches++;
    }
    first = false;
    mode = want;
    if (mode === "PARKED") parkedDays++;

    navG *= 1 + r;
    let rn = r;
    const pre = navN * (1 + r);
    if (pre > hwm) {
      const fee = (pre - hwm) * (PERF_FEE_BPS / 10_000);
      rn = (pre - fee) / navN - 1;
      hwm = pre - fee;
    }
    navN *= 1 + rn;
    peak = Math.max(peak, navN);
    maxDd = Math.min(maxDd, navN / peak - 1);
  }

  const years = days.length / 365;
  return {
    apyNet: navN ** (1 / years) - 1,
    apyGross: navG ** (1 / years) - 1,
    parked: parkedDays / days.length,
    switches,
    switchCostPct: switchBps / 100,
    maxDd,
  };
}

const pct = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;

function main(): void {
  const start = arg("start", "2024-07-01")!;
  const end = arg("end", "2026-06-30")!;
  const days = series(start, end);
  if (days.length === 0) {
    console.error("no funding data in that range");
    process.exit(1);
  }

  // Carry break-even: STANDARD beats PARKED when
  //   (STAKE + F − fees)(1−m) >= LEND  =>  F >= LEND/(1−m) − STAKE + fees
  const breakeven = LEND_APR / (1 - MARGIN_FRACTION) - STAKE_APY + (2 * PERP_FEE_BPS_PER_SIDE) / 10_000;
  const pinned = arg("threshold");
  const threshold = pinned !== undefined ? Number(pinned) : Math.max(0, breakeven); // on-chain floor is 0

  console.log(`\nBand sweep — ${start} → ${end} (${(days.length / 365).toFixed(2)}y, ${days.length}d)`);
  console.log(`Funding: Binance daily ×1.0 (CEX-anchored, matches Phoenix's index basis)`);
  console.log(`Model:   stake ${pct(STAKE_APY, 1)} | lend ${pct(LEND_APR, 2)} | margin haircut ${(MARGIN_FRACTION * 100).toFixed(1)}%`);
  console.log(`         ${SWITCH_COST_BPS}bps/switch | 20% perf fee | ${SMOOTH_DAYS}d ${SMOOTHING.toUpperCase()} signal`);
  console.log(`Carry break-even funding: ${pct(breakeven, 2)}  →  threshold used: ${pct(threshold, 2)} (floored at 0)\n`);

  const bands = [0, 0.005, 0.0075, 0.01, 0.0125, 0.015, 0.02, 0.025, 0.03, 0.04, 0.05];
  console.log(`  band |  net APY | gross APY | PARKED% | switches | switch cost | maxDD`);
  console.log(`  -----|----------|-----------|---------|----------|-------------|--------`);
  let best = { band: 0, apyNet: -Infinity };
  const rows: Array<{ band: number; r: Result }> = [];
  for (const band of bands) {
    const r = run(days, threshold, band);
    rows.push({ band, r });
    if (r.apyNet > best.apyNet) best = { band, apyNet: r.apyNet };
    const mark = Math.abs(band - 0.03) < 1e-9 ? "  ← shipped" : "";
    console.log(
      `  ${(band * 10_000).toFixed(0).padStart(4)} | ${pct(r.apyNet).padStart(8)} | ${pct(r.apyGross).padStart(9)} |` +
      ` ${pct(r.parked, 0).padStart(7)} | ${String(r.switches).padStart(8)} | ${r.switchCostPct.toFixed(2).padStart(10)}% |` +
      ` ${pct(r.maxDd, 2).padStart(6)}${mark}`,
    );
  }

  const shipped = rows.find((x) => Math.abs(x.band - 0.03) < 1e-9)!.r;
  console.log(`\n  BEST net APY at band ${(best.band * 10_000).toFixed(0)} bps → ${pct(best.apyNet)}`);
  console.log(`  shipped 300 bps      → ${pct(shipped.apyNet)}   (delta ${pct(best.apyNet - shipped.apyNet)})`);

  // Robustness: a good band should not be a knife-edge.
  const near = rows.filter((x) => x.r.apyNet >= best.apyNet - 0.0025);
  console.log(`  within 25bps of best: bands ${near.map((x) => (x.band * 10_000).toFixed(0)).join(", ")} bps`);

  if (process.argv.includes("--grid")) grid(days, breakeven);
}

/**
 * 2D threshold x band grid.
 *
 * The threshold column is mostly a sanity check on the dynamic rule: the
 * keeper DERIVES it from live lend/stake rates rather than using a constant, so
 * what matters is whether the derived value lands near the empirical optimum.
 */
function grid(days: Array<{ fundingApr: number }>, breakeven: number): void {
  const thresholds = [-0.02, -0.01, 0, 0.01, 0.02, 0.03, 0.04];
  const bands = [0, 0.01, 0.02, 0.03, 0.04, 0.05];

  console.log(`\n  2D grid — net APY by threshold (rows) x band (cols)\n`);
  console.log(`  thresh \\ band |` + bands.map((b) => `${(b * 10_000).toFixed(0)}bps`.padStart(8)).join(" |"));
  console.log(`  --------------|` + bands.map(() => "---------").join("|"));

  let best = { t: 0, b: 0, apy: -Infinity };
  for (const t of thresholds) {
    const cells = bands.map((b) => {
      const r = run(days, t, b);
      if (r.apyNet > best.apy) best = { t, b, apy: r.apyNet };
      return r.apyNet;
    });
    const mark = Math.abs(t - Math.max(0, breakeven)) < 1e-9 ? "  ← derived" : "";
    console.log(
      `  ${pct(t, 1).padStart(13)} |` + cells.map((c) => pct(c).padStart(8)).join(" |") + mark,
    );
  }
  console.log(
    `\n  grid optimum: threshold ${pct(best.t, 1)} + band ${(best.b * 10_000).toFixed(0)}bps → ${pct(best.apy)}`,
  );
  console.log(`  dynamic rule derives threshold ${pct(Math.max(0, breakeven), 2)} (break-even ${pct(breakeven, 2)}, floored at 0)`);
}

main();
