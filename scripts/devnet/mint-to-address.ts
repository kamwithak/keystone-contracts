#!/usr/bin/env ts-node

/**
 * Mint tokens to a specific address
 *
 * Usage: npx tsx scripts/devnet/mint-to-address.ts <token> <amount> <recipient>
 *
 * Examples:
 *   npx tsx scripts/devnet/mint-to-address.ts usdc 50000 EbdHxPxhkYCuX556p66THXk8SYZKsAoiydAP7A4w6V9b
 */

import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { getNetworkConfig, loadWallet } from "../config.js";

async function mintToAddress() {
  const args = process.argv.slice(2);
  const tokenType = args[0]?.toLowerCase();
  const amount = parseFloat(args[1]);
  const recipientAddress = args[2];

  if (!tokenType || !amount || isNaN(amount) || !recipientAddress) {
    console.log("\n❌ Usage: npx tsx scripts/devnet/mint-to-address.ts <token> <amount> <recipient>");
    console.log("\nExamples:");
    console.log("  npx tsx scripts/devnet/mint-to-address.ts usdc 50000 EbdHxPxhkYCuX556p66THXk8SYZKsAoiydAP7A4w6V9b\n");
    process.exit(1);
  }

  let recipient: PublicKey;
  try {
    recipient = new PublicKey(recipientAddress);
  } catch (error) {
    console.log("\n❌ Invalid recipient address:", recipientAddress);
    process.exit(1);
  }

  console.log("\n" + "=".repeat(70));
  console.log("  🪙 Minting Test Tokens to Address");
  console.log("=".repeat(70));

  const config = getNetworkConfig("devnet");
  const wallet = loadWallet("devnet");

  console.log("\n📍 Mint Authority:", wallet.publicKey.toBase58());
  console.log("📍 Recipient:", recipient.toBase58());

  // Check SOL balance
  const balance = await config.connection.getBalance(wallet.publicKey);
  console.log("💰 SOL Balance:", (balance / LAMPORTS_PER_SOL).toFixed(4), "SOL\n");

  let tokenMint: PublicKey;
  let tokenName: string;
  let decimals: number;

  if (tokenType === "usdc") {
    tokenMint = config.tokenMints.usdc;
    tokenName = "USDC";
    decimals = 6;
  } else {
    console.log(`❌ Unknown token type: ${tokenType}`);
    console.log("   Valid options: usdc\n");
    process.exit(1);
  }

  console.log(`🏭 Minting ${amount.toLocaleString()} ${tokenName}...`);

  try {
    // Get or create token account for recipient
    const tokenAccount = await getOrCreateAssociatedTokenAccount(
      config.connection,
      wallet,
      tokenMint,
      recipient
    );

    // Get current balance (if account exists)
    let currentBalance = 0;
    try {
      const accountInfo = await getAccount(config.connection, tokenAccount.address);
      currentBalance = Number(accountInfo.amount) / Math.pow(10, decimals);
    } catch {
      // Account is new, balance is 0
    }

    // Mint tokens
    const rawAmount = BigInt(Math.floor(amount * Math.pow(10, decimals)));
    await mintTo(
      config.connection,
      wallet,
      tokenMint,
      tokenAccount.address,
      wallet.publicKey,
      rawAmount
    );

    const newBalance = currentBalance + amount;

    console.log(`   ✅ Minted ${amount.toLocaleString()} ${tokenName}`);
    console.log(`   📍 Token Account: ${tokenAccount.address.toBase58()}`);
    console.log(`   📊 Balance: ${currentBalance.toLocaleString()} → ${newBalance.toLocaleString()}`);
    console.log("");
  } catch (error: any) {
    console.log(`   ❌ Failed to mint ${tokenName}:`, error.message);
    if (error.message.includes("mint authority")) {
      console.log("   💡 You are not the mint authority for this token.");
      console.log("   💡 Run: npx tsx scripts/devnet/create-test-tokens.ts");
    }
    console.log("");
    process.exit(1);
  }

  console.log("=".repeat(70));
  console.log("✅ Minting Complete!");
  console.log("=".repeat(70) + "\n");
}

mintToAddress().catch((error) => {
  console.error("\n❌ Error:", error.message);
  process.exit(1);
});
