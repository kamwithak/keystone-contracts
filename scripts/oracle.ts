/**
 * Oracle Price Utility
 * 
 * Simple, unified oracle integration for both devnet and mainnet.
 * 
 * ## Design Philosophy
 * 
 * - **Explicit over Magic**: Use env var to control mock vs real
 * - **Universal**: Same code works on devnet and mainnet
 * - **Fail Fast**: Clear errors instead of silent fallbacks
 * 
 * ## Usage
 * 
 * **Mock Price (Testing):**
 * ```bash
 * MOCK_SOL_PRICE=140 npm run devnet:rebalance -- sol
 * ```
 * 
 * **Real Oracle (Production):**
 * ```bash
 * npm run devnet:rebalance -- sol
 * ```
 * 
 * ## Environment Variables
 * 
 * - `MOCK_SOL_PRICE` - Set to use mock price (e.g., "140")
 * - Leave unset to read from real Pyth oracle
 * 
 * ## Examples
 * 
 * ```typescript
 * import { getSolPrice } from "./oracle";
 * 
 * // Automatically uses mock or real based on MOCK_SOL_PRICE env var
 * const { price, isMock } = await getSolPrice(connection);
 * console.log("SOL/USD:", price, isMock ? "(mock)" : "(oracle)");
 * ```
 * 
 * @see {@link docs/ORACLE_INTEGRATION.md} for complete documentation
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { parsePriceData } from "@pythnetwork/client";
import { getStakePoolAccount } from "@solana/spl-stake-pool";
import BN from "bn.js";
import { log } from "./lib/obs.js";

/**
 * Pyth SOL/USD feed ID (universal across all networks)
 */
export const PYTH_SOL_USD_FEED_ID = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/**
 * Pyth oracle accounts by network
 */
export const PYTH_SOL_USD_ORACLE = {
  mainnet: new PublicKey("H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG"),
  devnet: new PublicKey("J83w4HKfqxwcq3BEMMkPFSppX3gqekLyLJBexebFVkix"),
};

/**
 * Jito stake pool address (mainnet only)
 */
