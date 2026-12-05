#!/usr/bin/env npx tsx
/**
 * Phase B — the perp round-trip on the fork.
 *
 * This is the last unproven CPI in the system: `open_position` -> read back the
 * realized fill -> `close_position`. Everything before it (issuance, the cap,
 * redemption, `register_trader`, the capability grant) is already green.
 *
 * MARGIN-ONLY, deliberately. `open_position.rs` gates the Jupiter swap on
 * `swap_usdc > 0 && !jupiter_swap_data.is_empty()`, so passing
 * `margin_usdc == usdc_amount` with empty swap data skips Jupiter entirely and
 * exercises exactly the path we need: Ember deposit -> Phoenix DepositFunds ->
 * market order -> `read_trader_base_lots` readback (finding F10). Jupiter route
 * assembly against a forked AMM set is a separate problem, and not the one that
 * verifies the trader-account offsets.
 *
 * Prereqs, in order:
 *   1. anchor build                       (one build only — the real
 *      price reader is part of what this proves; `start-fork.sh` injects Pyth
 *      fixtures restamped to boot so they read as fresh)
 *   2. scripts/fork/start-fork.sh
 *   3. npx tsx scripts/fork/e2e.ts         (initialize + enable_phoenix + register)
 *   4. npx tsx scripts/onboard/fork-grant.ts   (flags 6 -> 63)
 *
 *   npx tsx scripts/fork/perp-roundtrip.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, ComputeBudgetProgram,
  TransactionMessage, VersionedTransaction, AddressLookupTableAccount,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync, getAccount, createAssociatedTokenAccountInstruction,
} from "@solana/spl-token";
import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
const idl = JSON.parse(readFileSync(path.join(REPO, "target/idl/keystone_finance.json"), "utf8"));

// ── Pinned mainnet addresses (cloned into the fork) ──────────────────────────
const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const EMBER_PROGRAM = new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
const PHX_LOG_AUTH = new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
const GLOBAL_CONFIG = new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
const CANONICAL_MINT = new PublicKey("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");
const GLOBAL_VAULT = new PublicKey("csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu");
const PERP_ASSET_MAP = new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");
const SOL_PERP_MARKET = new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
const JUPITER_V6 = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const JITOSOL_MINT = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
// close_position withdraws margin back out, so it needs the withdraw queue that
// open_position does not.
const WITHDRAW_QUEUE = new PublicKey("3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K");

/**
 * The Pyth accounts written by `prepare-pyth-fork.ts`, restamped to boot.
 *
 * These used to be `GLOBAL_CONFIG` three times over — under `--features devnet`
 * the readers never dereference the accounts, so any account satisfied the
 * address pins. That is exactly how a total failure of the mainnet reader
 * survived a green perp round-trip. Falling back to GLOBAL_CONFIG here would
 * silently restore that blind spot, so a missing fixture is a hard error.
 */
function pythAccounts(): { solOracle: PublicKey; jitosolOracle: PublicKey; jitoStakePool: PublicKey } {
  const envPath = path.join(REPO, "scripts/fork/pyth-fork.env");
  if (!existsSync(envPath)) {
    throw new Error(
      "scripts/fork/pyth-fork.env is missing — run scripts/fork/start-fork.sh, " +
      "which runs prepare-pyth-fork.ts. The perp path reads real Pyth prices.",
    );
  }
  const kv: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) kv[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  return {
    solOracle: new PublicKey(kv.PYTH_SOL_FRESH),
    jitosolOracle: new PublicKey(kv.PYTH_JITOSOL_FRESH),
    jitoStakePool: new PublicKey(kv.PYTH_JITO_STAKE_POOL),
  };
}

// Trader-account layout — mirrors phoenix_cpi.rs. Verified: 240 + 128*40 = 5360.
const POSMAP_ENTRIES = 240, POSMAP_STRIDE = 40, CAP_OFF = 232;

function readTraderBaseLots(data: Buffer, assetId: bigint): bigint {
  if (data.length < POSMAP_ENTRIES + POSMAP_STRIDE) return 0n;
  const cap = data.readBigUInt64LE(CAP_OFF);
  for (let i = 0n; i < cap; i++) {
    const base = POSMAP_ENTRIES + Number(i) * POSMAP_STRIDE;
    if (base + 16 > data.length) break;
    if (data.readBigUInt64LE(base) === assetId) return data.readBigInt64LE(base + 8);
  }
  return 0n;
}

