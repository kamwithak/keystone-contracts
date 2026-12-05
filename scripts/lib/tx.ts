/**
 * The transaction submitter. Every keeper write goes through here.
 *
 * What the old keepers did: bare Anchor `.rpc()` — no priority fee, no compute
 * budget, no simulation, no blockhash refresh, and no error classification, so
 * a permanently-reverting instruction retried forever with an identical log
 * line while a congested network silently dropped everything.
 *
 * What this does per send:
 *   1. simulate (replaceRecentBlockhash, sigVerify off) → real CU cost + a
 *      preflight check on the account set; abort on program error
 *   2. compute-unit limit = simulated CU × margin
 *   3. priority fee = p75 of recent prioritization fees on the writable
 *      accounts, clamped to [min, max]
 *   4. send with maxRetries 0, poll signature status to lastValidBlockHeight
 *   5. on expiry: fresh blockhash, escalated CU price, retry
 *   6. classify: blockhash/rate-limit/timeout = retryable; a program error is
 *      terminal and returns the decoded error name rather than looping
 */

import {
  type AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type SimulatedTransactionResponse,
} from "@solana/web3.js";
import type { KeeperEnv } from "./env.js";
import { log } from "./obs.js";

export class TerminalTxError extends Error {
  readonly logs: string[];
  readonly code: string | undefined;
  constructor(message: string, logs: string[] = [], code?: string) {
    super(message);
    this.name = "TerminalTxError";
    this.logs = logs;
    this.code = code;
  }
}

export class RetriesExhaustedError extends Error {
  readonly attempts: number;
  constructor(message: string, attempts: number) {
    super(message);
    this.name = "RetriesExhaustedError";
    this.attempts = attempts;
  }
}

export interface SendResult {
  signature: string;
  slot?: number;
  computeUnits?: number;
  attempts: number;
}

export interface SimulateResult {
  computeUnits: number;
  logs: string[];
  err: unknown;
}

const RETRYABLE = [
  "blockhash not found",
  "blockheight exceeded",
  "block height exceeded",
  "transaction was not confirmed",
  "node is behind",
  "slot skipped",
  "429",
  "too many requests",
  "timed out",
  "timeout",
  "fetch failed",
  "socket hang up",
  "econnreset",
  "etimedout",
  "service unavailable",
  "502",
  "503",
];

/**
 * A revert is deterministic — retrying wastes fees and hides the failure.
 * Anything that looks like a program error is terminal.
 */
export function isRetryable(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? "").toLowerCase();
  if (msg.includes("custom program error") || msg.includes("anchorerror")) return false;
  return RETRYABLE.some((p) => msg.includes(p));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function writableKeys(ixs: TransactionInstruction[]): PublicKey[] {
  const seen = new Map<string, PublicKey>();
  for (const ix of ixs) {
    for (const k of ix.keys) {
      if (k.isWritable) seen.set(k.pubkey.toBase58(), k.pubkey);
    }
  }
  // getRecentPrioritizationFees caps the account list at 128.
  return [...seen.values()].slice(0, 128);
}

/** p75 of recent prioritization fees on the accounts we'll write, clamped. */
async function priorityFee(
  conn: Connection,
  ixs: TransactionInstruction[],
  env: KeeperEnv,
  escalation: number,
): Promise<number> {
  let base = env.cuPriceMin;
  try {
    const fees = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: writableKeys(ixs) });
    const vals = fees.map((f) => f.prioritizationFee).filter((n) => n > 0).sort((a, b) => a - b);
    if (vals.length) base = vals[Math.floor(vals.length * 0.75)] ?? base;
  } catch (e: any) {
    log.debug("prioritization fee query failed, using floor", { error: e?.message });
  }
  const scaled = Math.ceil(base * escalation);
  return Math.min(env.cuPriceMax, Math.max(env.cuPriceMin, scaled));
}

