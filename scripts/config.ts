/**
 * Keystone Fund Configuration System
 *
 * Production-ready unified configuration for mainnet and devnet ksUSD vault.
 * All addresses loaded from JSON config files — zero hardcoding.
 *
 * Config Files:
 * - scripts/.mainnet-config.json
 * - scripts/.devnet-config.json
 *
 * Environment Variables:
 * - SOLANA_RPC_URL  RPC endpoint (required for mainnet)
 * - SOLANA_NETWORK  Force network ("mainnet" | "devnet")
 * - WALLET_PATH     Custom wallet path
 *
 * Usage:
 *   import { getNetworkConfig } from './config';
 *   const config = getNetworkConfig(); // Auto-detects network
 */

// Load `.env` before anything reads `process.env` — see the note in
// `scripts/lib/env.ts`. The mainnet scripts read `process.env` directly rather
// than going through the keeper schema, so they need it here too.
import "dotenv/config";

import { redactUrl, resolveConnection } from "./lib/env.js";

import { Connection, PublicKey, Keypair, Commitment } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// Core Types
// ============================================================

export type Network = "mainnet" | "devnet";

export interface TokenMints {
  usdc: PublicKey;
  wsol: PublicKey;
  jitosol: PublicKey;
}

export interface ProgramIds {
  keystone: PublicKey;
  kamino: PublicKey;
  jupiter: PublicKey;
}

export interface OracleAddresses {
  /**
   * Pyth PULL-oracle (receiver) accounts. The program rejects anything not
   * owned by the receiver or push-oracle program, so a legacy Pyth v2 price
   * account here reads as `StaleOracle` rather than as a wrong address.
   */
  pythSolUsd: PublicKey;
  pythJitosolUsd?: PublicKey;
  jitoStakePool?: PublicKey;
}

export interface ProtocolReserve {
  [key: string]: PublicKey;
}

export interface ProtocolReserves {
  kamino?: ProtocolReserve;
}

export interface NetworkConfig {
  network: Network;
  programIds: ProgramIds;
  tokenMints: TokenMints;
  oracles: OracleAddresses;
  protocolReserves?: ProtocolReserves;
  connection: Connection;
  rpcUrl: string;
}

// ============================================================
// Network Detection
// ============================================================

/**
 * Which cluster are we on.
 *
 * Delegates to `resolveConnection` so there is exactly ONE answer in the
 * process. Two independent detections is how the keeper ended up on devnet
 * while `freeze-check` and `oracle-doctor` talked to mainnet.
 *
 * It no longer ends in `return "devnet"`. That default meant an unset RPC — the
 * state this repo's own `.env` shipped in — pointed the keeper at a chain where
 * Phoenix, Kamino, Jupiter and the Pyth receiver accounts do not exist, so every
 * duty failed for a reason that had nothing to do with the real problem.
 */
export function detectNetwork(): Network {
  return resolveConnection().network;
}

// ============================================================
// JSON Config Loading
// ============================================================

interface ConfigFile {
  network: string;
  programIds: Record<string, string>;
  tokenMints: Record<string, string>;
  oracles: Record<string, string>;
  protocolReserves?: Record<string, Record<string, string>>;
}

function loadConfigFile(network: Network): ConfigFile {
  const configPath =
    network === "mainnet"
      ? path.join(__dirname, ".mainnet-config.json")
      : path.join(__dirname, ".devnet-config.json");

  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  try {
    const data = fs.readFileSync(configPath, "utf-8");
    return JSON.parse(data);
  } catch (error: any) {
    throw new Error(`Failed to load config: ${error.message}`);
  }
}

function parseTokenMints(config: ConfigFile): TokenMints {
  return {
    usdc: new PublicKey(config.tokenMints.usdc),
    wsol: new PublicKey(config.tokenMints.wsol),
    jitosol: new PublicKey(config.tokenMints.jitosol),
  };
}

function parseProgramIds(config: ConfigFile): ProgramIds {
  return {
    keystone: new PublicKey(config.programIds.keystone),
    kamino: new PublicKey(config.programIds.kamino),
    jupiter: new PublicKey(config.programIds.jupiter),
  };
}

