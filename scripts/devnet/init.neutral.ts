/**
 * Initialize the ksUSD vault on Devnet (initialize only).
 *
 * Creates the Vault PDA and ksUSD mint with the v1.0 launch
 * risk profile. For the full bootstrap sequence (oracles + optional Phoenix /
 * Kamino pins), prefer scripts/devnet/v1.0-bootstrap.ts.
 *
 * After this runs:
 *   - call `set_oracles` (included in v1.0-bootstrap.ts)
 *   - call `enable_phoenix` / `enable_lending` when testing against mainnet-fork
 *     accounts (skipped by default on public devnet)
 *   - users can `deposit` USDC and receive ksUSD on the parked leg immediately
 *
 * Usage:
 *   npx tsx scripts/devnet/init.neutral.ts
 *
 * Env overrides:
 *   USDC_MINT          override the devnet USDC mint (default: .devnet-config.json)
 *   JITOSOL_MINT       override the devnet jitoSOL mint
 *   KEEPER_PUBKEY      authorized keeper (defaults to admin wallet)
 *   KSUSD_MINT_KEYPAIR path to an existing ksUSD mint keypair (else fresh)
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import * as fs from "fs";
import { getNetworkConfig, loadWallet } from "../config";
import idl from "../../idl/keystone_finance.json";

import { deriveProgramData } from "../lib/vault.js";
async function main() {
  const cfg = getNetworkConfig("devnet");
  const wallet = loadWallet("devnet");
  const provider = new anchor.AnchorProvider(
    cfg.connection,
    new anchor.Wallet(wallet),
    { commitment: "confirmed" }
  );
  anchor.setProvider(provider);

  const programId = cfg.programIds.keystone;
  const program = new Program(idl as any, provider);

  const keeperPubkey = process.env.KEEPER_PUBKEY
    ? new PublicKey(process.env.KEEPER_PUBKEY)
    : wallet.publicKey;

  const usdcMint = new PublicKey(
    process.env.USDC_MINT ?? cfg.tokenMints.usdc.toBase58()
  );
  const jitosolMint = new PublicKey(
    process.env.JITOSOL_MINT ?? (cfg.tokenMints.jitosol ?? cfg.tokenMints.wsol).toBase58()
  );

  const ksusdMintKp = process.env.KSUSD_MINT_KEYPAIR
    ? Keypair.fromSecretKey(
        Uint8Array.from(
          JSON.parse(fs.readFileSync(process.env.KSUSD_MINT_KEYPAIR, "utf-8"))
        )
      )
    : Keypair.generate();

  const [vaultPda, vaultBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault")],
    programId
  );
  const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);

  console.log("=== ksUSD vault init (devnet) ===");
  console.log("Program:        ", programId.toBase58());
  console.log("Admin:          ", wallet.publicKey.toBase58());
  console.log("Keeper:         ", keeperPubkey.toBase58());
  console.log("Vault PDA:      ", vaultPda.toBase58(), `(bump ${vaultBump})`);
  console.log("ksUSD mint:     ", ksusdMintKp.publicKey.toBase58());
  console.log("Vault USDC ATA: ", vaultUsdcAta.toBase58());
  console.log("USDC mint:      ", usdcMint.toBase58());
  console.log("jitoSOL mint:   ", jitosolMint.toBase58());

  const existing = await (program.account as any).vault.fetchNullable(vaultPda);
  if (existing) {
    console.log(
      "\n✓ Vault already initialized at this PDA. Nothing to do.\n" +
        "  Run scripts/devnet/v1.0-bootstrap.ts for follow-up steps (oracles, etc.)."
    );
    return;
  }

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

  console.log("\nParameters:");
  console.log("  liquidity buffer:      ", params.liquidityBufferBps, "bps");
  console.log("  funding floor:         ", params.fundingThresholdNormalBps, "bps APR");
  console.log("  perf fee:", params.perfFeeBps, "bps");
  console.log("  deposit cap:          $", params.depositCapUsdc.toNumber() / 1e6);

  const tx = await (program.methods as any)
    .initialize(params)
    .accountsStrict({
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
    .rpc({ commitment: "confirmed", skipPreflight: false });

  console.log("\n✓ Vault initialized");
  console.log("  tx:", tx);
  console.log("  explorer: https://solscan.io/tx/" + tx + "?cluster=devnet");

  console.log("\nNext steps:");
  console.log("  • npx tsx scripts/devnet/v1.0-bootstrap.ts  (set_oracles + optional pins)");
  console.log("  • npx tsx scripts/devnet/test-roundtrip.ts    (deposit / withdraw smoke test)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
