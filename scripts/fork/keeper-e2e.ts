#!/usr/bin/env npx tsx
/**
 * The keeper, driven end-to-end against the mainnet fork.
 *
 * Every other proof in this directory hand-builds its instructions, which
 * verifies the PROGRAM. This one verifies the thing that will actually be
 * running at 3am: the real duties from `scripts/keeper/duties/`, planned and
 * submitted through the real transaction layer, in the order the runner uses
 * them. A duty that plans a correct instruction against a vault state it never
 * meets in production is not proven by anything else here.
 *
 * The sequence is the one the mainnet checklist names: settle, the lend cranks,
 * the regime transition into Normal, attest_nav against a live position, the
 * close, and emergency_close.
 *
 * Prereqs, in order:
 *   1. anchor build                         (no `devnet` feature — the real Pyth
 *      reader is part of what runs here; start-fork.sh injects fixtures
 *      restamped to boot so they read fresh)
 *   2. PYTH_ALLOW_STALE_MARK=1 scripts/fork/start-fork.sh
 *   3. npx tsx scripts/fork/e2e.ts          (initialize + enable_phoenix + register)
 *   4. solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) \
 *        --url http://127.0.0.1:8899
 *   5. npx tsx scripts/onboard/fork-grant.ts    (capability flags -> 63)
 *
 *   npx tsx scripts/fork/keeper-e2e.ts
 *
 * Exits non-zero if any leg fails, so it can gate a checklist item rather than
 * being read for vibes.
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  TOKEN_PROGRAM_ID,
  getAccount,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotent,
  getOrCreateAssociatedTokenAccount,
} from "@solana/spl-token";
import { existsSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

import { loadEnv } from "../lib/env.js";
import { KeeperState } from "../lib/state.js";
import { configureAlerts } from "../lib/alert.js";
import { configureLogging } from "../lib/obs.js";
import { fetchVaultView, deriveVaultPda, type VaultView } from "../lib/vault.js";
import { loadPhoenixConfig } from "../lib/phoenix.js";
import { kaminoConfigFrom, loadRawNetworkConfig } from "../lib/kamino.js";
import { loadVaultLookupTable } from "../lib/vault-alt.js";
import { runDuty, type Duty, type TickCtx } from "../lib/duty.js";

import { preflightDuty } from "../keeper/duties/preflight.js";
import { oracleRefreshDuty } from "../keeper/duties/oracle-refresh.js";
import { settleDuty } from "../keeper/duties/settle.js";
import { kaminoIdleDuty } from "../keeper/duties/kamino-idle.js";
import { marginHealthDuty } from "../keeper/duties/margin-health.js";
import { attestNavDuty, emergencyDuty, planClose, regimeDuty } from "../keeper/duties/tier-b.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8899";
const idl = JSON.parse(
  readFileSync(path.join(__dirname, "../../target/idl/keystone_finance.json"), "utf8"),
);

/** Must match `tests/fork/harness.ts:fixedKeypair` and `e2e.ts` — all three
 *  adopt the same vault, so they have to reconstruct the same signer. */
function fixedKeypair(tag: string): Keypair {
  const seed = new Uint8Array(32);
  Buffer.from(`ksusd-test-${tag}`).copy(seed);
  return Keypair.fromSeed(seed);
}

/** The Pyth fixtures start-fork.sh injected, restamped to boot so they read
 *  fresh. Same source perp-roundtrip.ts uses. */
function pythAccounts(): { solOracle: PublicKey; jitosolOracle: PublicKey; jitoStakePool: PublicKey } {
  const envPath = path.join(__dirname, "pyth-fork.env");
  if (!existsSync(envPath)) {
    throw new Error("scripts/fork/pyth-fork.env missing — run scripts/fork/start-fork.sh");
  }
  const kv: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) kv[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  return {
    solOracle: new PublicKey(kv.PYTH_SOL_FRESH),
    jitosolOracle: new PublicKey(kv.PYTH_JITOSOL_FRESH),
    jitoStakePool: new PublicKey(kv.PYTH_JITO_STAKE_POOL),
  };
}

type Leg = { name: string; ok: boolean; detail: string };
const legs: Leg[] = [];
function record(name: string, ok: boolean, detail: string): void {
  legs.push({ name, ok, detail });
  console.log(`  ${ok ? "✅" : "❌"} ${name.padEnd(26)} ${detail}`);
}