function decodeSimError(sim: SimulatedTransactionResponse): TerminalTxError {
  const logs = sim.logs ?? [];
  // Anchor surfaces `Program log: AnchorError ... Error Code: X. Error Number: N`
  const named = logs.find((l) => l.includes("Error Code:"));
  const code = named?.match(/Error Code: (\w+)/)?.[1];
  const detail = code ?? JSON.stringify(sim.err);
  return new TerminalTxError(`simulation failed: ${detail}`, logs, code);
}

/** The per-transaction ceiling. `simulate` measures against this, not the default. */
export const MAX_COMPUTE_UNITS = 1_400_000;

/**
 * Build a v0 transaction with compute-budget instructions prepended.
 * `cuLimit === undefined` omits the limit ix entirely.
 */
async function build(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  opts: {
    cuLimit?: number;
    cuPrice?: number;
    blockhash?: string;
    /**
     * Address lookup tables to compress the account list into.
     *
     * Required for anything carrying a Jupiter route: `open_position` with a
     * real route is ~50 accounts, which does not fit a legacy transaction
     * (1382 > 1232) and only fits a v0 message once the route's own tables
     * collapse its accounts to indices (measured 1229 bytes on the fork).
     * Everything else passes `undefined` and compiles exactly as before.
     */
    lookupTables?: AddressLookupTableAccount[];
  },
): Promise<{ tx: VersionedTransaction; blockhash: string; lastValidBlockHeight: number }> {
  let blockhash = opts.blockhash;
  let lastValidBlockHeight = 0;
  {
    const latest = await conn.getLatestBlockhash("confirmed");
    blockhash = blockhash ?? latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  }

  const prefix: TransactionInstruction[] = [];
  if (opts.cuLimit !== undefined) {
    prefix.push(ComputeBudgetProgram.setComputeUnitLimit({ units: opts.cuLimit }));
  }
  if (opts.cuPrice !== undefined) {
    prefix.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: opts.cuPrice }));
  }

  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash!,
    instructions: [...prefix, ...ixs],
  }).compileToV0Message(opts.lookupTables);

  const tx = new VersionedTransaction(msg);
  tx.sign([payer]);
  return { tx, blockhash: blockhash!, lastValidBlockHeight };
}

/**
 * Simulate without sending. Returns measured CU.
 * Throws `TerminalTxError` when the program reverts — callers use this both to
 * size the CU limit and as a preflight correctness check on the account set.
 *
 * The explicit MAX limit is load-bearing, not tidiness. Omitting the
 * compute-budget instruction does NOT give you the 1.4M ceiling — it gives you
 * Solana's 200k-per-instruction DEFAULT. So the sizing simulation used to fail
 * with `exceeded CUs meter` for anything heavier than 200k, which is every perp
 * instruction: `open_position` carries a Jupiter route plus Ember and Phoenix
 * CPIs and needs roughly a million. Because `sendAndConfirm` simulates before
 * it sends, that made those instructions unsendable through the duty runner —
 * the keeper could build a perfectly valid transaction and never get it out.
 */
export async function simulate(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  lookupTables?: AddressLookupTableAccount[],
): Promise<SimulateResult> {
  const { tx } = await build(conn, payer, ixs, { cuLimit: MAX_COMPUTE_UNITS, lookupTables });
  const sim = await conn.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
  });
  if (sim.value.err) throw decodeSimError(sim.value);
  return {
    computeUnits: sim.value.unitsConsumed ?? 0,
    logs: sim.value.logs ?? [],
    err: null,
  };
}

/**
 * Poll for confirmation until the blockhash expires.
 * Returns null on expiry (caller retries with a fresh blockhash) rather than
 * throwing, so an expired-but-maybe-landed tx is never treated as a hard fail.
 */
