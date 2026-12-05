/**
 * A vault without Phoenix must still serve its users.
 *
 * THE BUG THIS PINS (now fixed)
 * `settle.rs` used to `require!(vault.phoenix_initialized)`. Any vault that had
 * not run `enable_phoenix` therefore could not settle at all — and `settle` is
 * the ONLY writer of `last_nav_attest_ts` while Idle, so 30 minutes later
 * `deposit`, `request_withdrawal` and `withdraw_instant` all reverted with
 * `NavStale`. The vault bricked itself half an hour after initialization.
 *
 * The mainnet path now always runs `enable_phoenix`, which makes this a
 * REGRESSION guard rather than a launch-posture test — but the state it pins is
 * still reachable on every fork and devnet bootstrap, and on mainnet in the
 * window between `initialize` and `enable_phoenix`. Parked also remains a live
 * on-chain MODE: the vault enters it whenever funding stops paying, and nothing
 * about the user journey may depend on a position existing.
 *
 * These tests initialize a vault WITHOUT `enable_phoenix` and prove the whole
 * parked user journey works: deposit → settle → NAV fresh → withdraw.
 *
 * They deliberately do NOT use the shared harness, because that one calls
 * `enable_phoenix`. This needs the vault WITHOUT Phoenix, and the vault PDA is
 * a singleton — hence the `01-` filename prefix: node's test runner sorts files
 * alphabetically, and this suite has to claim the vault before `02-keeper`
 * adopts it. It skips itself if the vault is already initialized.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotent,
  createMint,
  getAssociatedTokenAddressSync,
  mintTo,
  transfer,
} from "@solana/spl-token";
import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import {
  fixedKeypair,
  forkAdmin,
  isMainnetFork,
  isValidatorUp,
  pythFixtures,
  REAL_JITOSOL_MINT,
  REAL_USDC_MINT,
  RPC_URL,
} from "./harness.js";
import { deriveVaultPda, fetchVaultView } from "../../scripts/lib/vault.js";
import { simulate } from "../../scripts/lib/tx.js";
import { Connection } from "@solana/web3.js";

import { deriveProgramData } from "../../scripts/lib/vault.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

const up = await isValidatorUp();

/**
 * Only runs on a validator whose vault has NOT been initialized yet — this
 * suite needs to own the singleton so it can leave Phoenix off. Run it against
 * a freshly `--reset` validator, before the main suite.
 */
let claimsVault = false;
if (up) {
  const conn = new Connection(RPC_URL, "confirmed");
  const idl = JSON.parse(
    readFileSync(path.join(__dirname, "../../idl/keystone_finance.json"), "utf8"),
  );
  const info = await conn.getAccountInfo(deriveVaultPda(new PublicKey(idl.address)));
  claimsVault = info === null;
  if (!claimsVault) {
    console.log("\n  ℹ️  vault already initialized — parked-only suite skipped");
    console.log("     run it first against a freshly --reset validator\n");
  }
}

