/**
 * Integration-test harness: a real keystone-finance program on a local
 * validator, driven through the real keeper duties.
 *
 * WHY A PLAIN VALIDATOR, NOT THE MAINNET FORK
 * `scripts/fork/start-fork.sh` clones real Kamino state, but its own NOTE
 * records the blocker: the cloned reserve carries a mainnet `last_update` slot
 * (~435M) while the validator boots near genesis, so Kamino's slot-elapsed
 * interest math overflows on `RefreshReserve`, and `--warp-slot` that far
 * prevents the validator from binding RPC. So the Kamino leg is NOT testable on
 * a plain fork — it needs a snapshot-based fork (agave-ledger-tool) or a
 * slot-aligned validator.
 *
 * Everything that does NOT touch Kamino is testable here, against the real
 * program: issuance, the FIFO withdrawal queue, keeper authorization, the
 * transaction layer, and NAV refresh via `settle`. That is the majority of the
 * keeper's write surface, and it covers both `drain-queue.ts` account bugs.
 *
 * Requires the program deployed to a local validator — see
 * `tests/fork/README.md`. There is one build: the `devnet` feature that stubbed
 * the Pyth reads at a flat $100/$108 has been deleted.
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_CLOCK_PUBKEY,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotent,
  createMint,
  getAssociatedTokenAddressSync,
  mintTo,
  transfer,
} from "@solana/spl-token";
import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { loadEnv, type KeeperEnv } from "../../scripts/lib/env.js";
import { KeeperState } from "../../scripts/lib/state.js";
import { configureAlerts } from "../../scripts/lib/alert.js";
import { configureLogging } from "../../scripts/lib/obs.js";
import { fetchVaultView, deriveVaultPda, type VaultView } from "../../scripts/lib/vault.js";
import { loadPhoenixConfig } from "../../scripts/lib/phoenix.js";
import { kaminoConfigFrom, loadRawNetworkConfig } from "../../scripts/lib/kamino.js";
import type { TickCtx } from "../../scripts/lib/duty.js";

import { deriveProgramData } from "../../scripts/lib/vault.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RPC_URL = process.env.TEST_RPC_URL ?? "http://127.0.0.1:8899";

/**
 * The validator's clock, not the host's.
 *
 * A fork starts from a mainnet snapshot and its clock starts at that snapshot's
 * timestamp, so it runs however far behind wall clock the snapshot is old — 35
 * hours, on the fork this was written against. The program stamps
 * `last_nav_attest_ts` from the on-chain clock, and `toView` ages it against
 * `Date.now()` by default, so every freshness field came back stale no matter
 * what the program had just done. `settle` would land, refresh NAV, and the
 * assertion that it refreshed NAV would fail.
 *
 * Reads the Clock sysvar directly rather than getBlockTime(getSlot()), which is
 * two round trips for the same number. `unix_timestamp` is the fifth field:
 * slot, epoch_start_timestamp, epoch and leader_schedule_epoch are 8 bytes each.
 */
const CLOCK_UNIX_TIMESTAMP_OFFSET = 32;

export async function chainNowSec(conn: Connection): Promise<number> {
  const info = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
  if (!info) throw new Error("clock sysvar unreadable — is the validator up?");
  return Number(info.data.readBigInt64LE(CLOCK_UNIX_TIMESTAMP_OFFSET));
}

/**
 * The Pyth fixture map written by `scripts/fork/prepare-pyth-fork.ts`, or
 * `null` when the fork was booted without it.
 *
 * Its presence is what tells a test whether the REAL price reader can run.
 * The reader always dereferences the accounts, so on a fork booted with these
 * fixtures `setup()` has to pass genuine PriceUpdateV2 accounts, and
 * `04-oracle` exercises every branch of the reader against them.
 */
export interface PythFixtures {
  bootTs: number;
  solFresh: PublicKey;
  jitosolFresh: PublicKey;
  jitoStakePool: PublicKey;
  /** Deliberately-broken variants, keyed by the name in the prep script. */
  variant: Record<string, PublicKey>;
}

/**
 * True when the Pyth fixtures were built without Hermes, so their marks are the
 * cloned on-chain ones. The jitoSOL mark then disagrees with the stake pool's
 * redemption rate, which trips the depeg guard for a reason that has nothing to
 * do with the program. Peg-sensitive assertions skip rather than report that as
 * a fault. See scripts/fork/prepare-pyth-fork.ts.
 */
export function pythDegraded(): boolean {
  return existsSync(path.join(__dirname, "../../scripts/fork/.pyth-degraded"));
}