function env(key: string): string {
  const raw = readFileSync(path.join(__dirname, "phoenix-fork.env"), "utf8");
  const line = raw.split("\n").find((l) => l.startsWith(key + "="));
  if (!line) throw new Error(`${key} missing — run prepare-phoenix-fork.ts`);
  return line.split("=")[1].replace(/"/g, "").trim();
}

const CU_LIMIT = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

/**
 * The Jupiter spot leg, if prepare-jupiter-fork.ts has fetched a route.
 * Without it this runs margin-only, which verifies the trader offsets but never
 * buys jitoSOL — so the vault is short with no spot against it, i.e. not the
 * position the product actually holds.
 */
function loadJupiterRoute(): { data: Buffer; accounts: any[]; minOut: bigint; alts: string[] } | null {
  const f = path.join(__dirname, "jupiter-route.json");
  if (!existsSync(f)) return null;
  const r = JSON.parse(readFileSync(f, "utf8"));
  return {
    data: Buffer.from(r.data, "base64"),
    accounts: r.accounts.map((a: any) => ({
      pubkey: new PublicKey(a.pubkey),
      // The vault PDA signs via invoke_signed inside the program, so it must NOT
      // be marked a signer on the outer transaction — we cannot sign for it here.
      isSigner: false,
      isWritable: a.isWritable,
    })),
    minOut: BigInt(r.otherAmountThreshold ?? "0"),
    alts: (r.addressLookupTableAddresses ?? []) as string[],
  };
}

const short = (s: string) => s.slice(0, 8) + "…";

async function main() {
  const conn = new Connection("http://127.0.0.1:8899", "confirmed");
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.join(__dirname, "admin.json"), "utf8"))),
  );
  const wallet = new anchor.Wallet(admin);
  const provider = new anchor.AnchorProvider(conn, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider) as any;

  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program.programId);
  const [phoenixTrader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vaultPda.toBuffer(), Buffer.from([0, 0])], PHOENIX_PROGRAM);

  const emberState = new PublicKey(env("PHOENIX_EMBER_STATE"));
  const emberVault = new PublicKey(env("PHOENIX_EMBER_VAULT"));
  const spline = new PublicKey(env("PHOENIX_SPLINE"));
  const arenas = env("PHOENIX_CLONE_ACCOUNTS").split(/\s+/).slice(3).map((a) => new PublicKey(a));

  const vaultUsdcAta = getAssociatedTokenAddressSync(USDC_MINT, vaultPda, true);
  const vaultJitoAta = getAssociatedTokenAddressSync(JITOSOL_MINT, vaultPda, true);
  const vaultCanonicalAta = getAssociatedTokenAddressSync(CANONICAL_MINT, vaultPda, true);

  console.log(`vault    ${vaultPda.toBase58()}`);
  console.log(`trader   ${phoenixTrader.toBase58()}`);
  console.log(`arenas   ${arenas.length}`);

  let v = await program.account.vault.fetch(vaultPda);
  const assetId = BigInt(v.phoenixPerpAssetId.toString());
  console.log(`\nmode=${JSON.stringify(v.positionMode)} oracles=${v.oraclesInitialized} phoenix=${v.phoenixInitialized} assetId=${assetId}`);
  console.log(`vault USDC ${(await getAccount(conn, vaultUsdcAta)).amount}`);

  // ── 1. Oracles. The devnet build stubs the readers, so the accounts are
  //    never dereferenced — but `settle`/`open_position` pin them by address,
  //    so they must be passable. Any existing account works.
  const oracleAccounts = pythAccounts();
  if (!v.oraclesInitialized || !v.solOracle.equals(oracleAccounts.solOracle)) {
    console.log("\nset_oracles (real mainnet Pyth accounts, restamped to boot)…");
    await program.methods.setOracles().accounts({
      vault: vaultPda,
      ...oracleAccounts,
      admin: admin.publicKey,
    }).rpc();
    console.log(`  ✅ sol=${short(oracleAccounts.solOracle.toBase58())} ` +
                `jitosol=${short(oracleAccounts.jitosolOracle.toBase58())} ` +
                `pool=${short(oracleAccounts.jitoStakePool.toBase58())}`);
  }

  // ── 2. The vault's jitoSOL ATA must exist — open_position pins it even on
  //    the margin-only path (it is where the spot leg would land).
  if (!(await conn.getAccountInfo(vaultJitoAta))) {
    console.log("creating vault jitoSOL ATA…");
    const ix = createAssociatedTokenAccountInstruction(
      admin.publicKey, vaultJitoAta, vaultPda, JITOSOL_MINT);
    await anchor.web3.sendAndConfirmTransaction(
      conn, new anchor.web3.Transaction().add(ix), [admin], { commitment: "confirmed" });
    console.log("  ✅ created");
  }

  // ── 2b. The dwell timer starts at `initialize`, and e2e sets it to 12h. On a
  //    fork we are opening seconds after init, so relax it. This is the only
  //    param the round-trip needs changed — everything else is launch-realistic.
  if (v.minDwellSeconds !== 0) {
    console.log(`\nupdate_params: min_dwell_seconds ${v.minDwellSeconds} -> 0 (fork only)…`);
    const none = null;
    await program.methods.updateParams({
      // EVERY field must be present, even as null. Anchor's coder mis-encodes an
      // args struct with a missing member: omitting `instantBufferBps` here made
      // `minDwellSeconds: 0` land somewhere else entirely, the tx succeeded, and
      // the dwell stayed at 43200 — open_position then failed MinDwellNotElapsed
      // with no hint that the update had silently not applied.
      liquidityBufferBps: none, instantBufferBps: none,
      fundingThresholdNormalBps: none, perfFeeBps: none,
      minDwellSeconds: 0, maxSwapSlippageBps: none,
      emergencyCloseDdBps: none, depositCapUsdc: none, authorizedKeeper: none,
      minRequestShares: none, maxPendingQueueUsdc: none, maxNavChangeBpsPerHour: none,
      fundingMaxStalenessSeconds: none, consecutiveDdSettlesRequired: none,
      lstDepegBps: none, maxPositionBaseLots: none,
      minMarginBps: none, hurdleAprBps: none,
      perpBaseLotLamports: none, deltaBandBps: none, maxRebalanceClipLots: none,
      hardMarginFloorBps: none, mintWindowSeconds: none, mintLimitPerWindowUsdc: none,
    } as any).accounts({ vault: vaultPda, admin: admin.publicKey }).rpc();
    console.log("  ✅ dwell relaxed");
  }

  // ── 3. settle — seeds the funding EMA that gates open_position. Only the
  //    authorized keeper's value is applied (finding F6); admin is the keeper here.
  console.log("\nsettle (funding +500 bps, keeper-signed)…");
  await program.methods.settle(500).accounts({
    vault: vaultPda,
    vaultUsdcAccount: vaultUsdcAta,
    ...oracleAccounts,
    cranker: admin.publicKey,
  }).rpc();
  v = await program.account.vault.fetch(vaultPda);
  console.log(`  ✅ EMA=${v.fundingAprSmoothedBps} bps · NAV=${v.cachedNavUsdc.toString()}`);

  // ── 4. open_position, margin-only ───────────────────────────────────────────
  const beforeLots = readTraderBaseLots(
    (await conn.getAccountInfo(phoenixTrader))!.data, assetId);
  console.log(`\ntrader base lots BEFORE: ${beforeLots}`);

  // Idempotent: a previous run may have left the vault in Normal. An open there
  // would ADD to that position, which is not what this proof measures, so skip
  // straight to the close.
  const alreadyOpen = "normal" in (v.positionMode as any);
  if (alreadyOpen) {
    console.log("vault already in Normal from a previous run — skipping open, closing it");
  }

  const route = process.env.SKIP_JUPITER ? null : loadJupiterRoute();
  // With a route: deploy 20 USDC, 10 to margin and 10 swapped to jitoSOL — the
  // real hedged shape. Without: all margin, no swap.
  const AMOUNT = new BN(20_000_000);
  const MARGIN = route ? new BN(10_000_000) : AMOUNT;
  // A CEILING, not the size: `open_position` sizes the short on-chain from the
  // jitoSOL the swap delivers. That also means the margin-only path
  // (SKIP_JUPITER) now reverts HedgeSizeMismatch — with no spot leg there is
  // nothing to hedge, which is the program refusing a naked short.
  const LOTS = new BN(Number(process.env.PERP_LOTS ?? "1000000"));
  // FORK DRIFT, and why min_out is not just `route.minOut`.
  //
  // The quote is taken from LIVE mainnet by `prepare-jupiter-fork.ts`; the pool
  // it executes against is CLONED at validator boot, seconds to minutes later,
  // and then frozen forever. Those are two different pool states, so the fill
  // here differs from the quote by however far jitoSOL/USDC moved in that
  // window — a few bps usually, more when the market is busy. Passing the live
  // quote's `minOut` verbatim therefore made this script fail at random on a
  // guard that was working perfectly: it caught a shortfall that exists only
  // because the fork cannot quote its own frozen pool.
  //
  // On mainnet there is no gap — the keeper quotes and sends against the same
  // pool — so the tolerance below is a harness artifact, not a loosening of
  // anything that ships. The guard itself is still proven, in BOTH directions:
  // the impossible-min_out probe below asserts it rejects, and the real open
  // asserts it accepts.
  const FORK_DRIFT_BPS = Number(process.env.FORK_DRIFT_BPS ?? "100");
  const minJitoOut = route
    ? new BN(route.minOut.toString()).muln(10_000 - FORK_DRIFT_BPS).divn(10_000)
    : new BN(0);
  console.log(
    route
      ? `open_position: usdc=${AMOUNT} margin=${MARGIN} swap=${AMOUNT.sub(MARGIN)} ` +
        `shortLots=${LOTS} · Jupiter route ${route.accounts.length} accts, ` +
        `minOut=${minJitoOut} (quote ${route.minOut} less ${FORK_DRIFT_BPS}bps fork drift)`
      : `open_position: usdc=${AMOUNT} margin=${AMOUNT} shortLots=${LOTS} (no Jupiter)`,
  );

  const openAccounts = {
    vault: vaultPda,
    vaultUsdcAccount: vaultUsdcAta,
    vaultJitosolAccount: vaultJitoAta,
    vaultCanonicalAccount: vaultCanonicalAta,
    phoenixProgram: PHOENIX_PROGRAM,
    emberProgram: EMBER_PROGRAM,
    phoenixLogAuthority: PHX_LOG_AUTH,
    phoenixGlobalConfig: GLOBAL_CONFIG,
    phoenixTrader,
    phoenixMarket: SOL_PERP_MARKET,
    perpAssetMap: PERP_ASSET_MAP,
    globalVault: GLOBAL_VAULT,
    splineCollection: spline,
    emberState,
    emberVault,
    canonicalMint: CANONICAL_MINT,
    usdcMint: USDC_MINT,
    jupiterProgram: JUPITER_V6,
    ...oracleAccounts,
    keeper: admin.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
  // remaining_accounts for open_position is [jupiter…, arenas…] — 0 jupiter here.
  const arenaMetas = arenas.map((a) => ({ pubkey: a, isSigner: false, isWritable: true }));
  const jupMetas = route?.accounts ?? [];
  const openRemaining = [...jupMetas, ...arenaMetas];

  /** Build the open_position v0 transaction for a given min_out. */
  async function buildOpen(minOut: BN): Promise<VersionedTransaction> {
    const ix = await program.methods
      .openPosition(
        AMOUNT, MARGIN, LOTS, new BN(0), new BN(0), minOut,
        route ? route.data : Buffer.alloc(0), jupMetas.length, arenas.length,
      )
      .accounts(openAccounts)
      .remainingAccounts(openRemaining)
      .instruction();
    const lookupTables: AddressLookupTableAccount[] = [];
    for (const a of route?.alts ?? []) {
      const res = await conn.getAddressLookupTable(new PublicKey(a));
      if (res.value) lookupTables.push(res.value);
      else console.log(`  ⚠️  lookup table ${a} not on the fork`);
    }
    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({
      payerKey: admin.publicKey,
      recentBlockhash: blockhash,
      instructions: [CU_LIMIT, ix],
    }).compileToV0Message(lookupTables);
    const vtx = new VersionedTransaction(msg);
    vtx.sign([admin]);
    return vtx;
  }

  // The slippage guard, proven to REJECT. Without this the fork-drift tolerance
  // above could be hiding a guard that accepts anything: ask for twice the
  // quote and require `SlippageExceeded`, by simulation so nothing is spent.
  if (!alreadyOpen && route) {
    const impossible = new BN(route.minOut.toString()).muln(2);
    const sim = await conn.simulateTransaction(await buildOpen(impossible), {
      replaceRecentBlockhash: true, sigVerify: false,
    });
    const logs = (sim.value.logs ?? []).join("\n");
    if (!sim.value.err) {
      console.log(`\n❌ open_position ACCEPTED min_out=${impossible} — the swap cannot have`);
      console.log("   produced that, so require_min_received is not enforcing anything.");
      process.exit(1);
    }
    if (!/SlippageExceeded/.test(logs)) {
      console.log(`\n❌ expected SlippageExceeded on min_out=${impossible}, got:`);
      console.log("   " + (sim.value.logs ?? []).slice(-6).join("\n   "));
      process.exit(1);
    }
    console.log(`\nslippage guard rejects min_out=${impossible} (2x quote) ✅`);
  }

  if (!alreadyOpen) try {

    // ~50 accounts does not fit a legacy transaction (1382 > 1232), so the spot
    // leg must go out as v0 with Jupiter's lookup tables. Anchor's .rpc() only
    // builds legacy, hence the manual send.
    const vtx = await buildOpen(minJitoOut);
    console.log(`  tx: v0, ${vtx.serialize().length} bytes`);
    const sig = await conn.sendTransaction(vtx, { skipPreflight: false });
    await conn.confirmTransaction(sig, "confirmed");
    console.log(`  ✅ open_position: ${short(sig)}`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) =>
      /Program log|Error|error|failed|custom|Phoenix|Ember/.test(l)).slice(-14);
    console.log(`  ❌ open_position reverted: ${e.message?.slice(0, 130)}`);
    console.log("     " + logs.join("\n     "));
    process.exit(1);
  }

  const afterLots = readTraderBaseLots(
    (await conn.getAccountInfo(phoenixTrader))!.data, assetId);
  v = await program.account.vault.fetch(vaultPda);
  const recorded = BigInt(v.positionBaseAmount.toString());

  console.log(`\ntrader base lots AFTER:  ${afterLots}   (delta ${beforeLots - afterLots})`);
  console.log(`vault.position_base_amount: ${recorded}`);
  console.log(`vault.usdc_margin_posted:   ${v.usdcMarginPosted.toString()}`);
  const jitoBal = await getAccount(conn, vaultJitoAta).then((a) => a.amount).catch(() => 0n);
  console.log(`vault jitoSOL (spot leg):   ${jitoBal}${route ? ` (quoted ${route.minOut}+)` : ""}`);
  if (route && jitoBal < route.minOut) {
    console.log(`\n❌ spot leg did not arrive — expected >= ${route.minOut}`);
    process.exit(1);
  }
  if (route) console.log("✅ Jupiter spot leg executed — vault holds jitoSOL against the short.");
  console.log(`mode: ${JSON.stringify(v.positionMode)}`);

  // THE assertion this whole exercise exists for: the on-chain readback of the
  // realized fill must equal what we read independently (finding F10).
  if (recorded !== afterLots) {
    console.log(`\n❌ MISMATCH — program recorded ${recorded}, trader account says ${afterLots}.`);
    console.log("   The offsets in phoenix_cpi::read_trader_base_lots are wrong.");
    process.exit(1);
  }
  console.log("\n✅ F10 verified: the program recorded the REALIZED fill, matching the trader account.");

  // ── 5. close_position ───────────────────────────────────────────────────────
  // SKIP_CLOSE leaves the short OPEN. That is what the trader-layout probe and
  // the keeper's attest_nav tests need — a live position to read a
  // mark-to-market off. Re-running without it closes whatever was left behind.
  if (process.env.SKIP_CLOSE) {
    console.log("\nSKIP_CLOSE set — leaving the position OPEN.");
    console.log(`mode: ${JSON.stringify(v.positionMode)} · base lots ${afterLots}`);
    return;
  }
  console.log("\nclose_position…");
  try {
    const sig = await program.methods
      .closePosition(arenas.length, new BN(0), new BN(0), new BN(0), Buffer.alloc(0))
      .accounts({ ...openAccounts, withdrawQueue: WITHDRAW_QUEUE, jitosolOracle: oracleAccounts.jitosolOracle })
      .remainingAccounts(arenaMetas)
      .preInstructions([CU_LIMIT])
      .rpc();
    console.log(`  ✅ close_position: ${short(sig)}`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) =>
      /Program log|Error|error|failed|custom/.test(l)).slice(-12);
    console.log(`  ❌ close_position reverted: ${e.message?.slice(0, 130)}`);
    console.log("     " + logs.join("\n     "));
    process.exit(1);
  }

  const finalLots = readTraderBaseLots(
    (await conn.getAccountInfo(phoenixTrader))!.data, assetId);
  v = await program.account.vault.fetch(vaultPda);
  console.log(`\ntrader base lots FINAL: ${finalLots}`);
  console.log(`mode: ${JSON.stringify(v.positionMode)} · NAV ${v.cachedNavUsdc.toString()}`);
  console.log("\n✅ Perp round-trip complete — Normal mode opens and closes on real Phoenix.");
}

main().catch((e) => { console.error("\n❌", e.message ?? e); process.exit(1); });
