#!/usr/bin/env npx tsx
/**
 * Point the fork vault's `authorized_keeper` at a separate key.
 *
 * `e2e.ts` bootstraps with admin == keeper, which is convenient but is NOT the
 * shape the keeper bot will run in: `lib/wallet.ts` refuses to start when the
 * two are the same key, because a keeper lives hot on a crank box and its blast
 * radius must be strategy cranking, not custody plus upgrade authority. Run this
 * before exercising the keeper against a fork so the fork matches mainnet.
 *
 * Optionally also relaxes `min_dwell_seconds`, which `e2e.ts` leaves at 12h —
 * the regime duty will not transition until it elapses, so a fork run that
 * wants to exercise `open_position` through the keeper has to clear it.
 *
 * Usage: npx tsx scripts/fork/set-keeper.ts <keeper-keypair.json>
 *          [--dwell <sec>] [--clip <lots>] [--band <bps>]
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const idl = JSON.parse(readFileSync(path.join(REPO, "target/idl/keystone_finance.json"), "utf8"));

async function main() {
  const keeperPath = process.argv[2];
  if (!keeperPath) throw new Error("usage: set-keeper.ts <keeper-keypair.json>");

  const conn = new Connection(process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899", "confirmed");
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.join(REPO, "scripts/fork/admin.json"), "utf8"))));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keeperPath, "utf8"))));
  const argOf = (flag: string): number | null => {
    const i = process.argv.indexOf(flag);
    return i > -1 ? Number(process.argv[i + 1]) : null;
  };
  const dwell = argOf("--dwell");
  const clip = argOf("--clip");
  const band = argOf("--band");

  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider) as any;
  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program.programId);

  // EVERY member of the args struct must appear, null for unset. A missing one
  // silently shifts the borsh encoding and writes the wrong field — and the
  // transaction still succeeds, so nothing tells you it went wrong.
  const n = null;
  await program.methods.updateParams({
    liquidityBufferBps: n, instantBufferBps: n, fundingThresholdNormalBps: n, perfFeeBps: n,
    minDwellSeconds: n as any, maxSwapSlippageBps: n, emergencyCloseDdBps: n,
    depositCapUsdc: n, authorizedKeeper: keeper.publicKey, minRequestShares: n,
    maxPendingQueueUsdc: n, maxNavChangeBpsPerHour: n, fundingMaxStalenessSeconds: n,
    consecutiveDdSettlesRequired: n, lstDepegBps: n, maxPositionBaseLots: n, minMarginBps: n, hurdleAprBps: n,
    perpBaseLotLamports: n, deltaBandBps: n, maxRebalanceClipLots: n,
    hardMarginFloorBps: n, mintWindowSeconds: n, mintLimitPerWindowUsdc: n,
    // Overrides LAST. Every field above is listed explicitly (Anchor needs all
    // of them present), so a spread placed earlier is overwritten by the very
    // `null` it was meant to replace — silently, because the transaction still
    // succeeds and just writes nothing.
    ...(dwell === null ? {} : { minDwellSeconds: dwell }),
    ...(clip === null ? {} : { maxRebalanceClipLots: new BN(clip) }),
    ...(band === null ? {} : { deltaBandBps: band }),
  } as any).accounts({ vault: vaultPda, admin: admin.publicKey }).rpc();

  const v = await program.account.vault.fetch(vaultPda);
  console.log(`authorized_keeper  ${v.authorizedKeeper.toBase58()}`);
  console.log(`admin              ${v.admin.toBase58()}`);
  console.log(`min_dwell_seconds  ${v.minDwellSeconds}`);
  console.log(`delta_band_bps     ${v.deltaBandBps}`);
  console.log(`clip_lots          ${v.maxRebalanceClipLots}`);
  if (!v.authorizedKeeper.equals(keeper.publicKey)) throw new Error("keeper did not take effect");
}

main().catch((e) => { console.error("❌", e.message ?? e); if (e?.logs) console.error(e.logs.slice(-12).join("\n")); process.exit(1); });