export function pythFixtures(): PythFixtures | null {
  const envPath = path.join(__dirname, "../../scripts/fork/pyth-fork.env");
  if (!existsSync(envPath)) return null;
  const kv: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) kv[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  const need = (k: string) => {
    if (!kv[k]) throw new Error(`pyth-fork.env is missing ${k} — regenerate it`);
    return new PublicKey(kv[k]);
  };
  const variant: Record<string, PublicKey> = {};
  for (const [k, v] of Object.entries(kv)) {
    const m = k.match(/^PYTH_(JITOSOL_(?:STALE_DEPEG|ANCIENT|SKEWED|WRONG_FEED|WIDE_CONF|BAD_OWNER|BAD_DISC))$/);
    if (m) variant[m[1].toLowerCase()] = new PublicKey(v);
  }
  return {
    bootTs: Number(kv.PYTH_BOOT_TS),
    solFresh: need("PYTH_SOL_FRESH"),
    jitosolFresh: need("PYTH_JITOSOL_FRESH"),
    jitoStakePool: need("PYTH_JITO_STAKE_POOL"),
    variant,
  };
}

/** Phoenix addresses `enable_phoenix` pins. Cloned into the local validator. */
export const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
export const PHOENIX_GLOBAL_CONFIG = new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
export const SOL_PERP_MARKET = new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
/** Phoenix's perp asset map for that market — pinned on the vault (audit P2). */
export const PERP_ASSET_MAP = new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");
export const CANONICAL_MINT = new PublicKey("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");

export interface Harness {
  conn: Connection;
  program: Program;
  programId: PublicKey;
  admin: Keypair;
  keeper: Keypair;
  usdcMint: PublicKey;
  ksusdMint: PublicKey;
  vaultPda: PublicKey;
  vaultUsdcAta: PublicKey;
  env: KeeperEnv;
  state: KeeperState;
  /** Build a TickCtx for driving duties directly. */
  ctx(overrides?: Partial<TickCtx>): Promise<TickCtx>;
  vault(): Promise<VaultView>;
  /** Create a funded user with USDC + ksUSD ATAs. */
  makeUser(usdcAmount: bigint): Promise<TestUser>;
}

export interface TestUser {
  keypair: Keypair;
  usdcAta: PublicKey;
  ksusdAta: PublicKey;
}

function loadIdl(): any {
  return JSON.parse(readFileSync(path.join(__dirname, "../../idl/keystone_finance.json"), "utf8"));
}

export async function isValidatorUp(): Promise<boolean> {
  try {
    const conn = new Connection(RPC_URL, "confirmed");
    await conn.getVersion();
    return true;
  } catch {
    return false;
  }
}

/** The real mainnet mints, cloned into the fork. */
export const REAL_USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const REAL_JITOSOL_MINT = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");

/**
 * Whether we are on the mainnet fork rather than a plain validator.
 *
 * It changes how the harness has to work, because `initialize` PINS the real
 * USDC and jitoSOL mints unconditionally (audit next-pass #1) —
 * locally-created test mints are rejected with `InvalidMint`.
 * So on the fork the harness must use the cloned mints, and fund test users by
 * TRANSFERRING from the pre-funded real-USDC account that `start-fork.sh`
 * injects (`scripts/fork/user-usdc.json`), since real USDC has no local mint
 * authority. On a plain validator none of that applies and local mints are fine.
 */
export async function isMainnetFork(conn: Connection): Promise<boolean> {
  if (!existsSync(path.join(__dirname, "../../scripts/fork/user-usdc.json"))) return false;
  const [usdc, jitosol] = await conn.getMultipleAccountsInfo([REAL_USDC_MINT, REAL_JITOSOL_MINT]);
  return Boolean(usdc && jitosol);
}

