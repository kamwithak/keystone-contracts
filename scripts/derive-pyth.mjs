#!/usr/bin/env node

/**
 * Derive the canonical (shard-0) Pyth Pull Oracle account addresses on Solana
 * mainnet for the feed IDs ksUSD uses.
 *
 * Usage: node scripts/derive-pyth.mjs
 *
 * Expected output:
 *   SOL/USD     (shard 0): 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE
 *   jitoSOL/USD (shard 0): AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g
 *
 * Both accounts are PDAs of the Pyth push-oracle program
 * `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT` with seeds
 * `[shard_le_u16(2), feed_id(32)]`. PriceUpdateV2 format on disk.
 */

import { PublicKey } from "@solana/web3.js";

// Pyth push-oracle program (mainnet + devnet).
// Confirmed from pyth-crosschain/target_chains/solana/sdk/js/pyth_solana_receiver/src/address.ts
const PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

// Pyth feed IDs (mainnet — match programs/keystone-finance/src/utils/oracle.rs).
const SOL_USD_FEED = Buffer.from(
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  "hex",
);
const JITOSOL_USD_FEED = Buffer.from(
  "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb",
  "hex",
);

const SHARD_0 = Buffer.from([0, 0]);

function derive(label, feedId) {
  const [pda, bump] = PublicKey.findProgramAddressSync([SHARD_0, feedId], PUSH_ORACLE);
  console.log(`${label.padEnd(28)} ${pda.toBase58()}   (bump ${bump})`);
}

console.log("Pyth Pull Oracle sponsored canonical accounts (shard 0):");
console.log("─".repeat(76));
derive("SOL/USD     (shard 0):", SOL_USD_FEED);
derive("jitoSOL/USD (shard 0):", JITOSOL_USD_FEED);
console.log("");
console.log("Both owned by:", PUSH_ORACLE.toBase58());