export const JITO_STAKE_POOL = new PublicKey("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

/**
 * Get SOL/USD price
 * 
 * Main entry point for getting SOL prices. Checks MOCK_SOL_PRICE env var first,
 * then falls back to reading from the network-appropriate Pyth oracle.
 * 
 * @param connection - Solana connection (devnet or mainnet)
 * @param customOracle - Optional custom oracle address (overrides default)
 * 
 * @returns Price data including:
 *   - `price`: USD price (e.g., 139.50)
 *   - `priceScaled`: Price * 1e8 for on-chain programs
 *   - `confidence`: Confidence interval in USD
 *   - `confidencePct`: Confidence as percentage
 *   - `publishTime`: Unix timestamp of price
 *   - `isStale`: Whether price is > 5 minutes old
 *   - `isMock`: Whether using MOCK_SOL_PRICE env var
 * 
 * @throws Error if oracle read fails and no mock price is set
 * 
 * @example
 * // Use mock for testing
 * process.env.MOCK_SOL_PRICE = "140";
 * const { price, isMock } = await getSolPrice(connection);
 * // price = 140, isMock = true
 * 
 * @example
 * // Use real oracle
 * delete process.env.MOCK_SOL_PRICE;
 * const { price, isStale } = await getSolPrice(connection);
 * // price = live market price, isStale = false (if fresh)
 */
export async function getSolPrice(
  connection: Connection,
  customOracle?: PublicKey
): Promise<{
  price: number;
  priceScaled: number;
  confidence: number;
  confidencePct: number;
  publishTime: number;
  isStale: boolean;
  isMock: boolean;
}> {
  // Check for mock price override
  const mockPrice = process.env.MOCK_SOL_PRICE;
  if (mockPrice) {
    const price = parseFloat(mockPrice);
    const currentTime = Math.floor(Date.now() / 1000);
    
    console.log("Using mock SOL price:", "$" + price, "(MOCK_SOL_PRICE env var)");
    
    return {
      price,
      priceScaled: price * 1e8,
      confidence: 0.5,
      confidencePct: 0.5,
      publishTime: currentTime,
      isStale: false,
      isMock: true,
    };
  }

  // Read from real oracle
  return await readPythOracle(connection, customOracle);
}

/**
 * Read price from Pyth oracle account
 * 
 * Internal function that reads and parses data from the network-appropriate
 * Pyth oracle. Validates price freshness and value.
 * 
 * @param connection - Solana connection
 * @param customOracle - Optional custom oracle address
 * @returns Price data with isMock = false
 * @throws Error if oracle is stale, invalid, or unreachable
 * 
 * @internal Use getSolPrice() instead for automatic mock support
 */
async function readPythOracle(
  connection: Connection,
  customOracle?: PublicKey
): Promise<{
  price: number;
  priceScaled: number;
  confidence: number;
  confidencePct: number;
  publishTime: number;
  isStale: boolean;
  isMock: boolean;
}> {
  const isDevnet = connection.rpcEndpoint.includes("devnet");
  const network = isDevnet ? "devnet" : "mainnet";
  const oracleAccount = customOracle || PYTH_SOL_USD_ORACLE[network];
  
  console.log(`Reading SOL price from Pyth oracle (${network})...`);
  console.log("  Oracle:", oracleAccount.toBase58());
  
  try {
    const accountInfo = await connection.getAccountInfo(oracleAccount);
    if (!accountInfo) {
      throw new Error("Oracle account not found");
    }
    
    const priceData = parsePriceData(accountInfo.data);
    
    // Extract and validate
    const price = priceData.price || 0;
    const confidence = priceData.confidence || 0;
    const exponent = priceData.exponent || -8;
    const timestamp = priceData.timestamp ? Number(priceData.timestamp) : 0;
    
    const actualPrice = price * Math.pow(10, exponent);
    const currentTime = Math.floor(Date.now() / 1000);
    const age = currentTime - timestamp;
    const isStale = age > 300; // 5 minutes
    const confidencePct = price !== 0 ? (confidence / Math.abs(price)) * 100 : 0;
    
    console.log("✓ Price:", "$" + actualPrice.toFixed(2));
    console.log("  Age:", age + "s", isStale ? "(⚠️ STALE)" : "(✓ Fresh)");
    console.log("  Confidence:", `±${confidencePct.toFixed(2)}%`);
    
    if (isStale) {
      console.warn("⚠️ Oracle price is stale - may cause transaction failure");
      if (isDevnet) {
        console.warn("💡 Tip: Use MOCK_SOL_PRICE=140 for reliable devnet testing");
      }
    }
    
    if (actualPrice === 0 || actualPrice < 0.01) {
      throw new Error("Invalid oracle price: " + actualPrice);
    }
    
    return {
      price: actualPrice,
      priceScaled: Math.floor(actualPrice * 1e8),
      confidence: confidence * Math.pow(10, exponent),
      confidencePct,
      publishTime: timestamp,
      isStale,
      isMock: false,
    };
    
  } catch (error: any) {
    console.error("❌ Failed to read oracle:", error.message);
    if (isDevnet) {
      console.error("💡 Tip: Set MOCK_SOL_PRICE=140 to bypass oracle");
    }
    throw error;
  }
}

/**
 * Get jitoSOL/SOL exchange rate
 * 
 * Reads the real exchange rate from Jito's stake pool account.
 * The exchange rate is calculated as: total_lamports / pool_token_supply
 * 
 * On devnet, falls back to 1.0 since Jito stake pool only exists on mainnet.
 * 
 * @param connection - Solana connection
 * @returns Exchange rate (SOL per jitoSOL)
 * 
 * @example
 * const ratio = await getJitosolSolRatio(connection);
 * // ratio = ~1.257 (1 jitoSOL = 1.257 SOL on mainnet)
 * // ratio = 1.0 (devnet constant); NaN when the pool cannot be read
 */
export async function getJitosolSolRatio(connection: Connection): Promise<number> {
  const isDevnet = connection.rpcEndpoint.includes("devnet");
  
  // On devnet, use mock ratio (Jito pool only exists on mainnet)
  if (isDevnet) {
    const ratio = 1.0;
    log.debug("jitoSOL:SOL ratio — devnet constant", { ratio });
    return ratio;
  }
  
  try {
    // Fetch and decode the stake pool account
    const stakePoolAccount = await getStakePoolAccount(connection, JITO_STAKE_POOL);
    const stakePool = stakePoolAccount.account.data;
    
    // Calculate exchange rate: total_lamports / pool_token_supply
    // Both values are BN (BigNumber) instances from the layout
    const totalLamports = stakePool.totalLamports;
    const poolTokenSupply = stakePool.poolTokenSupply;
    
    // Validate we have valid supply
    if (!poolTokenSupply || poolTokenSupply.isZero()) {
      throw new Error("Invalid stake pool: zero token supply");
    }
    
    // Calculate ratio with high precision using BN arithmetic
    // Multiply by 1e9 first to preserve precision, then divide
    const PRECISION = 1_000_000_000; // 1e9 for preserving decimal places
    const scaledRatio = totalLamports.mul(new BN(PRECISION)).div(poolTokenSupply);
    const ratio = scaledRatio.toNumber() / PRECISION;
    
    log.debug("jitoSOL:SOL ratio", { pool: JITO_STAKE_POOL.toBase58(), ratio });
    
    // Sanity check: ratio should be between 1.0 and 2.0 (reasonable range)
    if (ratio < 1.0 || ratio > 2.0) {
      throw new Error(`Suspicious exchange rate: ${ratio} (expected 1.0-2.0)`);
    }
    
    return ratio;
    
  } catch (error: any) {
    // NaN, not a stand-in. A 1:1 fallback understates jitoSOL by the pool's
    // whole accrued yield, and as the first sample after a restart it became
    // the staking-drift baseline that no real reading could ever replace.
    // Every caller treats a non-finite ratio as "skip this tick".
    log.warn("jito stake pool read failed — no jitoSOL:SOL ratio this tick", {
      pool: JITO_STAKE_POOL.toBase58(),
      error: error.message,
    });
    return NaN;
  }
}

/**
 * Calculate jitoSOL value in USD
 * 
 * Helper function to calculate the USD value of a jitoSOL position
 * based on SOL price and the jitoSOL/SOL exchange rate.
 * 
 * @param jitosolAmount - Amount of jitoSOL tokens
 * @param solPriceUsd - SOL price in USD
 * @param jitosolSolRatio - jitoSOL to SOL exchange rate (default 1.0)
 * @returns Total value in USD
 * 
 * @example
 * const solPrice = 140; // $140 per SOL
 * const jitosolRatio = 1.05; // 1 jitoSOL = 1.05 SOL
 * const value = calculateJitosolValue(10, solPrice, jitosolRatio);
 * // value = 10 * 140 * 1.05 = $1470
 */
export function calculateJitosolValue(
  jitosolAmount: number,
  solPriceUsd: number,
  jitosolSolRatio: number = 1.0
): number {
  return jitosolAmount * jitosolSolRatio * solPriceUsd;
}
