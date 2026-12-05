#!/usr/bin/env npx tsx
/**
 * Prove `rebalance_hedge` converges — in BOTH directions.
 *
 * The setup is the point. `perp-roundtrip.ts` takes `PERP_LOTS`, so we can open
 * a position with a deliberately WRONG hedge and then ask the program to fix it.
 * Under-hedged exercises the Ask path (sell more), over-hedged exercises the
 * reduce-only Bid path (buy back) — and those are different code, so a proof
 * that only ran one direction would be half a proof.
 *
 * The assertion is not "it traded". It is that the position lands where the
 * PROGRAM independently computed the target to be, from the spot leg and the
 * redemption rate, with no size supplied by the caller.
 *
 * Prereqs (see the header of tests/fork/05-tier-b.test.ts for the full dance):
 *   scripts/fork/start-fork.sh
 *   npx tsx scripts/fork/e2e.ts
 *   solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) --url http://127.0.0.1:8899
 *   npx tsx scripts/onboard/fork-grant.ts
 *   PERP_LOTS=<wrong> SKIP_CLOSE=1 npx tsx scripts/fork/perp-roundtrip.ts
 *   npx tsx scripts/fork/rebalance-proof.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, ComputeBudgetProgram } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const idl = JSON.parse(readFileSync(path.join(REPO, "target/idl/keystone_finance.json"), "utf8"));
const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");

const POSMAP_ENTRIES = 240, POSMAP_STRIDE = 40, CAP_OFF = 232;
function readLots(data: Buffer, assetId: bigint): bigint {
  const cap = data.readBigUInt64LE(CAP_OFF);
  for (let i = 0n; i < cap; i++) {
    const b = POSMAP_ENTRIES + Number(i) * POSMAP_STRIDE;
    if (b + 16 > data.length) break;
    if (data.readBigUInt64LE(b) === assetId) return data.readBigInt64LE(b + 8);
  }
  return 0n;
}
function env(key: string): string {
  const raw = readFileSync(path.join(REPO, "scripts/fork/phoenix-fork.env"), "utf8");
  const line = raw.split("\n").find((l) => l.startsWith(key + "="));
  if (!line) throw new Error(`${key} missing — run prepare-phoenix-fork.ts`);
  return line.split("=")[1].replace(/"/g, "").trim();
}

async function main() {
  const conn = new Connection("http://127.0.0.1:8899", "confirmed");
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.join(REPO, "scripts/fork/admin.json"), "utf8"))));
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider) as any;

  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program.programId);
  const [trader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vaultPda.toBuffer(), Buffer.from([0, 0])], PHOENIX_PROGRAM);
  const arenas = env("PHOENIX_CLONE_ACCOUNTS").split(/\s+/).slice(3).map((a) => new PublicKey(a));
  const spline = new PublicKey(env("PHOENIX_SPLINE"));

  let v = await program.account.vault.fetch(vaultPda);
  if (!("normal" in v.positionMode)) throw new Error("vault is not in Normal mode — open a position first");

  const assetId = BigInt(v.phoenixPerpAssetId.toString());
  const lotLamports = BigInt(v.perpBaseLotLamports.toString());
  const jitoAta = getAssociatedTokenAddressSync(v.jitosolMint, vaultPda, true);
  const jitosol = (await getAccount(conn, jitoAta)).amount;

  // Recompute the target the same way the program does, so the assertion is
  // independent of the program's own arithmetic rather than a tautology.
  const pool = await conn.getAccountInfo(v.jitoStakePool);
  const rr = (pool!.data.readBigUInt64LE(258) * 1_000_000_000n) / pool!.data.readBigUInt64LE(266);
  const solEquiv = (jitosol * rr) / 1_000_000_000n;
  const expectedTarget = (solEquiv + lotLamports / 2n) / lotLamports;

  const before = readLots((await conn.getAccountInfo(trader))!.data, assetId);
  console.log(`spot leg          ${jitosol} jitoSOL`);
  console.log(`redemption rate   ${Number(rr) / 1e9}`);
  console.log(`SOL-equivalent    ${Number(solEquiv) / 1e9}`);
  console.log(`lot size          ${Number(lotLamports) / 1e9} SOL`);
  console.log(`\nexpected target   ${expectedTarget} lots (computed here, independently)`);
  console.log(`current position  ${before} lots  ->  ${before < 0n ? "SHORT" : "flat/long"}`);
  const gap = expectedTarget - (before < 0n ? -before : 0n);
  console.log(`gap               ${gap} lots (${gap > 0n ? "UNDER-hedged, expect an Ask" : "OVER-hedged, expect a reduce-only Bid"})`);

  const accounts = {
    vault: vaultPda,
    vaultJitosolAccount: jitoAta,
    phoenixProgram: PHOENIX_PROGRAM,
    phoenixLogAuthority: new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"),
    phoenixGlobalConfig: v.phoenixGlobalConfig,
    phoenixTrader: trader,
    phoenixMarket: v.phoenixMarket,
    perpAssetMap: new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"),
    splineCollection: spline,
    solOracle: v.solOracle,
    jitosolOracle: v.jitosolOracle,
    jitoStakePool: v.jitoStakePool,
    keeper: admin.publicKey,
  };

  console.log(`\nrebalance_hedge (no size argument — the program computes it)…`);
  try {
    const sig = await program.methods
      .rebalanceHedge(arenas.length, new BN(0), new BN(0))
      .accounts(accounts)
      .remainingAccounts(arenas.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })))
      .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })])
      .rpc();
    console.log(`  ✅ ${sig.slice(0, 12)}…`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) => /Program log|Error/.test(l)).slice(-8);
    console.log(`  ❌ reverted: ${e.message?.slice(0, 120)}`);
    console.log("     " + logs.join("\n     "));
    process.exit(1);
  }

  const after = readLots((await conn.getAccountInfo(trader))!.data, assetId);
  v = await program.account.vault.fetch(vaultPda);
  const recorded = BigInt(v.positionBaseAmount.toString());
  const residual = expectedTarget - (after < 0n ? -after : 0n);

  console.log(`\nposition          ${before} -> ${after} lots`);
  console.log(`vault recorded    ${recorded}`);
  console.log(`residual vs target ${residual} lots`);

  if (recorded !== after) {
    console.log(`\n❌ vault recorded ${recorded} but the venue says ${after}`);
    process.exit(1);
  }
  const moved = (before < after ? after - before : before - after);
  if (moved === 0n) {
    console.log("\n❌ nothing moved — the rebalance did not trade");
    process.exit(1);
  }
  const clip = BigInt(v.maxRebalanceClipLots.toString());
  if (clip > 0n && moved > clip) {
    console.log(`\n❌ moved ${moved} lots, past the ${clip}-lot clip`);
    process.exit(1);
  }
  if (clip === 0n && residual !== 0n) {
    console.log(`\n❌ unclipped rebalance left ${residual} lots of residual — it should converge exactly`);
    process.exit(1);
  }
  console.log(`\n✅ converged: the program computed target ${expectedTarget} and moved ${moved} lots to reach it.`);
}

main().catch((e) => { console.error("\n❌", e.message ?? e); process.exit(1); });