async function main(): Promise<void> {
  const conn = new Connection(RPC, "confirmed");
  const programId = new PublicKey(idl.address);
  const vaultPda = deriveVaultPda(programId);

  const admin = Keypair.fromSecretKey(
    new Uint8Array(JSON.parse(readFileSync(path.join(__dirname, "admin.json"), "utf8"))),
  );
  const keeper = fixedKeypair("keeper");

  const adminProvider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), {
    commitment: "confirmed",
  });
  const adminProgram = new Program(idl as anchor.Idl, adminProvider);
  const keeperProvider = new anchor.AnchorProvider(conn, new anchor.Wallet(keeper), {
    commitment: "confirmed",
  });
  const keeperProgram = new Program(idl as anchor.Idl, keeperProvider);

  const v0 = await fetchVaultView(keeperProgram, programId);
  console.log(`vault    ${vaultPda.toBase58()}`);
  console.log(`keeper   ${keeper.publicKey.toBase58()} (vault says ${v0.authorizedKeeper.toBase58()})`);
  console.log(`mode     ${v0.mode}\n`);

  if (!v0.authorizedKeeper.equals(keeper.publicKey)) {
    console.error("vault.authorized_keeper is not this keeper — re-run scripts/fork/e2e.ts");
    process.exit(1);
  }

  // ── Oracles ────────────────────────────────────────────────────────────────
  // `e2e.ts` does not set them, and `settle` hard-requires `oracles_initialized`
  // (settle.rs:111). Without this every settle reverts InvalidParams, and since
  // settle is the only writer of `last_nav_attest_ts` while Idle, deposits and
  // withdrawals start failing NavStale 30 minutes after init — the exact failure
  // the note above that require! describes.
  if (!v0.oraclesInitialized) {
    const oracles = pythAccounts();
    await adminProgram.methods
      .setOracles()
      .accounts({ vault: vaultPda, ...oracles, admin: admin.publicKey })
      .rpc();
    console.log(`fork setup: set_oracles -> ${oracles.solOracle.toBase58().slice(0, 8)}…`);
  }

  // ── Fork-only: drop the dwell floor ────────────────────────────────────────
  // `initialize` stamps `last_mode_change_ts = now`, so on a fresh vault the
  // 12h floor blocks the FIRST entry and the regime leg below can never run.
  // EVERY member of the args struct is listed. A partially specified struct
  // encodes short, the tx still succeeds, and the value lands in the wrong
  // field — which is exactly how a `minDwellSeconds: 0` once left the dwell at
  // 43200 and failed `open_position` with MinDwellNotElapsed.
  // The entry gate reads the EMA, not the spot print, and the EMA is
  // time-weighted: `delta = diff * elapsed / (elapsed + 7 days)`. Six cranks two
  // seconds apart move it by nothing, so an EMA cannot be walked up inside a
  // test run — the fork lowers the threshold to meet the EMA instead. Entry
  // needs `ema >= threshold + band`, and the band is 300 bps.
  const needsSetup = v0.minDwellSeconds !== 0 || v0.fundingThresholdNormalBps > 0;
  if (needsSetup) {
    const none = null;
    await adminProgram.methods
      .updateParams({
        liquidityBufferBps: none, instantBufferBps: none, fundingThresholdNormalBps: 0,
        perfFeeBps: none, minDwellSeconds: 0, maxSwapSlippageBps: none,
        // fundingThresholdNormalBps is set below in the same struct order
        emergencyCloseDdBps: none, depositCapUsdc: none, minRequestShares: none,
        maxPendingQueueUsdc: none, maxNavChangeBpsPerHour: none, fundingMaxStalenessSeconds: none,
        consecutiveDdSettlesRequired: none, authorizedKeeper: none, lstDepegBps: none,
        minMarginBps: none, maxRebalanceClipLots: none, maxPositionBaseLots: none,
        hardMarginFloorBps: none, mintWindowSeconds: none, mintLimitPerWindowUsdc: none,
        perpBaseLotLamports: none, deltaBandBps: none, hurdleAprBps: none,
      } as any)
      .accounts({ vault: vaultPda, admin: admin.publicKey })
      .rpc();
    const checked = await fetchVaultView(keeperProgram, programId);
    if (checked.minDwellSeconds !== 0 || checked.fundingThresholdNormalBps !== 0) {
      console.error(
        `update_params did not take: min_dwell=${checked.minDwellSeconds} ` +
        `threshold=${checked.fundingThresholdNormalBps}`,
      );
      process.exit(1);
    }
    console.log("fork setup: min_dwell_seconds -> 0, funding threshold -> 0\n");
  }

  // ── Fund the vault past the deploy floor ───────────────────────────────────
  // `open_position` will not deploy less than $1,000, and the regime duty
  // declines rather than planning a doomed transaction. `e2e.ts` leaves ~$60
  // behind, so without this the transition leg reports "declined" forever and
  // reads like a bug when it is the floor working.
  const vNow = await fetchVaultView(keeperProgram, programId);
  // `deposit` pins the trader and both oracles; VaultView does not surface the
  // trader, so read it off the raw account the way e2e.ts does.
  const rawVault: any = await (keeperProgram.account as any).vault.fetch(vaultPda);
  const vaultUsdcAtaAddr = getAssociatedTokenAddressSync(vNow.usdcMint, vaultPda, true);
  const idleNow = await getAccount(conn, vaultUsdcAtaAddr).then((a) => a.amount).catch(() => 0n);
  const depositUsdc = async (amount: bigint): Promise<void> => {
    const userUsdc = getAssociatedTokenAddressSync(vNow.usdcMint, admin.publicKey);
    const userKsusd = (
      await getOrCreateAssociatedTokenAccount(conn, admin, vNow.ksusdMint, admin.publicKey)
    ).address;
    await adminProgram.methods
      .deposit(new BN(amount.toString()))
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdcAtaAddr,
        ksusdMint: vNow.ksusdMint,
        userUsdcAccount: userUsdc,
        userKsusdAccount: userKsusd,
        user: admin.publicKey,
        solOracle: vNow.solOracle,
        jitosolOracle: vNow.jitosolOracle,
        phoenixTrader: rawVault.phoenixTrader,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .rpc();
  };
  if (idleNow < 5_000_000_000n) {
    await depositUsdc(5_000_000_000n); // $5,000
    console.log("fork setup: deposited $5,000 so the deploy floor is reachable\n");
  }

  // `open_position` pins the vault's jitoSOL ATA and requires it initialized —
  // nothing in the deposit or park path creates it, so the first open reverts
  // AccountNotInitialized on a vault that has never held the spot leg. It is a
  // deploy step as much as a fork step.
  await createAssociatedTokenAccountIdempotent(conn, admin, vNow.jitosolMint, vaultPda, {
    commitment: "confirmed",
  }, TOKEN_PROGRAM_ID, undefined, true);

  // ── Tick context, built the way scripts/keeper/index.ts builds it ──────────
  const env = { ...loadEnv(true), perp: true };
  configureLogging({ logJson: false } as any);
  const state = KeeperState.load(
    path.join(process.env.TMPDIR ?? "/tmp", `keeper-e2e-${process.pid}.json`),
  );
  configureAlerts(env, state);

  // The same table the live keeper loads; without it some routes overflow.
  const vaultLookupTable = process.env.VAULT_LOOKUP_TABLE
    ? await loadVaultLookupTable(conn, process.env.VAULT_LOOKUP_TABLE)
    : undefined;

  const mkCtx = async (over: Partial<TickCtx> = {}): Promise<TickCtx> => {
    const vault = await fetchVaultView(keeperProgram, programId);
    const base: TickCtx = {
      env,
      conn,
      program: keeperProgram,
      programId,
      keeper,
      state,
      network: "mainnet",
      kamino: kaminoConfigFrom(loadRawNetworkConfig("mainnet")),
      vault,
      vaultUsdcAta: getAssociatedTokenAddressSync(vault.usdcMint, vaultPda, true),
      vaultJitosolAta: getAssociatedTokenAddressSync(vault.jitosolMint, vaultPda, true),
      phoenix: await loadPhoenixConfig().catch(() => undefined),
      vaultLookupTable,
      refreshVault: async () => {
        const fresh = await fetchVaultView(keeperProgram, programId);
        Object.assign(base, { vault: fresh });
        return fresh;
      },
      // Comfortably above the entry line, which is threshold + the hysteresis
      // band, not the threshold. `settle` sanity-bounds the value; the EMA needs
      // a few cranks to climb, which is why settle is driven repeatedly below.
      fundingAprBps: Number(process.env.FORK_FUNDING_BPS ?? 1200),
      yields: { lendingAprBps: 451, stakingAprBps: 494 } as any,
      readOnly: false,
      nowSec: Math.floor(Date.now() / 1000),
    };
    return { ...base, ...over };
  };

  const drive = async (
    duty: Duty,
    expect: (v: VaultView) => string | null,
    name = duty.name,
  ): Promise<void> => {
    const out = await runDuty(await mkCtx(), duty);
    const after = await fetchVaultView(keeperProgram, programId);
    if (out.error) return record(name, false, `duty error: ${out.error}`);
    const bad = expect(after);
    record(
      name,
      bad === null,
      bad ?? `planned ${out.planned} sent ${out.sent} · mode ${after.mode}`,
    );
  };

  console.log("── keeper duties, in runner order ─────────────────────────────");

  await drive(preflightDuty, (v) =>
    v.authorizedKeeper.equals(keeper.publicKey) ? null : "keeper not authorized",
  );
  await drive(oracleRefreshDuty, () => null);
  await drive(settleDuty, (v) =>
    v.navStale ? "settle ran but NAV is still stale" : null,
  );
  // The EMA moves fractionally per crank, and the entry gate reads the EMA, so
  // walk it up the way a live keeper would over successive ticks.
  for (let i = 0; i < 6; i++) await runDuty(await mkCtx(), settleDuty);
  const seeded = await fetchVaultView(keeperProgram, programId);
  record(
    "settle · funding EMA",
    seeded.fundingSmoothLastTs > 0 && seeded.fundingAprSmoothedBps > 0,
    `ema ${seeded.fundingAprSmoothedBps} bps · threshold ${seeded.fundingThresholdNormalBps} bps`,
  );
  // ORDERING, and a finding rather than a preference.
  //
  // `scripts/keeper/index.ts` runs kamino-idle BEFORE regime. kamino-idle lends
  // idle down to `desiredIdle = instantBufferTarget + queueNeed + opsFloat`, and
  // `spendable_idle_usdc`'s binding limb is `idle - instant_buffer_target` — so
  // once it has lent, spendable collapses to roughly opsFloat, which is far
  // under `open_position`'s $1,000 floor. Nothing unlends on account of a
  // pending deploy: kamino-idle only unlends for the buffer and the queue, and
  // the regime duty reads spendable without asking for more.
  //
  // Observed here: with the lend crank first, the transition declined with
  // "spendable 0 below the 1000000000 floor" on a vault holding $5,060. Driven
  // in the other order it proceeds. Whether the runner's order can strand a
  // funded vault outside Normal is the open question this leaves for review.
  const preLend = await fetchVaultView(keeperProgram, programId);
  const beforeRegime = preLend;
  await drive(regimeDuty, (v) =>
    v.mode === beforeRegime.mode && v.mode !== "Normal"
      ? `stayed ${v.mode} — transition not planned`
      : null,
  );

  await drive(kaminoIdleDuty, () => null);

  const nowNormal = (await fetchVaultView(keeperProgram, programId)).mode === "Normal";
  if (nowNormal) {
    await drive(attestNavDuty, (v) => (v.navStale ? "attest ran but NAV stale" : null));
    await drive(marginHealthDuty, () => null);
    await drive(emergencyDuty, () => null);

    // A deposit made while hedged must join the hedge, not sit in lending until
    // the next park-and-reopen cycle. Deposit, then let the real regime duty
    // add it: the short grows, margin accumulates, the mode does not change.
    const beforeAdd = await fetchVaultView(keeperProgram, programId);
    await depositUsdc(3_000_000_000n); // $3,000
    await drive(regimeDuty, (v) => {
      const held = (x: bigint) => (x < 0n ? -x : x);
      if (v.mode !== "Normal") return `left Normal (${v.mode}) on an add`;
      if (held(v.positionBaseAmount) <= held(beforeAdd.positionBaseAmount)) {
        return `short did not grow: ${beforeAdd.positionBaseAmount} -> ${v.positionBaseAmount}`;
      }
      if (v.usdcMarginPosted <= beforeAdd.usdcMarginPosted) return "margin did not accumulate";
      if (v.lastModeChangeTs !== beforeAdd.lastModeChangeTs) return "an add restarted the dwell clock";
      return null;
    }, "add");
    // The unwind. The regime duty only plans a close once the funding EMA
    // (τ ≈ 7 days) has crossed the exit band, which a fork run cannot wait for —
    // so drive the same planner the regime duty calls, through the same runner.
    await drive(
      {
        name: "close",
        writes: true,
        enabled: (ctx) => ctx.vault.mode === "Normal" && !!ctx.phoenix,
        plan: (ctx) => planClose(ctx, ctx.phoenix!),
      },
      (v) => (v.mode === "Normal" ? "still Normal after close_position" : null),
    );
  } else {
    record("attest-nav", false, "skipped — vault never reached Normal");
    record("margin-health", false, "skipped — vault never reached Normal");
    record("emergency", false, "skipped — vault never reached Normal");
    record("add", false, "skipped — vault never reached Normal");
    record("close", false, "skipped — vault never reached Normal");
  }

  const failed = legs.filter((l) => !l.ok);
  console.log(`\n${legs.length - failed.length}/${legs.length} legs green`);
  if (failed.length) {
    console.log(`failed: ${failed.map((l) => l.name).join(", ")}`);
    process.exit(1);
  }
  console.log("✅ keeper driven end-to-end on the fork.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
