/**
 * Jupiter Referral Program — One-Time Setup
 *
 * Creates the referral fee token accounts (ATAs) for USDC and jitoSOL
 * under your Jupiter referral account. Run this once before mainnet launch.
 *
 * Prerequisites:
 *   1. Create your referral account at https://referral.jup.ag
 *   2. Set JUPITER_REFERRAL_ACCOUNT in your .env
 *   3. Run: npx tsx scripts/mainnet/setup-jupiter-referral.ts
 *
 * After running, copy the printed addresses into your .env:
 *   JUPITER_USDC_FEE_ACCOUNT=...
 *   JUPITER_JITOSOL_FEE_ACCOUNT=...
 */

import * as anchor from "@coral-xyz/anchor";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import * as dotenv from "dotenv";
import * as fs from "fs";

dotenv.config();

// Jupiter Referral Program ID
const JUPITER_REFERRAL_PROGRAM = new PublicKey(
  "REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3"
);

// Mainnet token mints
const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const JITOSOL_MINT = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");

async function main() {
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  const walletPath = process.env.ANCHOR_WALLET || `${process.env.HOME}/.config/solana/id.json`;
  const referralAccountStr = process.env.JUPITER_REFERRAL_ACCOUNT;

  if (!referralAccountStr) {
    console.error("\nError: JUPITER_REFERRAL_ACCOUNT not set in .env");
    console.error("  1. Go to https://referral.jup.ag and create a referral account");
    console.error("  2. Copy the account address into .env as JUPITER_REFERRAL_ACCOUNT");
    process.exit(1);
  }

  const referralAccount = new PublicKey(referralAccountStr);
  const connection = new Connection(rpcUrl, "confirmed");
  const walletKeypair = anchor.web3.Keypair.fromSecretKey(
    Buffer.from(JSON.parse(fs.readFileSync(walletPath, "utf-8")))
  );

  console.log("\nJupiter Referral Setup");
  console.log("======================");
  console.log(`Wallet:           ${walletKeypair.publicKey.toBase58()}`);
  console.log(`Referral account: ${referralAccount.toBase58()}`);
  console.log(`RPC:              ${rpcUrl}\n`);

  // Derive fee token account addresses (ATAs of the referral account)
  const usdcFeeAccount = getAssociatedTokenAddressSync(
    USDC_MINT,
    referralAccount,
    true // allowOwnerOffCurve = true for PDAs
  );
  const jitosolFeeAccount = getAssociatedTokenAddressSync(
    JITOSOL_MINT,
    referralAccount,
    true
  );

  console.log("Fee token accounts:");
  console.log(`  USDC:    ${usdcFeeAccount.toBase58()}`);
  console.log(`  jitoSOL: ${jitosolFeeAccount.toBase58()}\n`);

  // Check which accounts need to be created
  const tx = new Transaction();

  const usdcAccountInfo = await connection.getAccountInfo(usdcFeeAccount);
  if (!usdcAccountInfo) {
    console.log("Creating USDC fee token account...");
    tx.add(
      createAssociatedTokenAccountInstruction(
        walletKeypair.publicKey,
        usdcFeeAccount,
        referralAccount,
        USDC_MINT,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
  } else {
    console.log("USDC fee token account already exists");
  }

  const jitosolAccountInfo = await connection.getAccountInfo(jitosolFeeAccount);
  if (!jitosolAccountInfo) {
    console.log("Creating jitoSOL fee token account...");
    tx.add(
      createAssociatedTokenAccountInstruction(
        walletKeypair.publicKey,
        jitosolFeeAccount,
        referralAccount,
        JITOSOL_MINT,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
  } else {
    console.log("jitoSOL fee token account already exists");
  }

  if (tx.instructions.length > 0) {
    console.log("\nSending setup transaction...");
    const sig = await sendAndConfirmTransaction(connection, tx, [walletKeypair]);
    console.log(`Transaction: https://solscan.io/tx/${sig}`);
  } else {
    console.log("\nAll fee accounts already exist — nothing to create.");
  }

  console.log("\n✅ Setup complete. Add these to your .env:\n");
  console.log(`JUPITER_REFERRAL_ACCOUNT=${referralAccount.toBase58()}`);
  console.log(`JUPITER_USDC_FEE_ACCOUNT=${usdcFeeAccount.toBase58()}`);
  console.log(`JUPITER_JITOSOL_FEE_ACCOUNT=${jitosolFeeAccount.toBase58()}`);
  console.log(`JUPITER_PLATFORM_FEE_BPS=20`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