function parseOracles(config: ConfigFile): OracleAddresses {
  const oracles: OracleAddresses = {
    pythSolUsd: new PublicKey(config.oracles.pythSolUsd),
  };

  if (config.oracles.pythJitosolUsd) {
    oracles.pythJitosolUsd = new PublicKey(config.oracles.pythJitosolUsd);
  }
  if (config.oracles.jitoStakePool) {
    oracles.jitoStakePool = new PublicKey(config.oracles.jitoStakePool);
  }

  return oracles;
}

function parseProtocolReserves(config: ConfigFile): ProtocolReserves | undefined {
  if (!config.protocolReserves) return undefined;

  const reserves: ProtocolReserves = {};
  for (const [protocol, addresses] of Object.entries(config.protocolReserves)) {
    const parsed: ProtocolReserve = {};
    for (const [key, address] of Object.entries(addresses)) {
      parsed[key] = new PublicKey(address);
    }
    if (protocol === "kamino") reserves.kamino = parsed;
  }
  return reserves;
}

// ============================================================
// Main Configuration Getter
// ============================================================

export function getNetworkConfig(forceNetwork?: Network): NetworkConfig {
  const network = forceNetwork || detectNetwork();
  const config = loadConfigFile(network);

  // Host only. A paid endpoint carries its API key in the URL, and this line ran
  // on every keeper boot straight into the log stream.
  console.log(`🌐 Network: ${network.toUpperCase()}`);
  console.log(`📡 RPC: ${redactUrl(getRpcUrl(network))}`);
  console.log("");

  return {
    network,
    programIds: parseProgramIds(config),
    tokenMints: parseTokenMints(config),
    oracles: parseOracles(config),
    protocolReserves: parseProtocolReserves(config),
    connection: getConnection(network),
    rpcUrl: getRpcUrl(network),
  };
}

// ============================================================
// RPC Connection
// ============================================================

export interface ConnectionConfig {
  commitment: Commitment;
  confirmTransactionInitialTimeout: number;
}

const DEFAULT_CONNECTION_CONFIG: ConnectionConfig = {
  commitment: "confirmed",
  confirmTransactionInitialTimeout: 60000,
};

/**
 * The RPC for a network. The old body warned about a missing mainnet RPC and
 * carried on with the public endpoint — but the warning sat behind
 * `if (network === "mainnet")`, and with no RPC set the network had already
 * resolved to devnet, so it could never print. `resolveConnection` throws
 * instead of returning an endpoint nobody chose.
 */
export function getRpcUrl(network: Network): string {
  // An explicit network is an answer, not a question. Re-deriving it from the
  // environment made every `getNetworkConfig("devnet")` caller demand
  // SOLANA_NETWORK=devnet even though it had already said so in the argument —
  // and with a blank environment the resolver threw before it could compare.
  const url = process.env.SOLANA_RPC_URL?.trim();
  if (url) {
    const declared = process.env.SOLANA_NETWORK?.trim().toLowerCase();
    const conflicts =
      (declared === "mainnet" || declared === "mainnet-beta") && network === "devnet";
    if (conflicts) {
      throw new Error(
        `getRpcUrl("${network}") but SOLANA_NETWORK says mainnet. Refusing to point a ` +
          "devnet script at a mainnet endpoint — unset one of them.",
      );
    }
    return url;
  }
  if (network === "mainnet") {
    // Only reachable when the caller forced mainnet without configuring an RPC;
    // `resolveConnection` raises the same refusal for the keeper's own path.
    return resolveConnection().rpcUrl;
  }
  return "https://api.devnet.solana.com";
}

export function getConnection(
  network: Network,
  config: Partial<ConnectionConfig> = {}
): Connection {
  const rpcUrl = getRpcUrl(network);
  const connectionConfig = { ...DEFAULT_CONNECTION_CONFIG, ...config };
  return new Connection(rpcUrl, connectionConfig);
}

// ============================================================
// Wallet Management
// ============================================================

export function getDefaultWalletPath(network: Network): string {
  const home = process.env.HOME || "";
  return network === "mainnet"
    ? path.join(home, ".config/solana/id.json")
    : path.join(home, ".config/solana/devnet.json");
}

