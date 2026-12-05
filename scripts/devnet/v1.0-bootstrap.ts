#!/usr/bin/env tsx

/**
 * ksUSD Vault — v1.0 Devnet Bootstrap
 *
 * Same sequence as scripts/mainnet/v1.0-bootstrap.ts, tuned for devnet:
 *
 *   1. initialize      — vault PDA, ksUSD mint, USDC ATA, launch params
 *   2. set_oracles     — pin Pyth SOL/USD + jitoSOL/USD (defaults from .devnet-config.json)
 *   3. update_params   — reconcile authorized_keeper + optional OI caps
 *
 * DEVNET CANNOT RUN THE VENUES, AND THIS IS NOT A SETTING.
 * `enable_phoenix` and `enable_lending` pin mainnet accounts, and every one of
 * them is absent on devnet — the Phoenix program, its global config, the
 * SOL-PERP market and canonical mint, the Kamino USDC reserve and its cToken
 * mint. Verified against api.devnet.solana.com. Both instructions preflight the
 * accounts they pin, so calling them here can only revert; there is no flag to
 * turn them on because there is nothing to turn on.
 *
 * So devnet bootstraps the PARKED leg only, and that is the whole point of it:
 * deposit · withdraw · queued withdrawal, which is what test-roundtrip.ts
 * exercises. To exercise Phoenix or Kamino, use the mainnet FORK
 * (`tests/fork/`), which clones those accounts from mainnet — `harness.ts`
 * calls both instructions there.
 *
 * Idempotent: each step reads vault state first and skips what's already done.
 *
 * Usage:
 *   npx tsx scripts/devnet/v1.0-bootstrap.ts
 *
 * Env:
 *   KEEPER_PUBKEY           authorized keeper (defaults to admin wallet)
 *   DRY_RUN=1               encode planned txs, send nothing
 *   PYTH_SOL_ORACLE         override SOL/USD pull-oracle pubkey
 *   PYTH_JITOSOL_ORACLE     override jitoSOL/USD pubkey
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
} from "@solana/spl-token";
import BN from "bn.js";
import { loadWallet, getNetworkConfig } from "../config";
import idl from "../../idl/keystone_finance.json";

import { deriveProgramData } from "../lib/vault.js";
// Fallback jitoSOL oracle when devnet config only lists SOL/USD.
const PYTH_JITOSOL_USD_DEFAULT = new PublicKey("AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g");

const envPubkey = (name: string, fallback: PublicKey): PublicKey =>
  process.env[name] ? new PublicKey(process.env[name]!) : fallback;

async function main() {
  const cfg = getNetworkConfig("devnet");
  const dryRun = process.env.DRY_RUN === "1";

  const adminKeypair = loadWallet("devnet", process.env.WALLET_PATH);
  const keeperPubkey = process.env.KEEPER_PUBKEY
    ? new PublicKey(process.env.KEEPER_PUBKEY)
    : adminKeypair.publicKey;

  const wallet = new anchor.Wallet(adminKeypair);
  const provider = new anchor.AnchorProvider(cfg.connection, wallet, {
    commitment: "confirmed",
    skipPreflight: false,
  });
  anchor.setProvider(provider);

  const programId = cfg.programIds.keystone;
  const program = new Program(idl as any, provider) as Program<any>;

  const solOracle = envPubkey("PYTH_SOL_ORACLE", cfg.oracles.pythSolUsd);
  const jitosolOracle = envPubkey("PYTH_JITOSOL_ORACLE", PYTH_JITOSOL_USD_DEFAULT);

  console.log("━".repeat(72));
  console.log("  ksUSD Vault — v1.0 Devnet Bootstrap (parked leg — no venues on devnet)");
  console.log("━".repeat(72));
  console.log(`  Network:   ${cfg.network}`);
  console.log(`  Program:   ${programId.toBase58()}`);
  console.log(`  Admin:     ${wallet.publicKey.toBase58()}`);
  console.log(`  Keeper:    ${keeperPubkey.toBase58()}`);
  console.log(`  Dry run:   ${dryRun}`);
  console.log("  Venues:    none — Phoenix and Kamino do not exist on devnet (parked leg only)");
  console.log("━".repeat(72));

  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);
  const usdcMint = cfg.tokenMints.usdc;
  const jitosolMint = cfg.tokenMints.jitosol!;
  const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);

  console.log(`  Vault PDA:            ${vaultPda.toBase58()}`);
  console.log(`  Vault USDC ATA:       ${vaultUsdcAta.toBase58()}`);
  console.log("");

  const tryFetchVault = async () => {
    try {
      return await (program.account as any).vault.fetch(vaultPda);
    } catch {
      return null;
    }
  };
  let vaultState = await tryFetchVault();
  const pending = (flag: string) => (vaultState ? !vaultState[flag] : true);

  const send = async (build: () => any) => {
    const builder = build();
    if (dryRun) {
      const ix = await builder.instruction();
      console.log(`      ⋯ dry run — encoded OK (${ix.keys.length} accounts, ${ix.data.length}B data), not sent`);
      return;
    }
    const sig = await builder.rpc({ commitment: "confirmed" });
    console.log(`      ✓ tx=${sig}`);
    vaultState = await tryFetchVault();
  };

  // ─── 1. initialize ────────────────────────────────────────────────────────
  if (!vaultState) {
    console.log("[1/3] initialize ...");
    const ksusdMintKp = Keypair.generate();
    console.log(`      ksUSD mint = ${ksusdMintKp.publicKey.toBase58()}`);
    const params = {
      liquidityBufferBps: 1000,
      fundingThresholdNormalBps: 0,
      perfFeeBps: 2000,
      minDwellSeconds: 12 * 3600,
      maxSwapSlippageBps: 50,
      emergencyCloseDdBps: 500,
      depositCapUsdc: new BN(process.env.DEPOSIT_CAP_USDC ?? "1000000000000"),
      minRequestShares: new BN(1_000_000),
      maxPendingQueueUsdc: new BN("18446744073709551615"),
      maxNavChangeBpsPerHour: 5000,
      fundingMaxStalenessSeconds: 6 * 3600,
      consecutiveDdSettlesRequired: 2,
      authorizedKeeper: keeperPubkey,
      lstDepegBps: 500,
      // 9% margin floor => <= ~10.1x on the perp short. Unused while parked.
      minMarginBps: 900,
    };
    console.log(`      deposit cap: $${params.depositCapUsdc.toNumber() / 1e6}`);
    await send(() =>
      (program.methods as any)
        .initialize(params)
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
    );
    if (!dryRun) {
      console.log(`      ⚠ RECORD THE ksUSD MINT: ${ksusdMintKp.publicKey.toBase58()}`);
    }
  } else {
    console.log("[1/3] initialize ... already done ✓");
  }

  // ─── 2. set_oracles ───────────────────────────────────────────────────────
  if (pending("oraclesInitialized")) {
    console.log("[2/3] set_oracles ...");
    console.log(`      sol_oracle     = ${solOracle.toBase58()}`);
    console.log(`      jitosol_oracle = ${jitosolOracle.toBase58()}`);
    await send(() =>
      (program.methods as any)
        .setOracles()
        .accounts({
          vault: vaultPda,
          solOracle,
          jitosolOracle,
          jitoStakePool: new PublicKey("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb"),
          admin: wallet.publicKey,
        })
    );
  } else {
    console.log("[2/3] set_oracles ... already done ✓");
  }

  // Steps 3-4 in the mainnet sequence — enable_lending and enable_phoenix —
  // have no devnet equivalent: every account they pin is mainnet-only and
  // absent here, so both would revert in preflight. The fork suite is where
  // they run. See the header.

  // ─── 3. update_params ─────────────────────────────────────────────────────
  const keeperMismatch = vaultState && !vaultState.authorizedKeeper.equals(keeperPubkey);
  const maxPositionBaseLots = process.env.MAX_POSITION_BASE_LOTS
    ? new BN(process.env.MAX_POSITION_BASE_LOTS)
    : null;
  if (keeperMismatch || maxPositionBaseLots !== null) {
    console.log("[3/3] update_params ...");
    await send(() =>
      (program.methods as any)
        // EVERY member of UpdateParamsArgs must appear, even as null — Anchor
        // mis-encodes the struct when one is absent, and the instruction still
        // succeeds. This call was missing instantBufferBps, minMarginBps and
        // hurdleAprBps, so the authorizedKeeper it exists to set was landing in
        // the wrong field.
        .updateParams({
          liquidityBufferBps: null,
          instantBufferBps: null,
          fundingThresholdNormalBps: null,
          perfFeeBps: null,
          minDwellSeconds: null,
          maxSwapSlippageBps: null,
          emergencyCloseDdBps: null,
          depositCapUsdc: null,
          authorizedKeeper: keeperMismatch ? keeperPubkey : null,
          minRequestShares: null,
          maxPendingQueueUsdc: null,
          maxNavChangeBpsPerHour: null,
          fundingMaxStalenessSeconds: null,
          consecutiveDdSettlesRequired: null,
          lstDepegBps: null,
          maxPositionBaseLots,
          minMarginBps: null,
          hurdleAprBps: null,
          // Added when the rebalancer landed. Their absence is the same defect
          // the note above describes — it regressed once already, which is why
          // `npm run freeze:check` gates on this rather than trusting review.
          perpBaseLotLamports: null,
          deltaBandBps: null,
          maxRebalanceClipLots: null,
          hardMarginFloorBps: null,
          mintWindowSeconds: null,
          mintLimitPerWindowUsdc: null,
        } as any)
        .accounts({ vault: vaultPda, admin: wallet.publicKey })
    );
  } else if (!vaultState) {
    console.log("[3/3] update_params ... not needed — keeper is set by initialize ✓");
  } else {
    console.log("[3/3] update_params ... keeper already set, no cap overrides ✓");
  }

  const finalState = await tryFetchVault();
  console.log("");
  console.log("━".repeat(72));
  console.log("  Final vault state");
  console.log("━".repeat(72));
  if (finalState) {
    console.log(`  phoenix_initialized:      ${finalState.phoenixInitialized}`);
    console.log(`  kamino_lending_init:      ${finalState.kaminoLendingInitialized}`);
    console.log(`  oracles_initialized:      ${finalState.oraclesInitialized}`);
    console.log(`  authorized_keeper:        ${finalState.authorizedKeeper.toBase58()}`);
    console.log(`  ksusd_mint:               ${finalState.ksusdMint.toBase58()}`);
    console.log(`  deposit_cap_usdc:         ${finalState.depositCapUsdc.toString()}`);
  } else {
    console.log("  (no vault on-chain — dry run, or initialize has not landed)");
  }
  console.log("");
  console.log("Next steps:");
  console.log("  • npx tsx scripts/devnet/create-test-tokens.ts  (if you need a mintable USDC)");
  console.log("  • npx tsx scripts/devnet/test-roundtrip.ts      (deposit / withdraw smoke test)");
  console.log("  • For full perp lifecycle, use scripts/fork/e2e.ts against the local Phoenix fork.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