/** The keypair that owns the pre-funded real-USDC account on the fork. */
export function forkAdmin(): Keypair {
  const p = path.join(__dirname, "../../scripts/fork/admin.json");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

/**
 * The vault PDA is a SINGLETON — `seeds = [b"vault"]`, one vault per program —
 * so it can only be initialized once per validator. Tests therefore share one
 * harness and must be written to tolerate accumulated state (create fresh
 * users, assert on deltas rather than absolutes).
 */
let shared: Promise<Harness> | undefined;

export function getHarness(): Promise<Harness> {
  shared ??= setup();
  return shared;
}

/**
 * Deterministic admin/keeper.
 *
 * The test runner executes each test FILE in its own process, and the vault is
 * a singleton — so the second process must adopt the vault the first one
 * initialized, which only works if it can reconstruct the same signing keys.
 */
export function fixedKeypair(tag: string): Keypair {
  const seed = new Uint8Array(32);
  Buffer.from(`ksusd-test-${tag}`).copy(seed);
  return Keypair.fromSeed(seed);
}

/**
 * Initialize the vault, or adopt it if a previous process already did.
 * Idempotent by necessity — see `fixedKeypair`.
 */
export async function setup(opts: { keeperIsAdmin?: boolean } = {}): Promise<Harness> {
  const conn = new Connection(RPC_URL, "confirmed");
  const idl = loadIdl();
  const programId = new PublicKey(idl.address);

  const onFork = await isMainnetFork(conn);
  // On the fork the admin must be the holder of the injected real-USDC account.
  const admin = onFork ? forkAdmin() : fixedKeypair("admin");
  const keeper = opts.keeperIsAdmin ? admin : fixedKeypair("keeper");

  for (const kp of new Set([admin, keeper])) {
    if ((await conn.getBalance(kp.publicKey, "confirmed")) < 10e9) {
      const sig = await conn.requestAirdrop(kp.publicKey, 100e9);
      await conn.confirmTransaction(sig, "confirmed");
    }
  }

  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), {
    commitment: "confirmed",
  });
  const program = new Program(idl as anchor.Idl, provider);

  const vaultPda = deriveVaultPda(programId);

  // Adopt an already-initialized vault (another test process got there first).
  const existing = await (program.account as any).vault.fetchNullable(vaultPda);
  if (existing) {
    return buildHarness({
      onFork,
      conn,
      idl,
      program,
      programId,
      admin,
      keeper,
      usdcMint: existing.usdcMint,
      ksusdMint: existing.ksusdMint,
      vaultPda,
      vaultUsdcAta: getAssociatedTokenAddressSync(existing.usdcMint, vaultPda, true),
    });
  }

  // `initialize` pins the real mints on any non-`devnet` build, so on the fork
  // the cloned ones are the only ones that will be accepted.
  const usdcMint = onFork ? REAL_USDC_MINT : await createMint(conn, admin, admin.publicKey, null, 6);
  const jitosolMint = onFork
    ? REAL_JITOSOL_MINT
    : await createMint(conn, admin, admin.publicKey, null, 9);
  const ksusdMintKp = Keypair.generate();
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
      // 9% margin floor => <= ~10.1x on the perp short. Unused while parked.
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

  // The real reader runs against these, so on a fork booted with the Pyth
  // fixtures they must be genuine PriceUpdateV2 accounts.
  const pyth = pythFixtures();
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

  // enable_phoenix — the fork mirrors the mainnet path, which always runs it.
  //
  // The suites here exercise the perp leg, so the vault needs Phoenix pinned.
  // `01-parked-only.test.ts` deliberately does the opposite and claims the
  // vault first, proving `settle` still works without it.
  //
  // Requires GLOBAL_CONFIG + CANONICAL_MINT cloned from mainnet — the validator
  // command in tests/fork/README.md does that. No CPI is performed.
  const [phoenixTrader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vaultPda.toBuffer(), Buffer.from([0, 0])],
    PHOENIX_PROGRAM,
  );
  await (program.methods as any)
    .enablePhoenix(new BN(0))
    .accounts({
      vault: vaultPda,
      phoenixTrader,
      phoenixMarket: SOL_PERP_MARKET,
      perpAssetMap: PERP_ASSET_MAP,
      phoenixGlobalConfig: PHOENIX_GLOBAL_CONFIG,
      canonicalMint: CANONICAL_MINT,
      phoenixCanonicalAta: getAssociatedTokenAddressSync(CANONICAL_MINT, vaultPda, true),
      admin: admin.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .rpc();

  return buildHarness({
    onFork,
    conn,
    idl,
    program,
    programId,
    admin,
    keeper,
    usdcMint,
    ksusdMint: ksusdMintKp.publicKey,
    vaultPda,
    vaultUsdcAta,
  });
}

interface HarnessParts {
  onFork: boolean;
  conn: Connection;
  idl: any;
  program: Program;
  programId: PublicKey;
  admin: Keypair;
  keeper: Keypair;
  usdcMint: PublicKey;
  ksusdMint: PublicKey;
  vaultPda: PublicKey;
  vaultUsdcAta: PublicKey;
}

function buildHarness(p: HarnessParts): Harness {
  const { onFork, conn, idl, program, programId, admin, keeper, usdcMint, ksusdMint } = p;
  const { vaultPda, vaultUsdcAta } = p;

  const env = loadEnv(true);
  configureLogging({ logJson: false });
  const state = KeeperState.load(
    path.join(process.env.TMPDIR ?? "/tmp", `keeper-test-${process.pid}-${Date.now()}.json`),
  );
  configureAlerts(env, state);

  const h: Harness = {
    conn,
    program,
    programId,
    admin,
    keeper,
    usdcMint,
    ksusdMint,
    vaultPda,
    vaultUsdcAta,
    env,
    state,

    async vault() {
      return fetchVaultView(program, programId, await chainNowSec(conn));
    },

    async ctx(overrides = {}) {
      // The keeper signs, so duties are built against a keeper-authorized provider.
      const keeperProvider = new anchor.AnchorProvider(conn, new anchor.Wallet(keeper), {
        commitment: "confirmed",
      });
      const keeperProgram = new Program(idl as anchor.Idl, keeperProvider);
      const vault = await fetchVaultView(keeperProgram, programId, await chainNowSec(conn));

      const base: TickCtx = {
        env,
        conn,
        program: keeperProgram,
        programId,
        keeper,
        state,
        network: "devnet",
        kamino: kaminoConfigFrom(loadRawNetworkConfig("mainnet")),
        vault,
        vaultUsdcAta,
        vaultJitosolAta: getAssociatedTokenAddressSync(vault.jitosolMint, vaultPda, true),
        // Best-effort, exactly as the keeper resolves it: the perp duties need
        // it, but a Phoenix outage must not stop a parked vault from settling.
        phoenix: await loadPhoenixConfig().catch(() => undefined),
        refreshVault: async () => {
          base.vault = await fetchVaultView(keeperProgram, programId, await chainNowSec(conn));
          return base.vault;
        },
        fundingAprBps: 0,
        readOnly: false,
        nowSec: await chainNowSec(conn),
      };
      return Object.assign(base, overrides);
    },

    async makeUser(usdcAmount: bigint) {
      const kp = Keypair.generate();
      await conn.confirmTransaction(await conn.requestAirdrop(kp.publicKey, 10e9), "confirmed");
      const usdcAta = await createAssociatedTokenAccountIdempotent(conn, kp, usdcMint, kp.publicKey);
      const ksusdAta = await createAssociatedTokenAccountIdempotent(conn, kp, ksusdMint, kp.publicKey);
      if (usdcAmount > 0n) {
        // Real USDC has no local mint authority — move it from the injected
        // pre-funded account instead. `scripts/fork/user-usdc.json` holds 5,000.
        if (onFork) {
          await transfer(conn, admin, getAssociatedTokenAddressSync(usdcMint, admin.publicKey),
            usdcAta, admin.publicKey, usdcAmount);
        } else {
          await mintTo(conn, admin, usdcMint, usdcAta, admin.publicKey, usdcAmount);
        }
      }
      return { keypair: kp, usdcAta, ksusdAta };
    },
  };

  return h;
}

/** Deposit USDC as `user`, minting ksUSD. */
export async function deposit(h: Harness, user: TestUser, amount: bigint): Promise<string> {
  const userProvider = new anchor.AnchorProvider(h.conn, new anchor.Wallet(user.keypair), {
    commitment: "confirmed",
  });
  const p = new Program(loadIdl() as anchor.Idl, userProvider);
  // `deposit` pins the Phoenix trader and SOL oracle so it can mark the perp leg
  // on-chain. They are read-only and untouched while Idle, but must be passed.
  const v = await fetchVaultView(p, h.programId);
  return (p.methods as any)
    .deposit(new BN(amount.toString()))
    .accountsStrict({
      vault: h.vaultPda,
      vaultUsdcAccount: h.vaultUsdcAta,
      ksusdMint: h.ksusdMint,
      userUsdcAccount: user.usdcAta,
      userKsusdAccount: user.ksusdAta,
      phoenixTrader: v.raw.phoenixTrader,
      solOracle: v.solOracle,
      user: user.keypair.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();
}

/** Queue a withdrawal, returning the new request id. */
export async function requestWithdrawal(
  h: Harness,
  user: TestUser,
  shares: bigint,
): Promise<bigint> {
  const v = await h.vault();
  const requestId = v.queueNextId;

  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(requestId);
  const [requestPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdrawal_request"), h.vaultPda.toBuffer(), buf],
    h.programId,
  );

  const userProvider = new anchor.AnchorProvider(h.conn, new anchor.Wallet(user.keypair), {
    commitment: "confirmed",
  });
  const p = new Program(loadIdl() as anchor.Idl, userProvider);

  await (p.methods as any)
    .requestWithdrawal(new BN(shares.toString()))
    .accountsStrict({
      vault: h.vaultPda,
      withdrawalRequest: requestPda,
      ksusdMint: h.ksusdMint,
      userKsusdAccount: user.ksusdAta,
      userUsdcAccount: user.usdcAta,
      user: user.keypair.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

  return requestId;
}
