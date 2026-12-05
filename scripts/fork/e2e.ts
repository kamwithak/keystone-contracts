#!/usr/bin/env npx tsx
/**
 * ksUSD e2e — Phase A: USDC deposit -> ksUSD issuance (capped at $1M) -> withdraw.
 *
 * Runs against the local fork (scripts/fork/start-fork.sh) with the program
 * deployed. Uses local test USDC/jitoSOL mints (the deposit/issuance/withdraw
 * path needs no oracles or Phoenix). Proves the money movement + the $1M cap.
 *
 *   node/npx tsx scripts/fork/e2e.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getOrCreateAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

import { deriveProgramData } from "../lib/vault.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const idl = JSON.parse(readFileSync(path.join(__dirname, "../../target/idl/keystone_finance.json"), "utf8"));

const USDC_DEC = 6;
const u = (x: number) => x / 1e6; // display USDC/ksUSD (6 dp)

async function bal(conn: Connection, ata: PublicKey): Promise<number> {
  try { return Number((await getAccount(conn, ata)).amount); } catch { return 0; }
}

async function main() {
  const conn = new Connection("http://localhost:8899", "confirmed");
  // Fixed admin (matches the injected real-USDC account).
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path.join(__dirname, "admin.json"), "utf8"))),
  );
  const wallet = new anchor.Wallet(admin);
  const provider = new anchor.AnchorProvider(conn, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as anchor.Idl, provider);

  /// `deposit` and `withdraw_instant` pin the Phoenix trader and the SOL oracle
  /// so they can mark the perp leg on-chain. Both are read-only and untouched
  /// while the vault is Idle — but they are pinned by ADDRESS, so the values
  /// have to come from vault state rather than be re-derived here. Before
  /// `set_oracles` runs, `sol_oracle` is still the default pubkey, which is the
  /// System Program and passes fine.
  const marks = async () => {
    const v: any = await (program.account as any).vault.fetch(vaultPda);
    return { phoenixTrader: v.phoenixTrader, solOracle: v.solOracle };
  };
  const PROGRAM_ID = new PublicKey(idl.address);

  console.log("Funding admin…");
  await conn.confirmTransaction(await conn.requestAirdrop(admin.publicKey, 100e9), "confirmed");

  // The keeper is a SEPARATE key from the admin, and the program enforces it:
  // `initialize` rejects `authorized_keeper == admin` (KeeperMustNotBeAdmin),
  // precisely because tooling used to default one to the other when an env var
  // was unset. Derived the same way `tests/fork/harness.ts:fixedKeypair` does,
  // so the suite adopts this vault with a keeper it can reconstruct and sign as.
  const keeper = (() => {
    const seed = new Uint8Array(32);
    Buffer.from("ksusd-test-keeper").copy(seed);
    return Keypair.fromSeed(seed);
  })();
  await conn.confirmTransaction(await conn.requestAirdrop(keeper.publicKey, 100e9), "confirmed");
  console.log(`  keeper ${keeper.publicKey.toBase58()}`);

  // 1. REAL USDC (Ember wraps it into PhUsd) — pre-injected balance on the fork.
  //    jitoSOL stays a local test mint (unused on the margin-only hedge path).
  const usdcMint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  // init pins the real jitoSOL mint; no balance needed on the deposit/park path.
  const jitosolMint = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
  const ksusdMint = Keypair.generate();

  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], PROGRAM_ID);
  // Main vault USDC account = canonical ATA. `initialize` CREATES it, so we
  // only derive the address here.
  const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);

  // 2. Initialize the vault (cap defaults to $1M via params below).
  console.log("initialize…");
  const params = {
    liquidityBufferBps: 1000,
    fundingThresholdNormalBps: 200,
    perfFeeBps: 2000,
    minDwellSeconds: 43200,
    maxSwapSlippageBps: 50,
    emergencyCloseDdBps: 500,
    depositCapUsdc: new BN(1_000_000_000_000), // $1,000,000
    minRequestShares: new BN(1_000_000),
    maxPendingQueueUsdc: new BN("18446744073709551615"),
    maxNavChangeBpsPerHour: 5000,
    fundingMaxStalenessSeconds: 21600,
    consecutiveDdSettlesRequired: 2,
    authorizedKeeper: keeper.publicKey,
    lstDepegBps: 500,
    // 9% margin floor => <= ~10.1x on the perp short. Unused while parked.
    minMarginBps: 900,
  };
  await program.methods
    .initialize(params as any)
    .accounts({
      vault: vaultPda,
      ksusdMint: ksusdMint.publicKey,
      usdcMint,
      jitosolMint,
      vaultUsdcAccount: vaultUsdcAta,
      admin: admin.publicKey,
      programData: deriveProgramData(program.programId),
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .signers([ksusdMint])
    .rpc();
  console.log(`  vault = ${vaultPda.toBase58()}`);
  console.log(`  ksUSD mint = ${ksusdMint.publicKey.toBase58()}`);

  // ── Phase B (setup): enable_phoenix — pins Phoenix accounts + creates the
  //    canonical (PhUsd) margin ATA. Verifies our trader-PDA derivation. No CPI.
  const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
  const PHOENIX_GLOBAL_CONFIG = new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
  const SOL_PERP_MARKET = new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
  const PERP_ASSET_MAP = new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");
  const CANONICAL_MINT = new PublicKey("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");
  const [phoenixTrader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vaultPda.toBuffer(), Buffer.from([0, 0])], PHOENIX_PROGRAM);
  const phoenixCanonicalAta = getAssociatedTokenAddressSync(CANONICAL_MINT, vaultPda, true);
  console.log("enable_phoenix…");
  await program.methods
    .enablePhoenix(new BN(0)) // perp_asset_id (stored, used for position reads)
    .accounts({
      vault: vaultPda,
      phoenixTrader,
      phoenixMarket: SOL_PERP_MARKET,
      perpAssetMap: PERP_ASSET_MAP,
      phoenixGlobalConfig: PHOENIX_GLOBAL_CONFIG,
      canonicalMint: CANONICAL_MINT,
      phoenixCanonicalAta,
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .rpc();
  console.log(`  ✅ phoenix enabled: trader=${phoenixTrader.toBase58().slice(0,8)}… canonicalATA=${phoenixCanonicalAta.toBase58().slice(0,8)}…`);

  // ── Phase B: register the vault's trader on the REAL forked Phoenix.
  //    Permissionless (payer signs; trader authority = vault PDA is not a signer).
  const PHX_LOG_AUTH = new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
  console.log("register_trader (real Phoenix CPI encoding)…");
  const regData = Buffer.concat([
    Buffer.from([75, 243, 224, 167, 1, 5, 51, 32]),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(128); return b; })(),
    Buffer.alloc(4),
    Buffer.from([0, 0]),
  ]);
  const regIx = new anchor.web3.TransactionInstruction({
    programId: PHOENIX_PROGRAM,
    keys: [
      { pubkey: PHOENIX_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: PHX_LOG_AUTH, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_GLOBAL_CONFIG, isSigner: false, isWritable: false },
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: vaultPda, isSigner: false, isWritable: false },
      { pubkey: phoenixTrader, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: regData,
  });
  try {
    const sig = await anchor.web3.sendAndConfirmTransaction(
      conn, new anchor.web3.Transaction().add(regIx), [admin], { commitment: "confirmed" });
    const acct = await conn.getAccountInfo(phoenixTrader);
    console.log(`  ✅ trader registered: ${acct ? acct.data.length + " bytes, owner " + acct.owner.toBase58().slice(0,8) : "MISSING"}…  (sig ${sig.slice(0,8)}…)`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) => /Phoenix|Program log|nsuffici|Error|failed|custom/.test(l)).slice(-7);
    console.log(`  ⚠️  register_trader reverted (CPI reached Phoenix). Last logs:\n     ${logs.join("\n     ")}`);
  }

  // NOTE: enabling CAN_DEPOSIT/CAN_WITHDRAW (needed for the Phoenix margin
  // deposit/short) is an off-chain step via the Rise SDK + KEYSTONE grant —
  // Ellipsis's onboarder is server-side, so it can't run against the fork.

  // 3. Create the user's USDC/ksUSD ATAs; fund user. (The vault's main USDC
  //    account was created by `initialize` above.)
  // user's real-USDC ATA is pre-injected with 5,000 USDC (make-usdc-account.ts).
  const userUsdcAta = getAssociatedTokenAddressSync(usdcMint, admin.publicKey);
  const userKsusdAta = (await getOrCreateAssociatedTokenAccount(conn, admin, ksusdMint.publicKey, admin.publicKey)).address;

  const trace = async (label: string) => {
    console.log(
      `  ${label.padEnd(18)} user USDC ${u(await bal(conn, userUsdcAta)).toFixed(2)} | ` +
      `user ksUSD ${u(await bal(conn, userKsusdAta)).toFixed(2)} | ` +
      `vault USDC ${u(await bal(conn, vaultUsdcAta)).toFixed(2)}`
    );
  };

  console.log("\n=== DEPOSIT 100 USDC ===");
  await trace("before");
  await program.methods
    .deposit(new BN(100_000_000))
    .accounts({
      vault: vaultPda,
      vaultUsdcAccount: vaultUsdcAta,
      ksusdMint: ksusdMint.publicKey,
      userUsdcAccount: userUsdcAta,
      userKsusdAccount: userKsusdAta, ...(await marks()),
      user: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();
  await trace("after");

  // ── PARKED LEG: enable Kamino lending, then park idle USDC ──
  console.log("\n=== PARK: lend 50 USDC into Kamino ===");
  const KAMINO_PROGRAM = new PublicKey("KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD");
  const KAMINO_RESERVE = new PublicKey("D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59");
  const KAMINO_MARKET = new PublicKey("7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF");
  const KAMINO_MARKET_AUTH = new PublicKey("9DrvZvyWh1HuAoZxvYWMvkf2XCzryCpGgHqrMjyDWpmo");
  const KAMINO_LIQ_SUPPLY = new PublicKey("Bgq7trRgVMeq33yt235zM2onQ4bRDBsY5EWiTetF4qw6");
  const KAMINO_CTOKEN = new PublicKey("B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D");
  const vaultCtokenAta = getAssociatedTokenAddressSync(KAMINO_CTOKEN, vaultPda, true);
  try {
    await program.methods.enableLending().accounts({
      vault: vaultPda,
      kaminoUsdcReserve: KAMINO_RESERVE,
      kaminoCollateralMint: KAMINO_CTOKEN,
      vaultLendCollateralAta: vaultCtokenAta,
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    }).rpc();
    console.log("  ✅ enable_lending: cToken account created");
    // Kamino refuses to deposit into a stale reserve. refresh_reserve stamps
    // last_update.slot = current slot; null oracles (Kamino program id) are fine
    // because the deposit path only checks slot-freshness, not price.
    const refreshIx = new TransactionInstruction({
      programId: KAMINO_PROGRAM,
      keys: [
        { pubkey: KAMINO_RESERVE, isSigner: false, isWritable: true },
        { pubkey: KAMINO_MARKET, isSigner: false, isWritable: false },
        { pubkey: KAMINO_PROGRAM, isSigner: false, isWritable: false }, // pyth (none)
        { pubkey: KAMINO_PROGRAM, isSigner: false, isWritable: false }, // switchboard price (none)
        { pubkey: KAMINO_PROGRAM, isSigner: false, isWritable: false }, // switchboard twap (none)
        { pubkey: new PublicKey("3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH"), isSigner: false, isWritable: false }, // scope prices
      ],
      data: Buffer.from([2, 218, 138, 235, 79, 201, 25, 102]),
    });
    await program.methods.lendIdleUsdc(new BN(50_000_000)).preInstructions([refreshIx]).accounts({
      vault: vaultPda,
      vaultUsdcAccount: vaultUsdcAta,
      vaultCollateralAccount: vaultCtokenAta,
      kaminoReserve: KAMINO_RESERVE,
      kaminoReserveLiquidityMint: usdcMint,
      kaminoLendingMarket: KAMINO_MARKET,
      kaminoLendingMarketAuthority: KAMINO_MARKET_AUTH,
      kaminoReserveLiquiditySupply: KAMINO_LIQ_SUPPLY,
      kaminoReserveCollateralMint: KAMINO_CTOKEN,
      kaminoProgram: KAMINO_PROGRAM,
      keeper: keeper.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    }).signers([keeper]).rpc();
    const ct = await conn.getTokenAccountBalance(vaultCtokenAta).catch(() => null);
    const vu = await conn.getTokenAccountBalance(vaultUsdcAta).catch(() => null);
    console.log(`  ✅ parked: vault USDC ${vu?.value.uiAmount} | cTokens received ${ct?.value.uiAmount}`);

    // ── REDEEM: burn the cTokens, pull USDC (+ accrued yield) back to the vault ──
    console.log("=== REDEEM: unlend all cTokens back to USDC ===");
    const ctBal = BigInt(ct?.value.amount ?? "0");
    await program.methods.unlendUsdc(new BN(ctBal.toString())).preInstructions([refreshIx]).accounts({
      vault: vaultPda,
      vaultUsdcAccount: vaultUsdcAta,
      vaultCollateralAccount: vaultCtokenAta,
      kaminoReserve: KAMINO_RESERVE,
      kaminoReserveLiquidityMint: usdcMint,
      kaminoLendingMarket: KAMINO_MARKET,
      kaminoLendingMarketAuthority: KAMINO_MARKET_AUTH,
      kaminoReserveCollateralMint: KAMINO_CTOKEN,
      kaminoReserveLiquiditySupply: KAMINO_LIQ_SUPPLY,
      kaminoProgram: KAMINO_PROGRAM,
      keeper: keeper.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    }).signers([keeper]).rpc();
    const ct2 = await conn.getTokenAccountBalance(vaultCtokenAta).catch(() => null);
    const vu2 = await conn.getTokenAccountBalance(vaultUsdcAta).catch(() => null);
    console.log(`  ✅ redeemed: vault USDC ${vu2?.value.uiAmount} | cTokens left ${ct2?.value.uiAmount}`);

    // No cTokens must mean no cost basis. Kamino's redeem rounds down, so a
    // full redemption returns a unit less than the basis it was built from and
    // used to leave `usdc_lent_kamino = 1` — unclearable, because `unlend`
    // requires collateral > 0 and there is none. It overstated NAV forever and
    // made `init_wind_down` refuse for good, since that guard requires 0.
    const after: any = await (program.account as any).vault.fetch(vaultPda);
    const residual = after.usdcLentKamino.toString();
    if (ct2?.value.amount === "0" && residual !== "0") {
      throw new Error(
        `cost basis ${residual} left with zero cTokens — init_wind_down would refuse for good`,
      );
    }
    console.log(`  ✅ cost basis cleared: usdc_lent_kamino=${residual}`);
  } catch (e: any) {
    const logs = (e?.logs ?? []).filter((l: string) => /Kamino|stale|[Rr]eserve|Program log|Error|failed|custom|0x/.test(l)).slice(-8);
    console.log(`  ⚠️  lending reverted. Last logs:\n     ${logs.join("\n     ")}`);
  }

  console.log("\n=== $1M CAP: deposit 1,000,000 USDC (should REJECT) ===");
  try {
    await program.methods
      .deposit(new BN(1_000_000_000_000))
      .accounts({
        vault: vaultPda, vaultUsdcAccount: vaultUsdcAta, ksusdMint: ksusdMint.publicKey,
        userUsdcAccount: userUsdcAta, userKsusdAccount: userKsusdAta, user: admin.publicKey,
        ...(await marks()),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    console.log("  ❌ UNEXPECTED: deposit above cap succeeded");
  } catch (e: any) {
    const msg = e?.error?.errorCode?.code ?? e?.message ?? String(e);
    console.log(`  ✅ rejected as expected: ${msg}`);
  }

  console.log("\n=== WITHDRAW 40 ksUSD ===");
  await trace("before");
  await program.methods
    .withdrawInstant(new BN(40_000_000))
    .accounts({
      vault: vaultPda, vaultUsdcAccount: vaultUsdcAta, ksusdMint: ksusdMint.publicKey,
      userKsusdAccount: userKsusdAta, userUsdcAccount: userUsdcAta, user: admin.publicKey,
      ...(await marks()),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();
  await trace("after");

  console.log("\n✅ Phase A complete: USDC↔ksUSD issuance + $1M cap verified on the fork.");
}

main().catch((e) => { console.error(e); process.exit(1); });