export function loadWallet(network: Network, customPath?: string): Keypair {
  const walletPath = customPath || process.env.WALLET_PATH || getDefaultWalletPath(network);

  if (!fs.existsSync(walletPath)) {
    console.error(`❌ ERROR: Wallet not found at ${walletPath}`);
    console.error("");
    console.error("Options:");
    console.error("  1. Set WALLET_PATH environment variable");
    if (network === "mainnet") {
      console.error("  2. Place mainnet wallet at ~/.config/solana/id.json");
      console.error("");
      console.error("⚠️  MAINNET: Ensure wallet has sufficient SOL for fees");
    } else {
      console.error("  2. Place devnet wallet at ~/.config/solana/devnet.json");
      console.error("  3. Generate: solana-keygen new --outfile ~/.config/solana/devnet.json");
      console.error("");
      console.error("Get devnet SOL: https://faucet.solana.com");
    }
    process.exit(1);
  }

  try {
    const secretKey = JSON.parse(fs.readFileSync(walletPath, "utf-8"));
    const keypair = Keypair.fromSecretKey(Uint8Array.from(secretKey));
    console.log(`🔐 Loaded ${network} wallet:`, keypair.publicKey.toBase58());
    return keypair;
  } catch (error: any) {
    console.error(`❌ ERROR: Failed to load wallet from ${walletPath}`);
    console.error(error.message);
    process.exit(1);
  }
}

// ============================================================
// PDA Derivation (ksUSD vault)
// ============================================================

/**
 * Vault PDA: seeds = [b"vault"].
 *
 * There is exactly one vault per program — the seed scheme does not take a
 * fund_id any more (legacy multi-fund design was removed in May 2026).
 */
export function deriveVaultPDA(programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);
}

/**
 * Withdrawal request PDA: seeds = [b"withdrawal_request", vault, request_id_le].
 */
export function deriveWithdrawalRequestPDA(
  programId: PublicKey,
  vault: PublicKey,
  requestId: number | bigint
): [PublicKey, number] {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64LE(BigInt(requestId));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("withdrawal_request"), vault.toBuffer(), idBuf],
    programId
  );
}

// ============================================================
// Token Decimals & Conversions
// ============================================================

export const DECIMALS = {
  USDC: 6,
  SOL: 9,
  WSOL: 9,
  JITOSOL: 9,
  KSUSD: 6,
  SHARE_PRICE_SCALE: 9,
} as const;

export function toRawAmount(amount: number, decimals: number): bigint {
  return BigInt(Math.floor(amount * Math.pow(10, decimals)));
}

export function fromRawAmount(rawAmount: number | bigint, decimals: number): number {
  return Number(rawAmount) / Math.pow(10, decimals);
}

export function formatUSDC(amount: number | bigint): string {
  return (Number(amount) / 1e6).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function parseUSDC(amount: number): bigint {
  return BigInt(Math.floor(amount * 1e6));
}

export function formatSOL(amount: number): string {
  return (amount / 1e9).toLocaleString(undefined, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

// ============================================================
// Utility Functions
// ============================================================

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry<T>(
  fn: () => Promise<T>,
  attempts: number,
  delayMs: number,
  label: string
): Promise<T> {
  let lastError: Error | undefined;

  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      if (i < attempts - 1) {
        console.warn(`⚠️  ${label} failed (attempt ${i + 1}/${attempts}): ${error.message}`);
        await sleep(delayMs);
      }
    }
  }

  throw lastError;
}

// ============================================================
// Logging
// ============================================================

export function log(level: "INFO" | "WARN" | "ERROR", message: string): void {
  const timestamp = new Date().toISOString();
  const emoji = { INFO: "ℹ️ ", WARN: "⚠️ ", ERROR: "❌" }[level];
  console.log(`[${timestamp}] ${emoji} ${message}`);
}

export function logInfo(message: string): void {
  log("INFO", message);
}

export function logWarn(message: string): void {
  log("WARN", message);
}

export function logError(message: string): void {
  log("ERROR", message);
}