describe("parked-only vault (no Phoenix)", { skip: !up || !claimsVault }, () => {
  it("initializes, settles, and stays usable with phoenix_initialized = false", async () => {
    const conn = new Connection(RPC_URL, "confirmed");
    const idl = JSON.parse(
      readFileSync(path.join(__dirname, "../../idl/keystone_finance.json"), "utf8"),
    );
    const programId = new PublicKey(idl.address);

    // Same identities the shared harness uses — `02-keeper` adopts this vault,
    // and adoption only works if the keeper key matches `authorized_keeper`.
    //
    // On the mainnet fork that means the keypair holding the injected real-USDC
    // account, because `initialize` pins the real mints on any non-`devnet`
    // build and real USDC cannot be minted locally.
    const onFork = await isMainnetFork(conn);
    const admin = onFork ? forkAdmin() : fixedKeypair("admin");
    const keeper = fixedKeypair("keeper");
    for (const kp of [admin, keeper]) {
      if ((await conn.getBalance(kp.publicKey, "confirmed")) < 10e9) {
        await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 100e9), "confirmed");
      }
    }
    const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), {
      commitment: "confirmed",
    });
    const program = new Program(idl as anchor.Idl, provider);

    const usdcMint = onFork ? REAL_USDC_MINT : await createMint(conn, admin, admin.publicKey, null, 6);
    const jitosolMint = onFork
      ? REAL_JITOSOL_MINT
      : await createMint(conn, admin, admin.publicKey, null, 9);
    const ksusdMintKp = Keypair.generate();

    const pyth = pythFixtures();
    const vaultPda = deriveVaultPda(programId);
    const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);

    await (program.methods as any)
      .initialize({
        liquidityBufferBps: 1000,
        instantBufferBps: 200,
        fundingThresholdNormalBps: 0,
        perfFeeBps: 2000,
        minDwellSeconds: 43200,
        maxSwapSlippageBps: 50,
        emergencyCloseDdBps: 500,
        depositCapUsdc: new BN(1_000_000_000_000),
        minRequestShares: new BN(1_000_000),
        maxPendingQueueUsdc: new BN("18446744073709551615"),
        maxNavChangeBpsPerHour: 5000,
        fundingMaxStalenessSeconds: 21600,
        consecutiveDdSettlesRequired: 2,
        authorizedKeeper: keeper.publicKey,
        lstDepegBps: 500,
        minMarginBps: 900,
        hurdleAprBps: 0,
      })
      .accounts({
        vault: vaultPda,
        ksusdMint: ksusdMintKp.publicKey,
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
      .signers([ksusdMintKp])
      .rpc();

    await (program.methods as any)
      .setOracles()
      .accounts({
        vault: vaultPda,
        solOracle: pyth?.solFresh ?? programId,
        jitosolOracle: pyth?.jitosolFresh ?? programId,
        jitoStakePool: pyth?.jitoStakePool ?? programId,
        admin: admin.publicKey,
      })
      .rpc();

    // The whole point: NO enable_phoenix.
    let v = await fetchVaultView(program, programId);
    assert.equal(v.phoenixInitialized, false, "precondition: Phoenix is NOT enabled");
    assert.equal(v.minMarginBps, 900, "leverage floor is set even while parked");

    // 1. settle must work. Before the fix this reverted with InvalidParams.
    const settleIx = await (program.methods as any)
      .settle(0)
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdcAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        cranker: admin.publicKey,
      })
      .instruction();
    const sim = await simulate(conn, admin, [settleIx]);
    assert.ok(sim.computeUnits > 0, "settle must succeed without phoenix_initialized");

    await (program.methods as any)
      .settle(0)
      .accounts({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdcAta,
        solOracle: v.solOracle,
        jitosolOracle: v.jitosolOracle,
        jitoStakePool: v.jitoStakePool,
        cranker: admin.publicKey,
      })
      .rpc();

    // 2. NAV is fresh, so the user path is open rather than NavStale.
    v = await fetchVaultView(program, programId);
    assert.equal(v.navStale, false, "settle refreshed last_nav_attest_ts");

    // 3. Full parked user journey on a Phoenix-less vault.
    const user = Keypair.generate();
    await conn.confirmTransaction(await conn.requestAirdrop(user.publicKey, 10e9), "confirmed");
    const userUsdc = await createAssociatedTokenAccountIdempotent(conn, user, usdcMint, user.publicKey);
    const userKsusd = await createAssociatedTokenAccountIdempotent(
      conn,
      user,
      ksusdMintKp.publicKey,
      user.publicKey,
    );
    if (onFork) {
      await transfer(conn, admin, getAssociatedTokenAddressSync(usdcMint, admin.publicKey),
        userUsdc, admin.publicKey, usd(1_000));
    } else {
      await mintTo(conn, admin, usdcMint, userUsdc, admin.publicKey, usd(1_000));
    }

    const userProvider = new anchor.AnchorProvider(conn, new anchor.Wallet(user), {
      commitment: "confirmed",
    });
    const userProgram = new Program(idl as anchor.Idl, userProvider);

    await (userProgram.methods as any)
      .deposit(new BN(usd(500).toString()))
      .accountsStrict({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdcAta,
        ksusdMint: ksusdMintKp.publicKey,
        userUsdcAccount: userUsdc,
        userKsusdAccount: userKsusd,
        phoenixTrader: v.raw.phoenixTrader,
        solOracle: v.solOracle,
        user: user.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

    v = await fetchVaultView(program, programId);
    assert.equal(v.cachedNavUsdc, usd(500), "deposit landed and NAV reflects it");

    // Two-tier buffer. The 10% total is what deployment may not spend below;
    // the 2% raw tranche is the floor lending may not draw below, so the other
    // 8% can sit in Kamino instead of idling. Both derive off effective NAV.
    assert.equal(v.liquidityBufferTarget, usd(50), "10% of 500 effective NAV");
    assert.equal(v.instantBufferTarget, usd(10), "2% of 500 — the raw tranche");
    assert.ok(
      v.instantBufferTarget < v.liquidityBufferTarget,
      "the raw tranche is a slice OF the buffer, never the whole of it",
    );

    await (userProgram.methods as any)
      .withdrawInstant(new BN(usd(100).toString()))
      .accountsStrict({
        vault: vaultPda,
        vaultUsdcAccount: vaultUsdcAta,
        ksusdMint: ksusdMintKp.publicKey,
        userUsdcAccount: userUsdc,
        userKsusdAccount: userKsusd,
        phoenixTrader: v.raw.phoenixTrader,
        solOracle: v.solOracle,
        user: user.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

    v = await fetchVaultView(program, programId);
    assert.equal(v.cachedNavUsdc, usd(400), "instant withdraw worked on a parked-only vault");
    // withdraw_instant deliberately has no Kamino CPI: it pays from raw idle,
    // which is exactly why a raw tranche has to be reserved for it.
    assert.equal(v.instantBufferTarget, usd(8), "raw floor tracks NAV down (2% of 400)");
    assert.equal(v.phoenixInitialized, false, "still no Phoenix — the whole journey needed none");
  });
});
