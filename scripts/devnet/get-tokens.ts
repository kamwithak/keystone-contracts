#!/usr/bin/env ts-node

/**
 * Get Devnet Tokens for Testing
 *
 * This script helps you acquire Jupiter devnet tokens:
 * - Wraps native SOL to wSOL
 * - Provides instructions for getting USDC
 *
 * Usage:
 *   npx tsx scripts/devnet/get-tokens.ts wrap-sol 10     # Wrap 10 SOL to wSOL
 *   npx tsx scripts/devnet/get-tokens.ts check           # Check balances
 */

import {
  Connection,
  Keypair,
  Transaction,
  SystemProgram,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  createSyncNativeInstruction,
  getOrCreateAssociatedTokenAccount,
  getAccount,
  TOKEN_PROGRAM_ID,
  NATIVE_MINT,
} from "@solana/spl-token";
import {
  loadWallet,
  getNetworkConfig,
} from "../config";

function devnetCfg() {
  return getNetworkConfig("devnet");
}

async function wrapSol(amount: number) {
  console.log("\n" + "=".repeat(70));
  console.log(`  Wrapping ${amount} SOL → wSOL`);
  console.log("=".repeat(70));

  const cfg = devnetCfg();
  const connection = cfg.connection;
  const wallet = loadWallet("devnet");

  console.log("\n📍 Wallet:", wallet.publicKey.toBase58());

  // Check SOL balance
  const solBalance = await connection.getBalance(wallet.publicKey);
  const solAmount = solBalance / LAMPORTS_PER_SOL;
  
  console.log(`💰 Current SOL Balance: ${solAmount.toFixed(4)} SOL`);

  if (solAmount < amount) {
    console.error(`\n❌ Insufficient SOL! You have ${solAmount.toFixed(4)} SOL but need ${amount} SOL`);
    console.error("Get more SOL from: https://faucet.solana.com");
    process.exit(1);
  }

  if (solAmount - amount < 0.5) {
    console.warn(`\n⚠️  Warning: After wrapping, you'll have less than 0.5 SOL left for fees`);
    console.warn("Consider wrapping less or getting more SOL from the faucet first");
  }

  try {
    console.log("\n🔄 Creating/Getting wSOL token account...");
    
    // Get or create the associated token account for wSOL (native mint)
    const wsolAccount = await getOrCreateAssociatedTokenAccount(
      connection,
      wallet,
      NATIVE_MINT, // wSOL uses the native mint
      wallet.publicKey
    );

    console.log("   wSOL Account:", wsolAccount.address.toBase58());

    // Create transaction to transfer SOL and sync
    console.log("\n📦 Building transaction...");
    const lamportsToWrap = Math.floor(amount * LAMPORTS_PER_SOL);
    
    const transaction = new Transaction().add(
      // Transfer SOL to the wSOL token account
      SystemProgram.transfer({
        fromPubkey: wallet.publicKey,
        toPubkey: wsolAccount.address,
        lamports: lamportsToWrap,
      }),
      // Sync the native account (updates the wSOL balance)
      createSyncNativeInstruction(wsolAccount.address, TOKEN_PROGRAM_ID)
    );

    console.log("🚀 Sending transaction...");
    const signature = await connection.sendTransaction(transaction, [wallet]);
    
    console.log("⏳ Confirming...");
    await connection.confirmTransaction(signature, "confirmed");

    console.log("\n✅ Success!");
    console.log("   Transaction:", signature);
    console.log("   Explorer:", `https://explorer.solana.com/tx/${signature}?cluster=devnet`);

    // Check new balance
    const wsolAccountInfo = await getAccount(connection, wsolAccount.address);
    const wsolBalance = Number(wsolAccountInfo.amount) / LAMPORTS_PER_SOL;
    
    const newSolBalance = await connection.getBalance(wallet.publicKey);
    const newSolAmount = newSolBalance / LAMPORTS_PER_SOL;

    console.log("\n💰 New Balances:");
    console.log(`   SOL:  ${newSolAmount.toFixed(4)} SOL`);
    console.log(`   wSOL: ${wsolBalance.toFixed(4)} wSOL`);

  } catch (error: any) {
    console.error("\n❌ Error wrapping SOL:", error.message);
    process.exit(1);
  }
}

async function checkBalances() {
  console.log("\n" + "=".repeat(70));
  console.log("  Token Balances");
  console.log("=".repeat(70));

  const cfg = devnetCfg();
  const connection = cfg.connection;
  const wallet = loadWallet("devnet");

  console.log("\n📍 Wallet:", wallet.publicKey.toBase58());

  // SOL balance
  const solBalance = await connection.getBalance(wallet.publicKey);
  const solAmount = solBalance / LAMPORTS_PER_SOL;
  console.log(`\n💰 SOL:  ${solAmount.toFixed(4)} SOL`);

  // USDC balance
  try {
    const usdcAccount = await getOrCreateAssociatedTokenAccount(
      connection,
      wallet,
      cfg.tokenMints.usdc,
      wallet.publicKey
    );
    const usdcInfo = await getAccount(connection, usdcAccount.address);
    const usdcAmount = Number(usdcInfo.amount) / 1e6;
    console.log(`💵 USDC: ${usdcAmount.toLocaleString()} USDC`);
  } catch {
    console.log(`💵 USDC: 0 USDC`);
  }

  // wSOL balance
  try {
    const wsolAccount = await getOrCreateAssociatedTokenAccount(
      connection,
      wallet,
      NATIVE_MINT,
      wallet.publicKey
    );
    const wsolInfo = await getAccount(connection, wsolAccount.address);
    const wsolAmount = Number(wsolInfo.amount) / LAMPORTS_PER_SOL;
    console.log(`🪙  wSOL: ${wsolAmount.toFixed(4)} wSOL`);
  } catch {
    console.log(`🪙  wSOL: 0.0000 wSOL`);
  }
}

