/**
 * Test Oracle Integration
 * 
 * Quick utility to test Pyth oracle price fetching on devnet or mainnet.
 * This verifies that the oracle integration works correctly.
 * 
 * Usage:
 *   npx tsx scripts/devnet/test-oracle.ts
 */

import { getConnection } from "../config";
import { getSolPrice, calculateJitosolValue, getJitosolSolRatio } from "../oracle";

async function testOracle() {
  console.log("\n========================================");
  console.log("  Test Oracle Price Fetching");
  console.log("========================================\n");

  const connection = getConnection("devnet");
  const isDevnet = connection.rpcEndpoint.includes("devnet");
  
  console.log("Network:", isDevnet ? "Devnet" : "Mainnet");
  console.log("RPC:", connection.rpcEndpoint);
  console.log();

  try {
    // Test SOL/USD price fetch
    console.log("=== Testing SOL/USD Price ===");
    const priceData = await getSolPrice(connection);
    
    console.log("\n✅ Oracle test successful!");
    console.log("\nPrice Summary:");
    console.log("  SOL/USD:", "$" + priceData.price.toFixed(2));
    console.log("  Source:", priceData.isMock ? "Mock (MOCK_SOL_PRICE env var)" : "Pyth Oracle");
    console.log("  Confidence:", "±$" + priceData.confidence.toFixed(4), `(±${priceData.confidencePct.toFixed(2)}%)`);
    console.log("  Scaled (1e8):", priceData.priceScaled);
    console.log("  Age:", Math.floor(Date.now() / 1000 - priceData.publishTime) + "s");
    console.log("  Status:", priceData.isStale ? "⚠️ STALE" : "✓ Fresh");
    
    // Test jitoSOL valuation
    console.log("\n=== Testing jitoSOL Valuation ===");
    const jitosolRatio = await getJitosolSolRatio(connection);
    const testJitosolAmount = 10.5; // Example: 10.5 jitoSOL
    const jitosolValue = calculateJitosolValue(
      testJitosolAmount,
      priceData.price,
      jitosolRatio
    );
    
    console.log("\nValuation Example:");
    console.log("  Amount:", testJitosolAmount, "jitoSOL");
    console.log("  Ratio:", jitosolRatio, "jitoSOL:SOL");
    console.log("  SOL Price:", "$" + priceData.price.toFixed(2));
    console.log("  Value:", "$" + jitosolValue.toFixed(2));
    
    console.log("\n✅ All tests passed!");
    
    if (!priceData.isMock && priceData.isStale) {
      console.log("\n💡 Note: Oracle is stale");
      console.log("   Set MOCK_SOL_PRICE=140 for reliable testing");
    }
    
  } catch (error: any) {
    console.error("\n❌ Oracle test failed:", error.message);
    process.exit(1);
  }
}

testOracle().catch(console.error);
