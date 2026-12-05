#!/usr/bin/env npx tsx
/**
 * ksUSD v1 — one-shot vault bootstrap.
 *
 *   initialize → enable_phoenix → enable_lending → set_oracles
 *
 * Idempotent: reads vault state and skips any step already done, so it is safe
 * to re-run. Prints every derived address. Set DRY_RUN=1 to print the plan
 * without sending anything.
 *
 * Env:
 *   SOLANA_RPC_URL   RPC endpoint (mainnet needs a dedicated provider)
 *   SOLANA_NETWORK   "mainnet" | "devnet" (else inferred from the RPC url)
 *   WALLET_PATH      admin/deployer keypair (defaults to solana cli wallet)
 *   DRY_RUN=1        plan only, no transactions
 *   KEEPER_PUBKEY    authorized_keeper (defaults to the admin wallet)
 *   SOL_ORACLE / JITOSOL_ORACLE   override the Pyth pull-oracle accounts
 *   DEPOSIT_CAP_USDC  launch cap in whole USDC (default 500000 = $500k).
 *                    Venue-derived: min(15% of Phoenix OI, 25% of the 30-day
 *                    MEDIAN daily volume). Recompute before launch with
 *                    `npm run phoenix:capacity`; both inputs move a lot.
 *   PHOENIX_PERP_ASSET_ID  SOL-PERP asset id from the live PerpAssetMap.
 *                    REQUIRED on mainnet — read it with
 *                    `npm run phoenix:asset-id` (prints `assetId`).
 *                    It is frozen into vault state and drives every position
 *                    read, so the script refuses to guess it on mainnet.
 *
 *   npm run init
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Keypair, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { existsSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";
import { getNetworkConfig, loadWallet, deriveVaultPDA, logInfo, logWarn, logError, parseUSDC } from "../config";

import { deriveProgramData } from "../lib/vault.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Prefer the committed IDL, as every other entry point does — `target/` is
// gitignored, so reading it alone ENOENTs on a fresh clone.
const idlPath = ["../../idl/keystone_finance.json", "../../target/idl/keystone_finance.json"]
  .map((p) => path.join(__dirname, p))
  .find((p) => existsSync(p));
if (!idlPath) throw new Error("no IDL found — run `anchor build` or check idl/keystone_finance.json");
const idl = JSON.parse(readFileSync(idlPath, "utf8"));

// ── Protocol addresses (mainnet). Phoenix set is also pinned in the Rust CPI
//    module + the fork scripts; Kamino cToken mirrors .mainnet-config.json. ──
const PHOENIX = {
  program: new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"),
  globalConfig: new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"),
  solPerpMarket: new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2"),
  // Phoenix's perp asset map for that market. Recorded on the vault at
  // enable_phoenix so the order path can pin it (audit P2).
  perpAssetMap: new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"),
  canonicalMint: new PublicKey("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A"),
};
const KAMINO = {
  program: new PublicKey("KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"),
  usdcReserve: new PublicKey("D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59"),
  usdcCollateralMint: new PublicKey("B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D"),
};
// Pyth pull-oracle accounts (sponsored shard-0 PDAs). Re-settable via set_oracles;
// verify against a second source before first deposit.
const KAMINO_USDC_RESERVE = "D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59";
const DEFAULT_SOL_ORACLE = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const DEFAULT_JITOSOL_ORACLE = "AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g";
// Jito stake pool — the jitoSOL/SOL redemption rate the depeg guard measures
// against. Read directly because Pyth's JITOSOL/SOL.RR feed has no sponsored
// on-chain account, and `settle` is permissionless so it cannot require one.
const DEFAULT_JITO_STAKE_POOL = "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb";

const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";

function ln() { console.log(""); }

async function main() {
  const cfg = getNetworkConfig();
  // Everything decidable from the environment alone is decided before a single
  // RPC round-trip: this instruction runs once, ever, and a config that cannot
  // do the job should cost nothing to reject.
  //
  // perp_asset_id is frozen into vault state and drives every Phoenix position
  // read, so a wrong value silently prices the wrong market. Devnet/localnet
  // default to 0 to match the fork fixtures; mainnet has to be told.
  if (cfg.network === "mainnet" && !process.env.PHOENIX_PERP_ASSET_ID) {
    throw new Error(
      "PHOENIX_PERP_ASSET_ID required on mainnet.\n" +
        "  Read the live value:  npm run phoenix:asset-id   (prints the export line)",
    );
  }

  const conn = cfg.connection;
  const admin = loadWallet(cfg.network);
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const program = new Program(idl as anchor.Idl, provider);
  const PROGRAM_ID = new PublicKey(idl.address);

  // Is the program actually there? Without this the first send fails with
  // "Attempt to load a program that does not exist" and an EMPTY log array,
  // which says nothing about the cause. The realistic ways to hit it are running
  // this before the deploy has confirmed, or pointing at the wrong cluster --
  // both worth naming rather than leaving someone to guess at a one-shot step.
  {
    const acct = await conn.getAccountInfo(PROGRAM_ID);
    if (!acct) {
      throw new Error(
        `program ${PROGRAM_ID.toBase58()} does not exist on ${cfg.rpcUrl}.\n` +
        "  Deploy it first, wait for the deploy to confirm, and check SOLANA_RPC_URL points where you think.",
      );
    }
    if (!acct.executable) {
      throw new Error(`account ${PROGRAM_ID.toBase58()} exists on ${cfg.rpcUrl} but is not executable`);
    }
  }

  const usdcMint = cfg.tokenMints.usdc;
  const jitosolMint = cfg.tokenMints.jitosol;
  const solOracle = new PublicKey(process.env.SOL_ORACLE ?? DEFAULT_SOL_ORACLE);
  const jitosolOracle = new PublicKey(process.env.JITOSOL_ORACLE ?? DEFAULT_JITOSOL_ORACLE);
  const jitoStakePool = new PublicKey(process.env.JITO_STAKE_POOL ?? DEFAULT_JITO_STAKE_POOL);
  // KEEPER_PUBKEY defaults to the admin wallet, which is fine on a fork and
  // wrong on mainnet: the keeper key lives hot in the keeper's environment
  // while the admin key is meant to be cold, so making them the same hands
  // vault admin to anything that reaches that container, and forgetting one
  // environment variable would do it silently. It is a one-shot instruction,
  // so this refuses rather than warns.
  const authorizedKeeper = process.env.KEEPER_PUBKEY
    ? new PublicKey(process.env.KEEPER_PUBKEY)
    : admin.publicKey;
  if (authorizedKeeper.equals(admin.publicKey) && cfg.network === "mainnet" && !process.env.ALLOW_KEEPER_IS_ADMIN) {
    throw new Error(
      "authorized_keeper would be the admin wallet.\n" +
      "  The keeper runs hot; the admin key is meant to be cold. Set KEEPER_PUBKEY to the\n" +
      "  keeper's own pubkey before initializing -- this instruction runs once.\n" +
      "  ALLOW_KEEPER_IS_ADMIN=1 overrides, for local and fork runs only.",
    );
  }
  // $500k default. Measured 2026-09-05: OI $4.15M -> $622k, 30d median volume
  // $5.24M/day -> $1.31M, so the OI limb binds and $500k sits inside it; the
  // whole vault is hedgeable at that book. Which limb binds changes from month
  // to month, so measure it rather than assume it: npm run phoenix:capacity
  const depositCap = parseUSDC(Number(process.env.DEPOSIT_CAP_USDC ?? "500000"));
  // On-chain funding gate = a SAFETY FLOOR under the keeper's dynamic rule
  // (lending vs staking spread), not the operational threshold.
  //
  // +12 is the break-even. The vault earns jitoSOL staking on the basis leg
  // whether or not funding is positive, but at the 4.51% lending rate (Kamino
  // USDC supplyInterestAPY, 7-day median measured 2026-10-13) staking alone
  // does not beat parking once the margin haircut is paid: hedging only wins
  // above +0.12% funding. f > lend/(1-m) - stake, i.e.
  // (stake + f - perp_drag) * 0.8181 + lend * 0.08 = lend * 0.98, which at
  // jitoSOL's 4.94% published pool APY gives f = 0.050614 - stake = +0.12%.
  //
  // BOTH INPUTS MOVE THE FLOOR: a richer lending market raises it, and so does
  // a fall in staking. Keep this in lockstep with backtest-v2-daily.ts
  // STANDARD_THRESHOLD, and re-derive both whenever either rate is re-measured.
  //
  // It gates open_position only, so the program will not open a short below
  // +0.12% funding. An open short is held until the keeper's exit gate
  // (threshold − 3pp = −2.88%), which sits below it.
  const fundingThresholdBps = Number(process.env.FUNDING_THRESHOLD_BPS ?? "12");

  // The performance-fee hurdle. This one must NOT be a constant: it stands in
  // for the USDC lending rate, and the vault is parked (i.e. lending) most of
  // the time. If it drifts below the real rate the vault charges 20% on returns
  // a holder could have had by lending directly — which is the whole defect the
  // hurdle exists to prevent. Kamino's USDC supply rate can move by tens of
  // bps within a week.
  //
  // So measure it at deploy. On mainnet a failed read is fatal rather than a
  // silent fallback, because the fallback is exactly the stale constant.
  let hurdleAprBps = Number(process.env.HURDLE_APR_BPS ?? "0");
  if (!hurdleAprBps) {
    try {
      const { readLendApy } = await import("../lib/rates.js");
      const y = await readLendApy(
        { rpcUrl: cfg.rpcUrl } as any,
        undefined,
        KAMINO_USDC_RESERVE,
      );
      hurdleAprBps = Math.round(y.apy * 10_000);
      console.log(
        `  hurdle (measured)   ${(hurdleAprBps / 100).toFixed(2)}%  via ${y.source}`,
      );
    } catch (e: any) {
      if (cfg.network === "mainnet") {
        throw new Error(
          "could not measure the USDC lending rate for the fee hurdle.\n" +
            "Set HURDLE_APR_BPS explicitly after checking the live rate, or fix the read.\n" +
            `  cause: ${e?.message ?? e}`,
        );
      }
      hurdleAprBps = 400;
      console.log("  hurdle (fallback)   4.00%  — non-mainnet only");
    }
  }
  if (hurdleAprBps < 0 || hurdleAprBps > 2_000) {
    throw new Error(`HURDLE_APR_BPS out of range: ${hurdleAprBps} (0..2000)`);
  }

  const perpAssetId = new BN(process.env.PHOENIX_PERP_ASSET_ID ?? "0");

  // ── Derive every address up front and print it. ──
  const [vaultPda] = deriveVaultPDA(PROGRAM_ID);
  const ksusdMint = Keypair.generate(); // fresh; only used if initialize runs
  const vaultUsdcAta = getAssociatedTokenAddressSync(usdcMint, vaultPda, true);
  const [phoenixTrader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vaultPda.toBuffer(), Buffer.from([0, 0])], PHOENIX.program);
  const phoenixCanonicalAta = getAssociatedTokenAddressSync(PHOENIX.canonicalMint, vaultPda, true);
  const vaultCtokenAta = getAssociatedTokenAddressSync(KAMINO.usdcCollateralMint, vaultPda, true);
  const vaultJitosolAta = getAssociatedTokenAddressSync(jitosolMint, vaultPda, true);

  logInfo(`ksUSD v1 bootstrap on ${cfg.network}${DRY_RUN ? "  (DRY RUN)" : ""}`);
  ln();
  console.log("  program            ", PROGRAM_ID.toBase58());
  console.log("  admin              ", admin.publicKey.toBase58());
  console.log("  authorized_keeper  ", authorizedKeeper.toBase58());
  console.log("  vault PDA          ", vaultPda.toBase58());
  console.log("  vault USDC (ATA)   ", vaultUsdcAta.toBase58());
  console.log("  phoenix trader     ", phoenixTrader.toBase58());
  console.log("  phoenix canon ATA  ", phoenixCanonicalAta.toBase58());
  console.log("  kamino cToken ATA  ", vaultCtokenAta.toBase58());
  console.log("  vault jitoSOL ATA  ", vaultJitosolAta.toBase58());
  console.log("  usdc mint          ", usdcMint.toBase58());
  console.log("  jitosol mint       ", jitosolMint.toBase58());
  console.log("  sol oracle         ", solOracle.toBase58());
  console.log("  jitosol oracle     ", jitosolOracle.toBase58());
  console.log("  jito stake pool    ", jitoStakePool.toBase58());
  console.log("  fee hurdle         ", `${(hurdleAprBps / 100).toFixed(2)}%/yr`);
  console.log("  deposit cap        ", `$${(Number(depositCap) / 1e6).toLocaleString()}`);
  console.log("  funding floor      ", `${fundingThresholdBps} bps (safety floor; keeper applies dynamic rule)`);
  console.log("  perp_asset_id      ", perpAssetId.toString());
  ln();

  // ── Preflight. Every address below gets frozen into vault state and no ix
  //    un-pins it, so confirm each exists and is owned by the program it
  //    claims to be. Oracles are re-settable by admin → warn, don't fail. ──
  const expectOwner = async (label: string, key: PublicKey, owner: PublicKey) => {
    const acc = await conn.getAccountInfo(key);
    if (!acc) throw new Error(`${label} ${key.toBase58()} does not exist on ${cfg.network}`);
    if (!acc.owner.equals(owner)) {
      throw new Error(`${label} ${key.toBase58()} owned by ${acc.owner.toBase58()}, expected ${owner.toBase58()}`);
    }
    console.log(`  ✓ ${label.padEnd(20)} ${key.toBase58()}`);
  };
  logInfo("preflight — pinned accounts");
  await expectOwner("usdc mint", usdcMint, TOKEN_PROGRAM_ID);
  await expectOwner("jitosol mint", jitosolMint, TOKEN_PROGRAM_ID);
  await expectOwner("phoenix market", PHOENIX.solPerpMarket, PHOENIX.program);
  await expectOwner("phoenix config", PHOENIX.globalConfig, PHOENIX.program);
  await expectOwner("canonical mint", PHOENIX.canonicalMint, TOKEN_PROGRAM_ID);
  await expectOwner("kamino reserve", KAMINO.usdcReserve, KAMINO.program);
  await expectOwner("kamino cToken", KAMINO.usdcCollateralMint, TOKEN_PROGRAM_ID);
  for (const [label, key] of [["sol oracle", solOracle], ["jitosol oracle", jitosolOracle], ["jito stake pool", jitoStakePool]] as const) {
    const acc = await conn.getAccountInfo(key);
    if (!acc) logWarn(`${label} ${key.toBase58()} does not exist — set_oracles would pin a dead account`);
    else console.log(`  ✓ ${label.padEnd(20)} ${key.toBase58()}`);
  }
  ln();

  // ── Read current vault state for idempotency. ──
  let vault: any = null;
  try { vault = await (program.account as any).vault.fetch(vaultPda); } catch { /* not initialized */ }

  // `build` returns the Anchor method builder rather than a sent tx, so a dry
  // run can still encode the instruction — that's what proves the account names
  // and args match the deployed IDL instead of only printing an intention.
  const step = async (label: string, done: boolean, build: () => any) => {
    if (done) { logInfo(`skip  ${label} (already done)`); return; }
    const builder = build();
    if (DRY_RUN) {
      const ix = await builder.instruction();
      logInfo(`plan  ${label}  (${ix.keys.length} accounts, ${ix.data.length}B — encoded OK, not sent)`);
      return;
    }
    const sig: string = await builder.rpc();
    logInfo(`done  ${label}  (${sig.slice(0, 8)}…)`);
  };

  // 1. initialize
  await step("initialize", !!vault, () => {
    const params = {
      liquidityBufferBps: 1000,
      // 2% raw so the other 8% can earn the lending rate; must be <= the above.
      instantBufferBps: 200,
      fundingThresholdNormalBps: fundingThresholdBps, // safety floor, +12 = the break-even; keeper's dynamic rule sits above it
      perfFeeBps: 2000,
      // 12h AT INIT, raised to 21 days at Stage 8 — the two are a pair, do not
      // set the long value here.
      //
      // `initialize` stamps `last_mode_change_ts = now` and `open_position`
      // measures dwell against it, so this value gates the FIRST entry as much
      // as a re-entry: init at 21 days and the vault cannot open its first hedge
      // for 21 days. The guard is anti-whipsaw between modes, and there is no
      // whipsaw to prevent before a first position exists.
      //
      // The long value is insurance, not a measured gain. On the 316-day
      // window every round trip lasts 50+ days, so neither 12h nor 21 days
      // changes the backtest; what 21 days buys is a floor under whipsaw the
      // sample did not happen to contain. It also matches the T = 30 days the
      // hysteresis width is already derived from (`band = 0.893/T` → the 3.00
      // in the code).
      //
      // Raising it is one `update_params` at Stage 8, after the first position
      // opens. It costs a multisig transaction by then, which is the price of
      // not coupling an anti-whipsaw guard to the launch calendar. Entry-only,
      // so it can never trap the vault: close, reduce and emergency_close do not
      // consult it. Program caps it at 30 days.
      minDwellSeconds: 43200,
      maxSwapSlippageBps: 50,
      emergencyCloseDdBps: 500,
      depositCapUsdc: new BN(depositCap.toString()),
      minRequestShares: new BN(1_000_000),
      maxPendingQueueUsdc: new BN("18446744073709551615"),
      // ±10%/hr — matches InitializeParams::default(). Deposits/withdrawals
      // write cached_nav directly, so this only bounds keeper attestations.
      maxNavChangeBpsPerHour: 1000,
      fundingMaxStalenessSeconds: 21600,
      consecutiveDdSettlesRequired: 2,
      authorizedKeeper,
      lstDepegBps: 500,
      // 9% margin floor => <= ~10.1x on the perp short. Unused while parked.
      minMarginBps: 900,
      hurdleAprBps,
    };
    return program.methods.initialize(params as any).accounts({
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
    }).signers([ksusdMint]);
  });

  // 2. enable_phoenix — pins the Phoenix accounts and creates the Ember margin
  //    ATA. The trader itself is registered off-chain (Rise SDK) and needs the
  //    Ellipsis capability grant before it can trade, so pinning runs first and
  //    does not wait on it. It is admin-signed, and admin moves to the multisig
  //    right after init, so this is the cheap moment to do it.
  await step("enable_phoenix", !!vault?.phoenixInitialized, () =>
    program.methods.enablePhoenix(perpAssetId).accounts({
      vault: vaultPda,
      phoenixTrader,
      phoenixMarket: PHOENIX.solPerpMarket,
      perpAssetMap: PHOENIX.perpAssetMap,
      phoenixGlobalConfig: PHOENIX.globalConfig,
      canonicalMint: PHOENIX.canonicalMint,
      phoenixCanonicalAta,
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    }));

  // 3. enable_lending
  await step("enable_lending", !!vault?.kaminoLendingInitialized, () =>
    program.methods.enableLending().accounts({
      vault: vaultPda,
      kaminoUsdcReserve: KAMINO.usdcReserve,
      kaminoCollateralMint: KAMINO.usdcCollateralMint,
      vaultLendCollateralAta: vaultCtokenAta,
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    }));

  // 4. set_oracles
  await step("set_oracles", !!vault?.oraclesInitialized, () =>
    program.methods.setOracles().accounts({
      vault: vaultPda,
      solOracle,
      jitosolOracle,
      jitoStakePool,
      admin: admin.publicKey,
    }));

  // 5. The vault's jitoSOL ATA.
  //
  // Not created by any instruction above: `initialize` inits the USDC
  // account, `enable_phoenix` the canonical one and `enable_lending` the cToken — but `open_position` takes the jitoSOL account as a plain
  // `Account<TokenAccount>` (open_position.rs:43), NOT `init_if_needed`. So it
  // has to exist before the first hedge, and without this the first
  // `open_position` reverts `AccountNotInitialized` — after the deploy, after
  // the bootstrap, at the one moment everything is supposed to be ready.
  // Idempotent instruction, so a re-run is a no-op rather than a failure.
  {
    const exists = (await conn.getAccountInfo(vaultJitosolAta)) !== null;
    if (exists) {
      logInfo("skip  vault jitoSOL ATA (already exists)");
    } else if (DRY_RUN) {
      logInfo(`plan  vault jitoSOL ATA  ${vaultJitosolAta.toBase58()} (not sent)`);
    } else {
      const sig = await provider.sendAndConfirm(
        new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(
            admin.publicKey, vaultJitosolAta, vaultPda, jitosolMint,
          ),
        ),
      );
      logInfo(`done  vault jitoSOL ATA  (${sig.slice(0, 8)}…)`);
    }
  }

  ln();
  if (DRY_RUN) {
    logWarn("DRY RUN — nothing was sent. Re-run without DRY_RUN=1 to execute.");
  } else {
    // Re-read + report the final state.
    const v: any = await (program.account as any).vault.fetch(vaultPda);
    logInfo("vault ready:");
    console.log("  phoenix_initialized ", v.phoenixInitialized);
    console.log("  lending_initialized ", v.kaminoLendingInitialized);
    console.log("  oracles_initialized ", v.oraclesInitialized);
    console.log("  authorized_keeper   ", v.authorizedKeeper.toBase58());
    console.log("  admin               ", v.admin.toBase58());
    ln();
    logInfo("Next: register + onboard the Phoenix trader (scripts/onboard), then hand admin to the cold wallet (transfer_admin).");
  }
}

main().catch((e) => { logError(e?.message ?? String(e)); if (e?.logs) console.error(e.logs.join("\n")); process.exit(1); });
