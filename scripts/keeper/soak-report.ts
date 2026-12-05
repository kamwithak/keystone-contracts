#!/usr/bin/env npx tsx
/**
 * Did the keeper actually run unattended? Read-only, sends nothing.
 *
 * Two sources, deliberately independent:
 *
 *   1. THE CHAIN. Every tick sends a `settle`, signed by the keeper key, so the
 *      key's signature history is a record the keeper cannot misreport. Gaps in
 *      it are downtime, and any gap past MAX_NAV_STALENESS_SECONDS is a window
 *      in which deposits and withdrawals reverted `NavStale` — a user-visible
 *      outage, whatever the logs say.
 *   2. THE EVENT FILE (optional). `KEEPER_EVENT_FILE` on the Railway volume:
 *      restarts, failed ticks, warns, errors and alerts — the WHY behind a gap.
 *      Platform log retention can be shorter than the soak; this file is not.
 *
 *   npm run soak:report
 *   npm run soak:report -- --since=2026-10-02T00:00:00Z
 *   npm run soak:report -- --events=./keeper-events.jsonl
 *   npm run soak:report -- --json
 *
 * Incoming transfers to the keeper (a SOL top-up) also appear in its history;
 * they can only shorten a gap, never invent one, so the report errs lenient on
 * gaps and exact on failures.
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, PublicKey, type ConfirmedSignatureInfo } from "@solana/web3.js";
import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { getNetworkConfig } from "../config.js";
import { fetchVaultView, MAX_NAV_STALENESS_SECONDS } from "../lib/vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k: string) => argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
const JSON_OUT = argv.includes("--json");

const INTERVAL_SEC = Number(arg("interval") ?? process.env.KEEPER_INTERVAL ?? "300");
/** A tick is "missed" once the gap passes two intervals plus slack for the tick itself. */
const MISSED_TICK_SEC = INTERVAL_SEC * 2 + 60;

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");
const dur = (sec: number) =>
  sec < 3600 ? `${Math.round(sec / 60)}m` : `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;

interface Gap { from: number; to: number; sec: number }

async function signaturesSince(
  conn: anchor.web3.Connection,
  key: PublicKey,
  sinceSec: number,
): Promise<ConfirmedSignatureInfo[]> {
  const out: ConfirmedSignatureInfo[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(key, { before, limit: 1000 }, "confirmed");
    if (!page.length) break;
    for (const s of page) {
      if (s.blockTime == null) continue;
      if (s.blockTime < sinceSec) return out;
      out.push(s);
    }
    before = page[page.length - 1].signature;
    if (page.length < 1000) break;
  }
  return out;
}

function readEvents(file: string): any[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
}

function countBy<T>(xs: T[], key: (x: T) => string): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
};

async function main(): Promise<void> {
  // getNetworkConfig prints a banner; keep it out of --json.
  const log = console.log;
  if (JSON_OUT) console.log = () => {};
  const cfg = getNetworkConfig();
  console.log = log;

  const idlPath = existsSync(path.join(__dirname, "../../idl/keystone_finance.json"))
    ? path.join(__dirname, "../../idl/keystone_finance.json")
    : path.join(__dirname, "../../target/idl/keystone_finance.json");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const programId = new PublicKey(idl.address);
  const provider = new anchor.AnchorProvider(cfg.connection, new anchor.Wallet(Keypair.generate()), {
    commitment: "confirmed",
  });
  const program = new Program(idl as anchor.Idl, provider);

  const nowSec = Math.floor(Date.now() / 1000);
  const vault = await fetchVaultView(program, programId, nowSec);
  const keeper = vault.authorizedKeeper;

  const eventsFile = arg("events");
  const events = eventsFile ? readEvents(eventsFile) : [];
  const firstStart = events.find((e) => e.msg === "keeper starting")?.ts;
  const sinceSec = Math.floor(
    Date.parse(arg("since") ?? firstStart ?? new Date((nowSec - 30 * 86400) * 1000).toISOString()) / 1000,
  );

  // ── Chain ────────────────────────────────────────────────────────────────
  const sigs = await signaturesSince(cfg.connection, keeper, sinceSec);
  const ok = sigs.filter((s) => s.err == null).map((s) => s.blockTime!).sort((a, b) => a - b);
  const failedTx = sigs.filter((s) => s.err != null);

  const points = [sinceSec, ...ok, nowSec];
  const gaps: Gap[] = [];
  for (let i = 1; i < points.length; i++) {
    const sec = points[i] - points[i - 1];
    if (sec > MISSED_TICK_SEC) gaps.push({ from: points[i - 1], to: points[i], sec });
  }
  const navStale = gaps.filter((g) => g.sec > MAX_NAV_STALENESS_SECONDS);
  const windowSec = nowSec - sinceSec;
  const expectedTicks = Math.floor(windowSec / INTERVAL_SEC);
  const lockedSec = navStale.reduce((n, g) => n + (g.sec - MAX_NAV_STALENESS_SECONDS), 0);

  const lamports = await cfg.connection.getBalance(keeper);

  // ── Events ───────────────────────────────────────────────────────────────
  const ev = events.filter((e) => Date.parse(e.ts) / 1000 >= sinceSec);
  const starts = ev.filter((e) => e.msg === "keeper starting");
  const stops = ev.filter((e) => e.msg === "keeper stopped");
  const failedStarts = ev.filter((e) => e.msg === "keeper failed to start");
  const tickFails = ev.filter((e) => e.msg === "tick failed");
  const ticks = ev.filter((e) => e.msg === "tick complete");
  const dutyFails = ticks.filter((e) => (e.duties_failed ?? 0) > 0);
  const durations = ticks.map((e) => e.duration_ms).filter((x) => typeof x === "number");
  const alerts = ev.filter((e) => e.alert && e.severity !== "resolve");
  const errors = ev.filter((e) => e.level === "error");
  const warns = ev.filter((e) => e.level === "warn" && !e.alert);

  // ── Findings ─────────────────────────────────────────────────────────────
  const findings: string[] = [];
  for (const g of navStale) {
    findings.push(`user paths locked (NavStale) ${iso(g.from + MAX_NAV_STALENESS_SECONDS)} → ${iso(g.to)} (${dur(g.sec - MAX_NAV_STALENESS_SECONDS)})`);
  }
  const shortGaps = gaps.filter((g) => g.sec <= MAX_NAV_STALENESS_SECONDS);
  if (shortGaps.length) {
    findings.push(`${shortGaps.length} missed-tick gap(s) short of NavStale, longest ${dur(Math.max(...shortGaps.map((g) => g.sec)))}`);
  }
  if (failedTx.length) findings.push(`${failedTx.length} keeper transaction(s) failed on-chain`);
  // The first start is the deploy; every one after it is a restart, and a
  // restart during a hands-off soak is either a crash or an intervention.
  if (starts.length > 1) findings.push(`${starts.length - 1} restart(s) after the first start`);
  if (failedStarts.length) findings.push(`${failedStarts.length} failed start(s)`);
  if (tickFails.length) findings.push(`${tickFails.length} failed tick(s)`);
  if (errors.length) findings.push(`${errors.length} error line(s)`);
  for (const [k, n] of countBy(alerts, (e) => `${e.alert} (${e.severity})`)) {
    findings.push(`alert ${k} raised ${n}×`);
  }
  if (vault.paused) findings.push("vault is paused right now");
  if (vault.navStale) findings.push(`NAV is stale right now (${dur(vault.navAgeSeconds)} old)`);

  const report = {
    network: cfg.network,
    vault: vault.address.toBase58(),
    keeper: keeper.toBase58(),
    window: { since: iso(sinceSec), until: iso(nowSec), days: +(windowSec / 86400).toFixed(2) },
    chain: {
      settles_ok: ok.length,
      expected_ticks: expectedTicks,
      coverage: expectedTicks ? +Math.min(1, ok.length / expectedTicks).toFixed(4) : null,
      failed_tx: failedTx.map((s) => ({ at: iso(s.blockTime!), signature: s.signature, err: s.err })),
      missed_tick_gaps: gaps.map((g) => ({ from: iso(g.from), to: iso(g.to), length: dur(g.sec) })),
      longest_gap: gaps.length ? dur(Math.max(...gaps.map((g) => g.sec))) : "none",
      nav_stale_windows: navStale.length,
      user_paths_locked: dur(lockedSec),
      keeper_sol: lamports / 1e9,
      nav_age_now: dur(vault.navAgeSeconds),
      paused_now: vault.paused,
    },
    events: eventsFile
      ? {
          file: eventsFile,
          starts: starts.map((e) => e.ts),
          stops: stops.map((e) => e.ts),
          failed_starts: failedStarts.map((e) => ({ at: e.ts, error: e.error })),
          ticks_logged: ticks.length,
          ticks_with_failed_duty: dutyFails.length,
          tick_failures: tickFails.length,
          max_consecutive_tick_failures: Math.max(0, ...tickFails.map((e) => e.consecutive_failures ?? 0)),
          tick_ms: { p50: pct(durations, 0.5), p95: pct(durations, 0.95), max: Math.max(0, ...durations) },
          alerts: countBy(alerts, (e) => `${e.alert} (${e.severity})`),
          errors: countBy(errors, (e) => e.msg).slice(0, 10),
          warns: countBy(warns, (e) => e.msg).slice(0, 10),
        }
      : null,
    findings,
    verdict: findings.length ? "FINDINGS" : "CLEAN",
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const c = report.chain;
  console.log(`\nksUSD keeper soak — ${report.network}`);
  console.log("─".repeat(66));
  console.log(`  window        ${report.window.since} → ${report.window.until}  (${report.window.days} days)`);
  console.log(`  keeper        ${report.keeper}   ${c.keeper_sol.toFixed(4)} SOL left`);
  console.log(`\n  ON-CHAIN (independent of the keeper's own logs)`);
  console.log(`    settles landed       ${c.settles_ok} of ~${c.expected_ticks} expected  (${((c.coverage ?? 0) * 100).toFixed(1)}%)`);
  console.log(`    failed transactions  ${c.failed_tx.length}`);
  console.log(`    missed-tick gaps     ${gaps.length}   longest ${c.longest_gap}`);
  console.log(`    NavStale windows     ${c.nav_stale_windows}   users locked out for ${c.user_paths_locked} total`);
  console.log(`    right now            NAV ${c.nav_age_now} old · ${c.paused_now ? "PAUSED" : "not paused"}`);
  for (const g of gaps.slice(0, 15)) {
    console.log(`      gap ${iso(g.from)} → ${iso(g.to)}  ${dur(g.sec)}${g.sec > MAX_NAV_STALENESS_SECONDS ? "  ← NavStale" : ""}`);
  }
  if (gaps.length > 15) console.log(`      … ${gaps.length - 15} more (--json for all)`);
  for (const f of c.failed_tx.slice(0, 10)) console.log(`      failed ${f.at}  ${f.signature}`);

  const e = report.events;
  if (e) {
    console.log(`\n  EVENT FILE  ${e.file}`);
    console.log(`    starts               ${e.starts.length}${e.starts.length ? `  (${e.starts.join(", ")})` : ""}`);
    console.log(`    ticks logged         ${e.ticks_logged}   with a failed duty: ${e.ticks_with_failed_duty}`);
    console.log(`    tick failures        ${e.tick_failures}   worst streak: ${e.max_consecutive_tick_failures}`);
    console.log(`    tick duration        p50 ${e.tick_ms.p50}ms · p95 ${e.tick_ms.p95}ms · max ${e.tick_ms.max}ms`);
    const list = (title: string, xs: Array<[string, number]>) => {
      if (!xs.length) return;
      console.log(`    ${title}`);
      for (const [k, n] of xs) console.log(`      ${String(n).padStart(5)}×  ${k}`);
    };
    list("alerts", e.alerts);
    list("errors", e.errors);
    list("warnings", e.warns);
  } else {
    console.log(`\n  (no --events file — restarts, errors and alerts not included)`);
  }

  console.log(`\n  VERDICT  ${report.verdict}`);
  for (const f of findings) console.log(`    • ${f}`);
  console.log("");
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
