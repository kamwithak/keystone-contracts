/**
 * Wrap SOL to wSOL and send to Alpha Fund
 * 
 * Usage:
 *   npx tsx scripts/devnet/fund-wsol.ts 1.0  # Wrap 1 SOL and send to fund
 */

import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  createSyncNativeInstruction,
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  getAccount,
  createTransferInstruction,
} from "@solana/spl-token";
import * as fs from "fs";

const DEVNET_RPC = process.env.DEVNET_RPC_URL ?? "https://api.devnet.solana.com";
const KEYPAIR_PATH = process.env.HOME + "/.config/solana/devnet.json";

// Alpha Fund info from devnet config
const SOL_FUND_PROGRAM_ID = new PublicKey("6fyEfRWzMAXMMn41AqQfcqpUoMkk2GDSXfp1A3Z31Hup");
const FUND_ID = 1;

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.log("Usage: npx tsx scripts/devnet/fund-wsol.ts <amount_in_sol>");
    console.log("Example: npx tsx scripts/devnet/fund-wsol.ts 1.0");
    process.exit(1);
  }

  const amountSol = parseFloat(args[0]);
  if (isNaN(amountSol) || amountSol <= 0) {
    console.error("Invalid amount. Must be a positive number.");
    process.exit(1);
  }

  const amountLamports = Math.floor(amountSol * 1_000_000_000);

  console.log("\n========================================");
  console.log(`  Wrap ${amountSol} SOL → wSOL`);
  console.log(`  Send to Alpha Fund`);
  console.log("========================================\n");

  // Load wallet
  const keypairData = JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf-8"));
  const wallet = Keypair.fromSecretKey(Uint8Array.from(keypairData));
  console.log("Wallet:", wallet.publicKey.toBase58());

  // Connect to devnet
  const connection = new Connection(DEVNET_RPC, "confirmed");

  // Check balance
  const balance = await connection.getBalance(wallet.publicKey);
  console.log("SOL Balance:", (balance / 1_000_000_000).toFixed(6), "SOL");

  if (balance < amountLamports + 5000000) {
    console.error("Insufficient SOL balance (need extra for tx fees)");
    process.exit(1);
  }

  // Derive fund authority PDA
  const [fundAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("fund_authority"), Buffer.from(new Uint8Array(new BigUint64Array([BigInt(FUND_ID)]).buffer))],
    SOL_FUND_PROGRAM_ID
  );

  console.log("\nFund Authority:", fundAuthority.toBase58());

  // Get fund's wSOL token account (ATA of fund authority)
  const fundWsolAccount = await getAssociatedTokenAddress(
    NATIVE_MINT, // wSOL mint
    fundAuthority,
    true // allowOwnerOffCurve
  );

  console.log("Fund wSOL Account:", fundWsolAccount.toBase58());

  // Get or create user's wSOL token account
  const userWsolAccount = await getAssociatedTokenAddress(
    NATIVE_MINT,
    wallet.publicKey
  );

  console.log("User wSOL Account:", userWsolAccount.toBase58());

  const transaction = new Transaction();

  // Check if user's wSOL account exists
  let userAccountExists = false;
  try {
    await getAccount(connection, userWsolAccount);
    userAccountExists = true;
    console.log("\n✓ User wSOL account exists");
  } catch (e) {
    console.log("\n→ Creating user wSOL account...");
    transaction.add(
      createAssociatedTokenAccountInstruction(
        wallet.publicKey,
        userWsolAccount,
        wallet.publicKey,
        NATIVE_MINT
      )
    );
  }

  // Transfer SOL to wSOL account (wrapping)
  console.log(`→ Transferring ${amountSol} SOL to wSOL account...`);
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: userWsolAccount,
      lamports: amountLamports,
    })
  );

  // Sync native (wrap SOL)
  console.log("→ Syncing native (wrapping SOL)...");
  transaction.add(
    createSyncNativeInstruction(userWsolAccount)
  );

  // Check if fund's wSOL account exists
  let fundAccountExists = false;
  try {
    await getAccount(connection, fundWsolAccount);
    fundAccountExists = true;
    console.log("✓ Fund wSOL account exists");
  } catch (e) {
    console.log("→ Creating fund wSOL account...");
    transaction.add(
      createAssociatedTokenAccountInstruction(
        wallet.publicKey,
        fundWsolAccount,
        fundAuthority,
        NATIVE_MINT
      )
    );
  }

  // Transfer wSOL to fund
  console.log(`→ Transferring ${amountSol} wSOL to fund...`);
  transaction.add(
    createTransferInstruction(
      userWsolAccount,
      fundWsolAccount,
      wallet.publicKey,
      amountLamports
    )
  );

  // Send transaction
  console.log("\n📤 Sending transaction...");
  const signature = await connection.sendTransaction(transaction, [wallet], {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  console.log("Transaction signature:", signature);
  console.log("Confirming...");

  await connection.confirmTransaction(signature, "confirmed");

  console.log("\n✅ Success!");
  console.log(`Explorer: https://explorer.solana.com/tx/${signature}?cluster=devnet`);

  // Check fund balance
  try {
    const fundAccount = await getAccount(connection, fundWsolAccount);
    console.log(`\nFund wSOL Balance: ${Number(fundAccount.amount) / 1_000_000_000} wSOL`);
  } catch (e) {
    console.log("\n⚠️  Could not fetch fund balance");
  }
}

main().catch((error) => {
  console.error("\n❌ Error:", error.message);
  process.exit(1);
});
