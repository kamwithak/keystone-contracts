#!/usr/bin/env npx tsx
/**
 * Are the vault's oracles actually usable right now?
 *
 * Run this BEFORE deploying, and any time an oracle-reading instruction starts
 * reverting. It answers the two questions the program asks, separately, because
 * they have different answers and different consequences:
 *
 *   valuation  — can `attest_nav` / `open_position` / `close_position` read a
 *                price at all? If no, Normal mode is down.
 *   depeg      — can the guard actually run: both marks inside 300s AND within
 *                120s of each other? If no, `settle` silently skips the guard
 *                (by design — it must not latch a pause on oracle noise), so
 *                the vault is unprotected without anything looking broken.
 *
 * The second one is why this script exists. A skipped guard is invisible: every
 * transaction still succeeds.
 *
 * Usage:
 *   npx tsx scripts/mainnet/oracle-doctor.ts                 # canonical accounts
 *   npx tsx scripts/mainnet/oracle-doctor.ts --vault         # what the vault pins
 *   npx tsx scripts/mainnet/oracle-doctor.ts --refresh       # then fix it
 *   npx tsx scripts/mainnet/oracle-doctor.ts --refresh --dry-run
 *
 * `--refresh` needs a funded keypair (KEEPER_KEYPAIR, or --keypair <path>). It
 * calls `update_price_feed` on the push-oracle program, which is permissionless
 * and writes the CANONICAL account in place, so the vault's pinned addresses
 * stay valid.
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync } from "fs";

import {
  JITOSOL_USD_FEED_ID,
  JITOSOL_USD_ORACLE,
  MAX_ORACLE_AGE_DEPEG,
  MAX_ORACLE_AGE_VALUATION,
  MAX_ORACLE_SKEW,
  readOracleHealth,
  refreshCanonicalFeeds,
  SOL_USD_FEED_ID,
  SOL_USD_ORACLE,
} from "../lib/pyth.js";

// `||` not `??`: a blank SOLANA_RPC_URL must fall through like an unset one,
// or this reads mainnet while the keeper reads devnet off the same value.
const RPC = process.env.SOLANA_RPC_URL || process.env.MAINNET_RPC || "https://api.mainnet-beta.solana.com";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(name);

function loadKeypair(): Keypair {
  const p = arg("--keypair") ?? process.env.KEEPER_KEYPAIR;
  if (!p) throw new Error("--refresh needs --keypair <path> or KEEPER_KEYPAIR");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

/** Read the two oracle addresses the vault actually pins. */
async function vaultOracles(conn: Connection): Promise<[PublicKey, PublicKey]> {
  const idl = JSON.parse(readFileSync(new URL("../../idl/keystone_finance.json", import.meta.url), "utf8"));
  const programId = new PublicKey(idl.address);
  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);
  const info = await conn.getAccountInfo(vaultPda, "confirmed");
  if (!info) throw new Error(`no vault at ${vaultPda.toBase58()} — is the program deployed?`);
  // Offsets from `Vault`: 8 discriminator + admin 32 + pending_admin 32 + bump 1
  // + padding 7 + usdc/jitosol/ksusd mints 96 + phoenix_trader/market/config 96.
  const OFF_SOL_ORACLE = 8 + 32 + 32 + 1 + 7 + 96 + 96;
  const sol = new PublicKey(info.data.subarray(OFF_SOL_ORACLE, OFF_SOL_ORACLE + 32));
  const jitosol = new PublicKey(info.data.subarray(OFF_SOL_ORACLE + 32, OFF_SOL_ORACLE + 64));
  return [sol, jitosol];
}

function line(name: string, f: { price: number; ageSeconds: number; confBps: number; address: PublicKey }) {
  const age = `${f.ageSeconds}s`.padStart(7);
  console.log(
    `  ${name.padEnd(12)} $${f.price.toFixed(4).padStart(10)}  ±${String(f.confBps).padStart(3)}bp  ` +
    `age ${age}   ${f.address.toBase58()}`,
  );
}

async function report(conn: Connection, sol: PublicKey, jitosol: PublicKey) {
  const h = await readOracleHealth(conn, sol, jitosol);
  console.log(`\n  bounds: valuation ${MAX_ORACLE_AGE_VALUATION}s · depeg ${MAX_ORACLE_AGE_DEPEG}s · skew ${MAX_ORACLE_SKEW}s\n`);
  line("SOL/USD", h.sol);
  line("jitoSOL/USD", h.jitosol);
  console.log(`\n  skew between the two marks: ${h.skewSeconds}s`);
  console.log(`  valuation reads work:       ${h.valuationOk ? "YES" : "NO"}`);
  console.log(`  depeg guard can run:        ${h.depegGuardOk ? "YES" : "NO"}`);
  for (const p of h.problems) console.log(`    ! ${p}`);
  if (h.valuationOk && !h.depegGuardOk) {
    console.log(
      "\n  The vault is transacting but UNGUARDED: `settle` will skip the depeg\n" +
      "  check and still succeed, so nothing surfaces this on its own. Refresh\n" +
      "  the feeds (--refresh) to arm it.",
    );
  }
  return h;
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  console.log(`rpc: ${RPC}`);

  let [sol, jitosol] = [SOL_USD_ORACLE, JITOSOL_USD_ORACLE];
  if (has("--vault")) {
    [sol, jitosol] = await vaultOracles(conn);
    console.log("reading the addresses pinned on the vault");
  } else {
    console.log("reading the canonical shard-0 accounts");
  }

  let h = await report(conn, sol, jitosol);

  if (has("--refresh")) {
    const dryRun = has("--dry-run");
    const stale = [
      ...(h.sol.freshForDepeg ? [] : [SOL_USD_FEED_ID]),
      ...(h.jitosol.freshForDepeg ? [] : [JITOSOL_USD_FEED_ID]),
    ];
    if (stale.length === 0) {
      console.log("\nnothing to refresh — both marks are already inside the depeg bound.");
    } else {
      console.log(
        `\n${dryRun ? "simulating" : "refreshing"} ${stale.length} feed(s) via ` +
        `update_price_feed (permissionless)…`,
      );
      const payer = dryRun ? Keypair.generate() : loadKeypair();
      const sigs = await refreshCanonicalFeeds(conn, payer, { feedIds: stale, simulateOnly: dryRun });
      for (const s of sigs) console.log(`  ${s}`);
      if (dryRun) {
        console.log("\n  Instructions are well-formed. A real refresh needs a funded payer.");
      } else {
        console.log("\nafter:");
        h = await report(conn, sol, jitosol);
      }
    }
  }

  // Valuation is the hard gate: without it Normal mode cannot run at all.
  process.exit(h.valuationOk ? 0 : 1);
}

main().catch((e) => {
  console.error(`oracle-doctor failed: ${e.message}`);
  process.exit(1);
});