async function getUsdcInstructions() {
  console.log("\n" + "=".repeat(70));
  console.log("  How to Get USDC on Devnet");
  console.log("=".repeat(70));

  const wallet = loadWallet("devnet");
  const cfg = devnetCfg();

  console.log("\n📝 Jupiter-supported USDC cannot be minted directly.");
  console.log("   You need to swap for it or use a faucet.\n");

  console.log("🔗 Method 1: Jupiter Swap (Recommended)");
  console.log("   1. Visit: https://jup.ag");
  console.log("   2. Switch to 'devnet' in settings (top right)");
  console.log("   3. Connect your wallet");
  console.log("   4. Swap: SOL → USDC");
  console.log("   5. Enter USDC mint address: 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  console.log("   6. Execute swap");
  console.log("   Recommended: Get 10,000+ USDC for testing\n");

  console.log("🔗 Method 2: Token Faucet (if available)");
  console.log("   Some devnet token faucets may have USDC:");
  console.log("   - Search for 'Solana devnet USDC faucet'");
  console.log("   - Use SPL Token Faucet tools");
  console.log("   - Check community faucets\n");

  console.log("📋 Your Details:");
  console.log(`   Wallet: ${wallet.publicKey.toBase58()}`);
  console.log(`   USDC Mint: ${cfg.tokenMints.usdc.toBase58()}`);
  console.log("=".repeat(70) + "\n");
}

async function unwrapSol(amount: number) {
  const isUnwrapAll = amount > 100000; // Flag for unwrap all
  
  console.log("\n" + "=".repeat(70));
  console.log(`  Unwrapping ${isUnwrapAll ? 'ALL' : amount} wSOL → SOL`);
  console.log("=".repeat(70));

  const cfg = devnetCfg();
  const connection = cfg.connection;
  const wallet = loadWallet("devnet");

  console.log("\n📍 Wallet:", wallet.publicKey.toBase58());

  try {
    // Get the wSOL token account
    console.log("\n🔍 Checking wSOL balance...");
    const wsolAccount = await getOrCreateAssociatedTokenAccount(
      connection,
      wallet,
      NATIVE_MINT,
      wallet.publicKey
    );

    const wsolInfo = await getAccount(connection, wsolAccount.address);
    const wsolBalance = Number(wsolInfo.amount) / LAMPORTS_PER_SOL;
    
    console.log(`💰 Current wSOL Balance: ${wsolBalance.toFixed(4)} wSOL`);

    if (wsolBalance === 0) {
      console.error("\n❌ No wSOL to unwrap!");
      process.exit(1);
    }

    const actualAmount = isUnwrapAll ? wsolBalance : amount;

    if (!isUnwrapAll && wsolBalance < amount) {
      console.error(`\n❌ Insufficient wSOL! You have ${wsolBalance.toFixed(4)} wSOL but need ${amount} wSOL`);
      process.exit(1);
    }

    const unwrapAll = isUnwrapAll || Math.abs(wsolBalance - amount) < 0.0001;

    console.log("\n📦 Building transaction...");
    
    if (unwrapAll) {
      // Close the entire account to unwrap all
      console.log("   Closing wSOL account (unwraps all)...");
      const { closeAccount } = await import("@solana/spl-token");
      
      const signature = await closeAccount(
        connection,
        wallet,
        wsolAccount.address,
        wallet.publicKey,
        wallet.publicKey
      );

      console.log("\n✅ Success!");
      console.log("   Transaction:", signature);
      console.log("   Explorer:", `https://explorer.solana.com/tx/${signature}?cluster=devnet`);
      console.log(`   Unwrapped: ${wsolBalance.toFixed(4)} wSOL → SOL`);
    } else {
      // Partial unwrap: close account, get all SOL back, then re-wrap remainder
      console.log(`   Unwrapping ${amount} wSOL (will re-wrap remainder)...`);
      
      const { closeAccount } = await import("@solana/spl-token");
      
      // Step 1: Close account (gets all SOL back)
      console.log("   Step 1/2: Closing wSOL account...");
      const closeSignature = await closeAccount(
        connection,
        wallet,
        wsolAccount.address,
        wallet.publicKey,
        wallet.publicKey
      );
      
      console.log(`   ✓ Closed account: ${closeSignature.substring(0, 8)}...`);
      
      // Wait for confirmation
      await new Promise(resolve => setTimeout(resolve, 2000));
      
      // Step 2: Re-wrap the remainder
      const remainder = wsolBalance - amount;
      if (remainder > 0.001) {
        console.log(`   Step 2/2: Re-wrapping ${remainder.toFixed(4)} SOL...`);
        
        const newWsolAccount = await getOrCreateAssociatedTokenAccount(
          connection,
          wallet,
          NATIVE_MINT,
          wallet.publicKey
        );
        
        const lamportsToWrap = Math.floor(remainder * LAMPORTS_PER_SOL);
        const wrapTransaction = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: wallet.publicKey,
            toPubkey: newWsolAccount.address,
            lamports: lamportsToWrap,
          }),
          createSyncNativeInstruction(newWsolAccount.address, TOKEN_PROGRAM_ID)
        );
        
        const wrapSignature = await connection.sendTransaction(wrapTransaction, [wallet]);
        await connection.confirmTransaction(wrapSignature, "confirmed");
        
        console.log(`   ✓ Re-wrapped: ${wrapSignature.substring(0, 8)}...`);
      }
      
      console.log("\n✅ Success!");
      console.log(`   Unwrapped: ${amount} wSOL → SOL`);
      console.log(`   Explorer: https://explorer.solana.com/tx/${closeSignature}?cluster=devnet`);
    }

    // Check new balances
    await new Promise(resolve => setTimeout(resolve, 1000));
    
    const newSolBalance = await connection.getBalance(wallet.publicKey);
    const newSolAmount = newSolBalance / LAMPORTS_PER_SOL;
    
    let newWsolAmount = 0;
    try {
      const newWsolAccount = await getOrCreateAssociatedTokenAccount(
        connection,
        wallet,
        NATIVE_MINT,
        wallet.publicKey
      );
      const newWsolInfo = await getAccount(connection, newWsolAccount.address);
      newWsolAmount = Number(newWsolInfo.amount) / LAMPORTS_PER_SOL;
    } catch {
      // Account might not exist if fully unwrapped
    }

    console.log("\n💰 New Balances:");
    console.log(`   SOL:  ${newSolAmount.toFixed(4)} SOL`);
    console.log(`   wSOL: ${newWsolAmount.toFixed(4)} wSOL`);

  } catch (error: any) {
    console.error("\n❌ Error unwrapping wSOL:", error.message);
    process.exit(1);
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log("\n📖 Usage:");
    console.log("   npx tsx scripts/devnet/get-tokens.ts wrap-sol <amount>    # Wrap SOL to wSOL");
    console.log("   npx tsx scripts/devnet/get-tokens.ts unwrap-sol <amount>  # Unwrap wSOL to SOL");
    console.log("   npx tsx scripts/devnet/get-tokens.ts unwrap-sol all       # Unwrap all wSOL");
    console.log("   npx tsx scripts/devnet/get-tokens.ts get-usdc             # Instructions for USDC");
    console.log("   npx tsx scripts/devnet/get-tokens.ts check                # Check balances");
    console.log("\n📚 Examples:");
    console.log("   npx tsx scripts/devnet/get-tokens.ts wrap-sol 10");
    console.log("   npx tsx scripts/devnet/get-tokens.ts unwrap-sol all");
    console.log("   npx tsx scripts/devnet/get-tokens.ts check\n");
    process.exit(0);
  }

  const command = args[0];

  switch (command) {
    case "wrap-sol":
    case "wrap":
      if (args.length < 2) {
        console.error("❌ Error: Please specify amount to wrap");
        console.error("   Example: npx tsx scripts/devnet/get-tokens.ts wrap-sol 10");
        process.exit(1);
      }
      const wrapAmount = parseFloat(args[1]);
      if (isNaN(wrapAmount) || wrapAmount <= 0) {
        console.error("❌ Error: Invalid amount. Must be a positive number.");
        process.exit(1);
      }
      await wrapSol(wrapAmount);
      break;

    case "unwrap-sol":
    case "unwrap":
      if (args.length < 2) {
        console.error("❌ Error: Please specify amount to unwrap or 'all'");
        console.error("   Example: npx tsx scripts/devnet/get-tokens.ts unwrap-sol all");
        process.exit(1);
      }
      const unwrapArg = args[1].toLowerCase();
      if (unwrapArg === "all") {
        await unwrapSol(999999); // Large number will trigger unwrap all
      } else {
        const unwrapAmount = parseFloat(unwrapArg);
        if (isNaN(unwrapAmount) || unwrapAmount <= 0) {
          console.error("❌ Error: Invalid amount. Must be a positive number or 'all'.");
          process.exit(1);
        }
        await unwrapSol(unwrapAmount);
      }
      break;

    case "get-usdc":
    case "usdc":
      await getUsdcInstructions();
      break;

    case "check":
    case "balance":
    case "balances":
      await checkBalances();
      break;

    default:
      console.error(`❌ Unknown command: ${command}`);
      console.error("   Run without arguments to see usage.");
      process.exit(1);
  }
}

main().catch((error) => {
  console.error("\n❌ Error:", error.message);
  process.exit(1);
});
