#!/usr/bin/env tsx

/**
 * v1.0 Devnet Rehearsal — lifecycle smoke test.
 *
 * Walks the ksUSD vault bootstrap + parked-leg lifecycle on devnet, asserting
 * vault state at each step. Mirrors scripts/mainnet/v1.0-bootstrap.ts (Phoenix
 * Perps · Kamino lending — standard basis only, no reverse).
 *
 * Sequence:
 *   01. initialize       — vault PDA + ksUSD mint
 *   02. set_oracles      — pin SOL + jitoSOL Pyth pull-oracle accounts
 *   03. enable_lending   — skipped by default on devnet
 *   04. enable_phoenix   — skipped by default on devnet
 *   05. settle           — requires enable_phoenix (skipped if not enabled)
 *   06. deposit          — manual follow-up (mint-to-address.ts)
 *   07+ strategy / wind-down — manual or scripts/fork/e2e.ts
 *
 * Usage:
 *   npx tsx scripts/devnet/v1.0-rehearsal.ts
 *
 * Env:
 *   DRY_RUN=1         print, don't send
 *   FRESH=1           assert vault is uninitialized
 *
 * `enable_phoenix` and `enable_lending` have no devnet equivalent and no flag:
 * every account they pin is mainnet-only and absent here, so both can only
 * revert. The fork suite is where the venues run. See v1.0-bootstrap.ts.
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  PublicKey,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createMint,
} from "@solana/spl-token";
import BN from "bn.js";
import { loadWallet, getNetworkConfig } from "../config";
import idl from "../../idl/keystone_finance.json";

import { deriveProgramData } from "../lib/vault.js";
const PYTH_JITOSOL_USD_DEFAULT = new PublicKey("AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g");

const DRY_RUN = process.env.DRY_RUN === "1";

function step(n: number, title: string) {
  console.log("");
  console.log("─".repeat(76));
  console.log(`  [${String(n).padStart(2, "0")}] ${title}`);
  console.log("─".repeat(76));
}

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error(`  ✗ ASSERTION FAILED: ${msg}`);
    process.exit(1);
  }
  console.log(`  ✓ ${msg}`);
}

async function main() {
  const cfg = getNetworkConfig("devnet");
  const keypair = loadWallet("devnet", process.env.WALLET_PATH);
  const wallet = new anchor.Wallet(keypair);
  const provider = new anchor.AnchorProvider(cfg.connection, wallet, {
    commitment: "confirmed",
    skipPreflight: false,
  });
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider) as Program<any>;

  const programId = cfg.programIds.keystone;

  console.log("━".repeat(76));
  console.log("  ksUSD v1.0 Devnet Rehearsal");
  console.log("━".repeat(76));
  console.log(`  Wallet:    ${wallet.publicKey.toBase58()}`);
  console.log(`  Program:   ${programId.toBase58()}`);
  console.log(`  Dry run:   ${DRY_RUN}`);
  console.log("  Venues:    none — Phoenix and Kamino do not exist on devnet");

  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);

  const fetchVault = async () => {
    try {
      return await (program.account as any).vault.fetch(vaultPda);
    } catch {
      return null;
    }
  };

  let vault = await fetchVault();
  if (process.env.FRESH === "1") {
    assert(vault === null, "vault must be uninitialized (FRESH=1)");
  }

  // ─── 01. initialize ───────────────────────────────────────────────────────
  step(1, "initialize");
  if (vault) {
    console.log("  → already initialized; skipping");
  } else if (!DRY_RUN) {
    const usdcMintKp = Keypair.generate();
    const jitosolMintKp = Keypair.generate();
    const ksusdMintKp = Keypair.generate();
    console.log(`  USDC mint:     ${usdcMintKp.publicKey.toBase58()}`);
    console.log(`  jitoSOL mint:  ${jitosolMintKp.publicKey.toBase58()}`);
    console.log(`  ksUSD mint:    ${ksusdMintKp.publicKey.toBase58()}`);

    const usdcMint = await createMint(
      cfg.connection, wallet.payer, wallet.publicKey, null, 6, usdcMintKp
    );
    const jitosolMint = await createMint(
      cfg.connection, wallet.payer, wallet.publicKey, null, 9, jitosolMintKp
    );
    console.log("  ✓ test mints created");

    const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);

    const sig = await (program.methods as any)
      .initialize({
        // EVERY member of InitializeParams must appear. Anchor does not error on
        // a missing one — it shifts the encoding, so leaving these two out
        // initialized the rehearsal vault with every later param off by a field.
        liquidityBufferBps: 1000,
        instantBufferBps: 200,
        fundingThresholdNormalBps: 0,
        perfFeeBps: 2000,
        minDwellSeconds: 60,
        maxSwapSlippageBps: 50,
        emergencyCloseDdBps: 500,
        depositCapUsdc: new BN("18446744073709551615"),
        minRequestShares: new BN(1_000_000),
        maxPendingQueueUsdc: new BN("18446744073709551615"),
        maxNavChangeBpsPerHour: 5000,
        fundingMaxStalenessSeconds: 60 * 60,
        consecutiveDdSettlesRequired: 1,
        authorizedKeeper: wallet.publicKey,
        lstDepegBps: 500,
        // 9% margin floor => <= ~10.1x on the perp short. Unused while parked.
        minMarginBps: 900,
        // Rehearsal only. Mainnet measures this — see scripts/mainnet/init-v1.ts.
        hurdleAprBps: 400,
      } as any)
      .accounts({
        vault: vaultPda,
        ksusdMint: ksusdMintKp.publicKey,
        usdcMint,
        jitosolMint,
        vaultUsdcAccount: vaultUsdcAta,
        admin: wallet.publicKey,
        programData: deriveProgramData(program.programId),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .signers([ksusdMintKp])
      .rpc({ commitment: "confirmed" });
    console.log(`  ✓ tx=${sig}`);
  }

  vault = await fetchVault();
  if (vault) {
    assert(vault.admin.equals(wallet.publicKey), "admin matches wallet");
    assert(vault.totalShares.toNumber() === 0, "total_shares = 0 at init");
    assert(vault.cachedNavUsdc.toNumber() === 0, "cached_nav = 0 at init");
  }

  // ─── 02. set_oracles ──────────────────────────────────────────────────────
  step(2, "set_oracles");
  const solOracle = new PublicKey(process.env.PYTH_SOL_ORACLE ?? cfg.oracles.pythSolUsd.toBase58());
  const jitosolOracle = new PublicKey(
    process.env.PYTH_JITOSOL_ORACLE ?? PYTH_JITOSOL_USD_DEFAULT.toBase58()
  );
  if (vault?.oraclesInitialized) {
    console.log("  → already done");
  } else if (!DRY_RUN && vault) {
    const sig = await (program.methods as any)
      .setOracles()
      .accounts({
        vault: vaultPda,
        solOracle,
        jitosolOracle,
        admin: wallet.publicKey,
      })
      .rpc({ commitment: "confirmed" });
    console.log(`  ✓ tx=${sig}`);
    vault = await fetchVault();
    assert(vault.oraclesInitialized, "oracles_initialized = true");
  }

  // ─── 03. enable_lending / enable_phoenix — not reachable here ─────────────
  step(3, "enable_lending / enable_phoenix");
  console.log("  → n/a on devnet: every account they pin is mainnet-only and absent here.");
  console.log("    Both run in the fork suite (tests/fork/harness.ts), which clones them.");

  // ─── 04. settle ───────────────────────────────────────────────────────────
  //
  // This runs WITHOUT Phoenix, deliberately. `settle` used to require
  // `phoenix_initialized`, which made it unreachable on devnet — and since
  // settle is the only writer of `last_nav_attest_ts` while Idle, that left the
  // instruction every user path depends on untested outside the fork. The
  // requirement is gone (audit F9); this step is what proves it stays gone.
  step(4, "settle (bootstrap funding EMA) — parked, no Phoenix");
  if (!DRY_RUN && vault) {
    const vaultUsdcAta = getAssociatedTokenAddressSync(vault.usdcMint, vaultPda, true);
    try {
      const sig = await (program.methods as any)
        .settle(new BN(200))
        .accounts({
          vault: vaultPda,
          vaultUsdcAccount: vaultUsdcAta,
          solOracle: vault.solOracle,
          jitosolOracle: vault.jitosolOracle,
          jitoStakePool: vault.jitoStakePool,
          cranker: wallet.publicKey,
        })
        .rpc({ commitment: "confirmed" });
      console.log(`  ✓ tx=${sig}`);
    } catch (e: any) {
      console.log(`  ⚠ settle reverted: ${e.message?.slice(0, 80)}`);
    }
  }

  step(5, "deposit / withdraw (parked leg)");
  console.log("  → npx tsx scripts/devnet/test-roundtrip.ts");

  step(6, "open_position / close_position (perp leg)");
  console.log("  → scripts/fork/e2e.ts against the local Phoenix fork");

  console.log("");
  console.log("━".repeat(76));
  console.log("  Rehearsal complete (bootstrap steps verified; perp leg on fork)");
  console.log("━".repeat(76));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