async function confirm(
  conn: Connection,
  signature: string,
  lastValidBlockHeight: number,
  timeoutMs: number,
): Promise<{ slot: number } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value } = await conn.getSignatureStatuses([signature]);
    const st = value[0];
    if (st) {
      if (st.err) throw new TerminalTxError(`transaction reverted: ${JSON.stringify(st.err)}`);
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        return { slot: st.slot };
      }
    }
    let height: number;
    try {
      height = await conn.getBlockHeight("confirmed");
    } catch {
      height = 0;
    }
    if (height > lastValidBlockHeight) return null; // expired
    await sleep(1_000);
  }
  return null;
}

export interface SendOptions {
  /** Called with the signature BEFORE confirmation, for in-flight recording. */
  onSent?: (signature: string, lastValidBlockHeight: number) => void;
  /** Skip the sizing simulation (only for txs already simulated this tick). */
  skipSimulation?: boolean;
  label?: string;
  /** Lookup tables for routes whose account list will not otherwise fit. */
  lookupTables?: AddressLookupTableAccount[];
}

/** Build → simulate → price → send → confirm, with bounded retries. */
export async function sendAndConfirm(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  env: KeeperEnv,
  opts: SendOptions = {},
): Promise<SendResult> {
  const label = opts.label ?? "tx";

  let cuLimit: number | undefined;
  let measured: number | undefined;
  if (!opts.skipSimulation) {
    // throws TerminalTxError on revert
    const sim = await simulate(conn, payer, ixs, opts.lookupTables);
    measured = sim.computeUnits;
    cuLimit = Math.min(MAX_COMPUTE_UNITS, Math.ceil(sim.computeUnits * env.cuLimitMargin) + 5_000);
    log.debug("simulated", { label, compute_units: sim.computeUnits, cu_limit: cuLimit });
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= env.txAttempts; attempt++) {
    // Escalate the priority fee each retry — an expiry usually means we
    // under-bid for the current congestion level.
    const cuPrice = await priorityFee(conn, ixs, env, Math.pow(2, attempt - 1));
    try {
      const { tx, lastValidBlockHeight } = await build(conn, payer, ixs, {
        cuLimit,
        cuPrice,
        lookupTables: opts.lookupTables,
      });

      const signature = await conn.sendTransaction(tx, { maxRetries: 0, skipPreflight: true });
      opts.onSent?.(signature, lastValidBlockHeight);
      log.debug("sent", { label, signature, attempt, cu_price: cuPrice });

      const res = await confirm(conn, signature, lastValidBlockHeight, env.confirmTimeoutMs);
      if (res) return { signature, slot: res.slot, computeUnits: measured, attempts: attempt };

      lastErr = new Error("blockhash expired before confirmation");
      log.warn("tx expired, retrying with fresh blockhash", { label, signature, attempt });
    } catch (e: any) {
      lastErr = e;
      if (e instanceof TerminalTxError || !isRetryable(e)) throw e;
      log.warn("tx attempt failed (retryable)", { label, attempt, error: e?.message });
    }

    if (attempt < env.txAttempts) {
      const backoff = Math.min(15_000, 1_000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 500);
      await sleep(backoff);
    }
  }

  throw new RetriesExhaustedError(
    `${label}: giving up after ${env.txAttempts} attempts — ${String((lastErr as any)?.message ?? lastErr)}`,
    env.txAttempts,
  );
}

/**
 * Resolve a signature recorded before a crash/timeout.
 *   "landed"  — confirmed on chain; the duty already happened
 *   "failed"  — reverted; safe to re-plan
 *   "expired" — past its blockhash and never seen; safe to re-plan
 *   "pending" — still live; must NOT re-plan this duty yet
 */
export async function resolveSignature(
  conn: Connection,
  signature: string,
  lastValidBlockHeight: number,
): Promise<"landed" | "failed" | "expired" | "pending"> {
  const { value } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
  const st = value[0];
  if (st) {
    if (st.err) return "failed";
    if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return "landed";
    return "pending";
  }
  let height = 0;
  try {
    height = await conn.getBlockHeight("confirmed");
  } catch {
    return "pending"; // can't tell — assume the worst and don't double-send
  }
  return height > lastValidBlockHeight ? "expired" : "pending";
}
