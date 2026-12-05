#!/usr/bin/env npx tsx
/**
 * The keeper's Pyth refresh, proven end to end on the fork.
 *
 * WHAT THIS SETTLES
 * The sponsored jitoSOL/USD account is written roughly once a day in practice
 * — measured 17.9 hours old on 2026-08-22 — while the program allows 3600s for
 * a valuation read and 300s for the depeg comparison. Left alone, Normal mode
 * on mainnet cannot run: `attest_nav`, `open_position` and `close_position` all
 * revert `StaleOracle`.
 *
 * The answer is that `update_price_feed` on the push-oracle program takes only
 * a `payer` signer. Anyone may refresh a canonical account, and it is written
 * IN PLACE, so `vault.jitosol_oracle` stays pinned and no on-chain state has to
 * change. This script proves that claim rather than asserting it:
 *
 *   1. boot with the jitoSOL mark stale, as mainnet actually has it
 *   2. `attest_nav` must FAIL — this is the outage, reproduced
 *   3. run the keeper's refresh (Hermes -> post VAA -> update_price_feed)
 *   4. the SAME account is now fresh, and `attest_nav` must SUCCEED
 *
 * Prereqs:
 *   PYTH_FORK_STALE_JITOSOL=1 scripts/fork/start-fork.sh
 *   npx tsx scripts/fork/e2e.ts
 *   npx tsx scripts/fork/pyth-refresh-proof.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotent,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

import {
  JITOSOL_USD_FEED_ID,
  JITOSOL_USD_ORACLE,
  readFeed,
  refreshCanonicalFeeds,
  SOL_USD_ORACLE,
} from "../lib/pyth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
const RPC = process.env.TEST_RPC_URL ?? "http://127.0.0.1:8899";
const JITO_STAKE_POOL = new PublicKey("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

/** The validator's clock, not the host's — see tests/fork/harness.ts. */
async function chainNow(conn: Connection): Promise<number> {
  const info = await conn.getAccountInfo(new PublicKey("SysvarC1ock11111111111111111111111111111111"));
  if (!info) throw new Error("clock sysvar unreadable");
  return Number(info.data.readBigInt64LE(32));
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const idl = JSON.parse(readFileSync(path.join(REPO, "idl/keystone_finance.json"), "utf8"));
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.join(REPO, "scripts/fork/admin.json"), "utf8"))),
  );
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  const program = new Program(idl as anchor.Idl, provider);
  const programId = new PublicKey(idl.address);
  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);

  const v: any = await (program.account as any).vault.fetch(vaultPda);
  const vaultUsdcAta = getAssociatedTokenAddressSync(v.usdcMint, vaultPda, true);
  const vaultJitosolAta = getAssociatedTokenAddressSync(v.jitosolMint, vaultPda, true);
  await createAssociatedTokenAccountIdempotent(
    conn, admin, v.jitosolMint, vaultPda, {}, undefined, undefined, true);

  if (!v.oraclesInitialized) {
    await (program.methods as any).setOracles().accounts({
      vault: vaultPda,
      solOracle: SOL_USD_ORACLE,
      jitosolOracle: JITOSOL_USD_ORACLE,
      jitoStakePool: JITO_STAKE_POOL,
      admin: admin.publicKey,
    }).rpc();
    console.log("set_oracles -> canonical mainnet accounts");
  }

  /** `attest_nav` is the pure valuation probe: re-attest the cached NAV. */
  async function attestNav(): Promise<string | null> {
    const cur: any = await (program.account as any).vault.fetch(vaultPda);
    try {
      await (program.methods as any)
        .attestNav(new BN(cur.cachedNavUsdc.toString()))
        .accounts({
          vault: vaultPda,
          vaultUsdcAccount: vaultUsdcAta,
          vaultJitosolAccount: vaultJitosolAta,
          solOracle: SOL_USD_ORACLE,
          jitosolOracle: JITOSOL_USD_ORACLE,
          phoenixTrader: cur.raw.phoenixTrader,
          jitoStakePool: cur.jitoStakePool,
          keeper: admin.publicKey,
        })
        .rpc();
      return null;
    } catch (e: any) {
      return e?.error?.errorCode?.code ?? e?.message?.slice(0, 80) ?? "unknown";
    }
  }

  const now0 = await chainNow(conn);
  const before = await readFeed(conn, JITOSOL_USD_ORACLE, JITOSOL_USD_FEED_ID, now0);
  console.log(`\n1. jitoSOL/USD before: $${before.price.toFixed(4)}, ${before.ageSeconds}s old ` +
              `(valuation ok: ${before.freshForValuation}, depeg ok: ${before.freshForDepeg})`);

  const failed = await attestNav();
  console.log(`2. attest_nav on that mark: ${failed ?? "SUCCEEDED"}`);
  if (before.freshForValuation) {
    console.log("\n   The mark is not stale, so there is no outage to recover from.");
    console.log("   Boot with PYTH_FORK_STALE_JITOSOL=1 to reproduce mainnet's state.");
    process.exit(1);
  }
  if (failed !== "StaleOracle") {
    console.log(`\n❌ expected attest_nav to revert StaleOracle, got ${failed ?? "success"}`);
    process.exit(1);
  }

  console.log(`\n3. refreshing ${JITOSOL_USD_ORACLE.toBase58()} via update_price_feed…`);
  const sigs = await refreshCanonicalFeeds(conn, admin, { feedIds: [JITOSOL_USD_FEED_ID] });
  for (const s of sigs) console.log(`     ${s}`);

  const now1 = await chainNow(conn);
  const after = await readFeed(conn, JITOSOL_USD_ORACLE, JITOSOL_USD_FEED_ID, now1);
  console.log(`\n4. jitoSOL/USD after:  $${after.price.toFixed(4)}, ${after.ageSeconds}s old ` +
              `(valuation ok: ${after.freshForValuation}, depeg ok: ${after.freshForDepeg})`);

  if (!after.address.equals(before.address)) {
    console.log("\n❌ the refresh moved the account — the vault's pinned address would break");
    process.exit(1);
  }
  const ok = await attestNav();
  console.log(`5. attest_nav after refresh: ${ok ?? "SUCCEEDED"}`);
  if (ok !== null) {
    console.log(`\n❌ still failing after refresh: ${ok}`);
    process.exit(1);
  }

  console.log(
    `\n✅ Recovered in place. Same address (${before.address.toBase58().slice(0, 8)}…), ` +
    `${before.ageSeconds}s -> ${after.ageSeconds}s, and Normal mode's NAV path works again.`,
  );
}

main().catch((e) => {
  console.error(`pyth-refresh-proof failed: ${e.message}`);
  process.exit(1);
});
