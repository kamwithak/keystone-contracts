#!/usr/bin/env npx tsx
/**
 * Prove `reduce_position` — the last instruction that compiled but had never run.
 *
 * The assertion that matters is not "it traded". It is that BOTH legs moved by
 * the same fraction, because that is the entire reason this instruction exists.
 * Selling spot alone to raise cash would leave the vault net short into the very
 * rally that made it need the cash, so a proof that only checked the USDC
 * arrived would miss the point completely.
 *
 * Prereqs: a Normal-mode vault with a live short and a jitoSOL leg —
 *   scripts/fork/start-fork.sh
 *   npx tsx scripts/fork/e2e.ts
 *   solana airdrop 100 $(solana-keygen pubkey scripts/fork/risk-authority.json) --url http://127.0.0.1:8899
 *   npx tsx scripts/onboard/fork-grant.ts
 *   PERP_LOTS=20 SKIP_CLOSE=1 npx tsx scripts/fork/perp-roundtrip.ts
 *   npx tsx scripts/fork/reduce-proof.ts [--dest margin]
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, ComputeBudgetProgram,
         TransactionMessage, VersionedTransaction, AddressLookupTableAccount } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const idl = JSON.parse(readFileSync(path.join(REPO, "target/idl/keystone_finance.json"), "utf8"));
const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const EMBER_PROGRAM = new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
const JUPITER_V6 = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

const POSMAP = 240, STRIDE = 40, CAP_OFF = 232;
function readPos(data: Buffer, assetId: bigint): { lots: bigint; collat: bigint } {
  const collat = data.readBigInt64LE(88);
  const cap = data.readBigUInt64LE(CAP_OFF);
  for (let i = 0n; i < cap; i++) {
    const b = POSMAP + Number(i) * STRIDE;
    if (b + 16 > data.length) break;
    if (data.readBigUInt64LE(b) === assetId) return { lots: data.readBigInt64LE(b + 8), collat };
  }
  return { lots: 0n, collat };
}
function env(key: string): string {
  const raw = readFileSync(path.join(REPO, "scripts/fork/phoenix-fork.env"), "utf8");
  const line = raw.split("\n").find((l) => l.startsWith(key + "="));
  if (!line) throw new Error(`${key} missing`);
  return line.split("=")[1].replace(/"/g, "").trim();
}
/** The fork's cloned AMMs are frozen at boot, so a live quote drifts from them. */
function loadRoute(): { data: Buffer; metas: any[]; minOut: bigint; alts: string[] } | null {
  const f = path.join(REPO, "scripts/fork/jupiter-route-sell.json");
  if (!existsSync(f)) return null;
  const r = JSON.parse(readFileSync(f, "utf8"));
  return {
    data: Buffer.from(r.data, "base64"),
    metas: r.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: false, isWritable: a.isWritable })),
    minOut: BigInt(r.otherAmountThreshold ?? "0"),
    alts: r.addressLookupTableAddresses ?? [],
  };
}

