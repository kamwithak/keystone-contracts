#!/usr/bin/env ts-node

/**
 * Mint More Test Tokens
 *
 * Mints additional test tokens to your wallet (or optional destination address).
 * Requires you to be the mint authority (from create-test-tokens.ts).
 *
 * Usage: npx tsx scripts/devnet/mint-more-tokens.ts <token> <amount> [destination]
 *
 * Examples:
 *   npx tsx scripts/devnet/mint-more-tokens.ts usdc 100000
 *   npx tsx scripts/devnet/mint-more-tokens.ts usdc 100000 <wallet_pubkey>
 */

import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { getNetworkConfig, loadWallet } from "../config.js";

async function mintMoreTokens() {
  const args = process.argv.slice(2);
  const tokenType = args[0]?.toLowerCase();
  const amount = parseFloat(args[1]);
  const destinationArg = args[2];

  if (!tokenType || !amount || isNaN(amount)) {
    console.log("\n❌ Usage: npx tsx scripts/devnet/mint-more-tokens.ts <token> <amount> [destination]");
    console.log("\nExamples:");
    console.log("  npx tsx scripts/devnet/mint-more-tokens.ts usdc 100000");
    console.log("  npx tsx scripts/devnet/mint-more-tokens.ts usdc 100000 <wallet_pubkey>\n");
    process.exit(1);
  }

  let destination: PublicKey | null = null;
  if (destinationArg) {
    try {
      destination = new PublicKey(destinationArg);
    } catch {
      console.log("\n❌ Invalid destination address:", destinationArg);
      process.exit(1);
    }
  }

  console.log("\n" + "=".repeat(70));
  console.log("  🪙 Minting Additional Test Tokens");
  console.log("=".repeat(70));

  const config = getNetworkConfig("devnet");
  const wallet = loadWallet("devnet");

  console.log("\n📍 Wallet:", wallet.publicKey.toBase58());

  // Check SOL balance
  const balance = await config.connection.getBalance(wallet.publicKey);
  console.log("💰 SOL Balance:", (balance / LAMPORTS_PER_SOL).toFixed(4), "SOL\n");

  const tokensToMint: Array<{ name: string; mint: PublicKey; decimals: number }> = [];

  if (tokenType === "usdc") {
    tokensToMint.push({
      name: "USDC",
      mint: config.tokenMints.usdc,
      decimals: 6,
    });
  }

  if (tokensToMint.length === 0) {
    console.log(`❌ Unknown token type: ${tokenType}`);
    console.log("   Valid options: usdc\n");
    process.exit(1);
  }

  const recipient = destination ?? wallet.publicKey;
  if (destination) {
    console.log("📍 Destination:", destination.toBase58());
    console.log("");
  }

  for (const token of tokensToMint) {
    console.log(`🏭 Minting ${amount.toLocaleString()} ${token.name}...`);

    try {
      // Get or create token account for recipient
      const tokenAccount = await getOrCreateAssociatedTokenAccount(
        config.connection,
        wallet,
        token.mint,
        recipient
      );

      // Get current balance
      const accountInfo = await getAccount(config.connection, tokenAccount.address);
      const currentBalance = Number(accountInfo.amount) / Math.pow(10, token.decimals);

      // Mint tokens
      const rawAmount = BigInt(Math.floor(amount * Math.pow(10, token.decimals)));
      await mintTo(
        config.connection,
        wallet,
        token.mint,
        tokenAccount.address,
        wallet.publicKey,
        rawAmount
      );

      const newBalance = currentBalance + amount;

      console.log(`   ✅ Minted ${amount.toLocaleString()} ${token.name}`);
      console.log(`   📍 Token Account: ${tokenAccount.address.toBase58()}`);
      console.log(`   📊 Balance: ${currentBalance.toLocaleString()} → ${newBalance.toLocaleString()}`);
      console.log("");
    } catch (error: any) {
      console.log(`   ❌ Failed to mint ${token.name}:`, error.message);
      if (error.message.includes("mint authority")) {
        console.log("   💡 You are not the mint authority for this token.");
        console.log("   💡 Run: npx tsx scripts/devnet/create-test-tokens.ts");
      }
      console.log("");
    }
  }

  console.log("=".repeat(70));
  console.log("✅ Minting Complete!");
  console.log("=".repeat(70) + "\n");
}

mintMoreTokens().catch((error) => {
  console.error("\n❌ Error:", error.message);
  process.exit(1);
});
