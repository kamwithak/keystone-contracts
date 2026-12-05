#!/usr/bin/env ts-node

/**
 * Create Custom Token Mints for Devnet Testing
 *
 * Creates SPL token mints for fund assets:
 * - Test USDC (6 decimals)
 * - wSOL is native (wrapped SOL, always same address)
 *
 * Usage: npx tsx scripts/devnet/create-test-tokens.ts
 */

import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { getNetworkConfig, loadWallet } from "../config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEVNET_CONFIG_PATH = path.join(__dirname, "../.devnet-config.json");

async function createTestTokens() {
  console.log("\n" + "=".repeat(70));
  console.log("  🪙 Creating Custom Token Mints for Devnet");
  console.log("=".repeat(70));

  const config = getNetworkConfig("devnet");
  const wallet = loadWallet("devnet");

  console.log("\n📍 Wallet:", wallet.publicKey.toBase58());

  // Check SOL balance
  const balance = await config.connection.getBalance(wallet.publicKey);
  console.log("💰 SOL Balance:", (balance / LAMPORTS_PER_SOL).toFixed(4), "SOL\n");

  if (balance < 0.5 * LAMPORTS_PER_SOL) {
    console.log("⚠️  Low SOL balance. Requesting airdrop...");
    try {
      const sig = await config.connection.requestAirdrop(
        wallet.publicKey,
        2 * LAMPORTS_PER_SOL
      );
      await config.connection.confirmTransaction(sig);
      console.log("✅ Airdrop successful!\n");
    } catch (e) {
      console.log("❌ Airdrop failed. Get SOL from: https://faucet.solana.com\n");
    }
  }

  console.log("🏭 Creating Token Mints...\n");

  // Create Test USDC (6 decimals)
  console.log("1️⃣  Creating Test USDC mint...");
  const testUsdcMint = await createMint(
    config.connection,
    wallet,
    wallet.publicKey, // mint authority
    null, // freeze authority
    6 // decimals (same as real USDC)
  );
  console.log("   ✅ Test USDC:", testUsdcMint.toBase58());

  // Mint initial supply
  console.log("\n💰 Minting Initial Supply...\n");

  // Mint 1,000,000 Test USDC
  console.log("3️⃣  Minting Test USDC...");
  const usdcAccount = await getOrCreateAssociatedTokenAccount(
    config.connection,
    wallet,
    testUsdcMint,
    wallet.publicKey
  );

  const usdcAmount = 1_000_000_000_000n; // 1,000,000 USDC (6 decimals)
  await mintTo(
    config.connection,
    wallet,
    testUsdcMint,
    usdcAccount.address,
    wallet.publicKey,
    usdcAmount
  );
  console.log("   ✅ Minted 1,000,000 Test USDC");
  console.log("   📍 Token Account:", usdcAccount.address.toBase58());

  // Update devnet config
  console.log("\n5️⃣  Updating devnet configuration...");
  const currentConfig = JSON.parse(fs.readFileSync(DEVNET_CONFIG_PATH, "utf-8"));
  
  currentConfig.tokenMints.usdc = testUsdcMint.toBase58();

  fs.writeFileSync(DEVNET_CONFIG_PATH, JSON.stringify(currentConfig, null, 2));
  console.log("   ✅ Config updated");

  // Display summary
  console.log("\n" + "=".repeat(70));
  console.log("✅ Custom Token Mints Created Successfully!");
  console.log("=".repeat(70));

  console.log("\n📋 Token Summary:");
  console.log(`   Test USDC Mint: ${testUsdcMint.toBase58()}`);
  console.log(`   wSOL Mint:      So11111111111111111111111111111111111111112 (native)`);
  console.log("");
  console.log(`   Your USDC Account: ${usdcAccount.address.toBase58()}`);
  console.log("");
  console.log(`   Balance: 1,000,000 USDC`);

  console.log("\n💡 Key Points:");
  console.log("   • You control these mints (you are the mint authority)");
  console.log("   • Mint more tokens anytime using scripts/devnet/mint-more-tokens.ts");
  console.log("   • These are for TESTING ONLY on devnet");
  console.log("   • Config automatically updated with new mint addresses");

  console.log("\n🚀 Next Steps:");
  console.log("   1. Check status: npx tsx scripts/devnet/status.ts");
  console.log("   2. Initialize funds if needed:");
  console.log("      • npx tsx scripts/devnet/init-solana-fund.ts");
  console.log("   3. Deposit tokens: npx tsx scripts/devnet/deposit.ts");
  console.log("   4. Mint more if needed: npx tsx scripts/devnet/mint-more-tokens.ts");

  console.log("\n" + "=".repeat(70) + "\n");
}

createTestTokens().catch((error) => {
  console.error("\n❌ Error:", error.message);
  console.error(error);
  process.exit(1);
});