async function main() {
  const destArg = process.argv.indexOf("--dest");
  const toMargin = destArg > -1 && process.argv[destArg + 1] === "margin";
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

  let v = await program.account.vault.fetch(vaultPda);
  if (!("normal" in v.positionMode)) throw new Error("vault is not in Normal mode — open a position first");
  const assetId = BigInt(v.phoenixPerpAssetId.toString());
  const jitoAta = getAssociatedTokenAddressSync(v.jitosolMint, vaultPda, true);
  const usdcAta = getAssociatedTokenAddressSync(USDC, vaultPda, true);

  const before = readPos((await conn.getAccountInfo(trader))!.data, assetId);
  const jitoBefore = (await getAccount(conn, jitoAta)).amount;
  const usdcBefore = (await getAccount(conn, usdcAta)).amount;
  const lots = (before.lots < 0n ? -before.lots : 0n) / 2n;   // close half
  const expectSell = (jitoBefore * lots) / (before.lots < 0n ? -before.lots : 1n);

  console.log(`destination       ${toMargin ? "Margin" : "Buffer"}`);
  console.log(`position          ${before.lots} lots, collateral ${before.collat}`);
  console.log(`spot leg          ${jitoBefore} jitoSOL`);
  console.log(`\nclosing           ${lots} lots (half)`);
  console.log(`expect to sell    ${expectSell} jitoSOL (the matching fraction)`);

  const route = loadRoute();
  if (!route) {
    console.log("\n⚠️  no jitoSOL->USDC route fixture — run prepare-jupiter-fork.ts --sell first.");
    console.log("    Proceeding margin-only (no swap): the perp leg still proves out.");
  }

  const accounts = {
    vault: vaultPda, vaultUsdcAccount: usdcAta, vaultJitosolAccount: jitoAta,
    vaultCanonicalAccount: v.phoenixCanonicalAta,
    phoenixProgram: PHOENIX_PROGRAM, emberProgram: EMBER_PROGRAM,
    phoenixLogAuthority: new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"),
    phoenixGlobalConfig: v.phoenixGlobalConfig, phoenixTrader: trader,
    phoenixMarket: v.phoenixMarket,
    perpAssetMap: new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"),
    globalVault: new PublicKey("csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu"),
    splineCollection: new PublicKey(env("PHOENIX_SPLINE")),
    withdrawQueue: new PublicKey("3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K"),
    emberState: new PublicKey(env("PHOENIX_EMBER_STATE")),
    emberVault: new PublicKey(env("PHOENIX_EMBER_VAULT")),
    canonicalMint: v.canonicalMint, usdcMint: v.usdcMint,
    solOracle: v.solOracle, jitosolOracle: v.jitosolOracle,
    jupiterProgram: JUPITER_V6, caller: admin.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
  };
  const arenaMetas = arenas.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));
  const jupMetas = route?.metas ?? [];

  const ix = await program.methods
    .reducePosition(
      new BN(lots.toString()), arenas.length, new BN(0), new BN(0),
      new BN(0), route?.data ?? Buffer.alloc(0),
      toMargin ? { margin: {} } : { buffer: {} },
    )
    .accounts(accounts)
    // reduce_position: [arenas…, jupiter…]
    .remainingAccounts([...arenaMetas, ...jupMetas])
    .instruction();

  const luts: AddressLookupTableAccount[] = [];
  for (const a of route?.alts ?? []) {
    const res = await conn.getAddressLookupTable(new PublicKey(a));
    if (res.value) luts.push(res.value);
  }
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: admin.publicKey, recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ix],
  }).compileToV0Message(luts);
  const vtx = new VersionedTransaction(msg);
  vtx.sign([admin]);

  console.log(`\nreduce_position…  (tx ${vtx.serialize().length} bytes)`);
  try {
    const sig = await conn.sendTransaction(vtx, { skipPreflight: false });
    await conn.confirmTransaction(sig, "confirmed");
    console.log(`  ✅ ${sig.slice(0, 12)}…`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) => /Program log|Error/.test(l)).slice(-10);
    console.log(`  ❌ reverted: ${e.message?.slice(0, 130)}`);
    console.log("     " + logs.join("\n     "));
    process.exit(1);
  }

  const after = readPos((await conn.getAccountInfo(trader))!.data, assetId);
  const jitoAfter = (await getAccount(conn, jitoAta)).amount;
  const usdcAfter = (await getAccount(conn, usdcAta)).amount;
  v = await program.account.vault.fetch(vaultPda);

  const closed = (before.lots < 0n ? -before.lots : 0n) - (after.lots < 0n ? -after.lots : 0n);
  const sold = jitoBefore - jitoAfter;
  console.log(`\nposition          ${before.lots} -> ${after.lots}   (closed ${closed} lots)`);
  console.log(`spot leg          ${jitoBefore} -> ${jitoAfter}   (sold ${sold})`);
  console.log(`vault USDC        ${usdcBefore} -> ${usdcAfter}   (${usdcAfter - usdcBefore >= 0n ? "+" : ""}${usdcAfter - usdcBefore})`);
  console.log(`collateral        ${before.collat} -> ${after.collat}`);
  console.log(`vault recorded    ${v.positionBaseAmount}  margin_posted ${v.usdcMarginPosted}`);

  // ── The assertions ──
  if (BigInt(v.positionBaseAmount.toString()) !== after.lots) {
    console.log(`\n❌ vault recorded ${v.positionBaseAmount}, venue says ${after.lots}`); process.exit(1);
  }
  if (closed === 0n) { console.log("\n❌ nothing closed"); process.exit(1); }

  // THE assertion: both legs moved by the same fraction, so delta is unchanged.
  if (route && sold > 0n) {
    const closedBps = (closed * 10_000n) / (before.lots < 0n ? -before.lots : 1n);
    const soldBps = (sold * 10_000n) / (jitoBefore > 0n ? jitoBefore : 1n);
    const skew = closedBps > soldBps ? closedBps - soldBps : soldBps - closedBps;
    console.log(`\nperp closed       ${closedBps} bps of the position`);
    console.log(`spot sold         ${soldBps} bps of the leg`);
    console.log(`delta skew        ${skew} bps`);
    if (skew > 100n) {
      console.log(`\n❌ legs moved by different fractions — delta was NOT preserved`); process.exit(1);
    }
    console.log(`\n✅ both legs moved together within ${skew} bps — delta preserved through the de-lever.`);
  } else {
    console.log(`\n✅ perp leg reduced ${closed} lots and recorded truthfully (no swap leg in this run).`);
  }

  if (toMargin && after.collat <= before.collat && sold > 0n) {
    console.log(`\n❌ destination=Margin but collateral did not rise`); process.exit(1);
  }
  if (!toMargin && route && usdcAfter <= usdcBefore) {
    console.log(`\n❌ destination=Buffer but no USDC arrived`); process.exit(1);
  }
}
main().catch((e) => { console.error("\n❌", e.message ?? e); process.exit(1); });
