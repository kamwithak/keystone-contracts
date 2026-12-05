#!/usr/bin/env npx tsx
/**
 * Set the admin-only vault params that `initialize` deliberately leaves at zero.
 *
 * WHY THIS EXISTS. `initialize` writes a vault where rebalancing is ON
 * (`delta_band_bps = 25`) but the two things that BOUND a rebalance are OFF:
 *
 *   max_rebalance_clip_lots = 0   → one order may take the whole correction
 *   max_position_base_lots  = 0   → no absolute ceiling on the short
 *
 * That is intentional — both are functions of the venue's book, which the
 * program cannot read (`initialize.rs:360-362` says so, and points at
 * `npm run phoenix:capacity`). But until this script existed, nothing could
 * close the loop on mainnet: `update_params` is admin-gated, so the keeper
 * warns and cannot fix it, and the only script that set a clip was
 * `scripts/fork/set-keeper.ts`, which hardcodes the fork RPC.
 *
 * The clip matters more than it looks. `rebalance_hedge` sends an IOC market
 * order with `min_base_lots_to_fill = 0` and no `price_in_ticks` — unlike
 * `open_position`, it builds NO oracle price floor. The clip is currently the
 * only thing bounding how far that order walks the book.
 *
 * Every flag is optional; anything you don't pass is sent as `null` and left
 * untouched. Idempotent — a value already equal to the on-chain one is dropped
 * before sending, so a re-run with no real change sends nothing.
 *
 * Env:
 *   SOLANA_RPC_URL   RPC endpoint
 *   SOLANA_NETWORK   "mainnet" | "devnet" (else inferred from the RPC url)
 *   WALLET_PATH      ADMIN keypair — must equal `vault.admin`
 *   DRY_RUN=1        encode and print, send nothing
 *   CONFIRM=1        required on mainnet (this is a live parameter change)
 *
 * Flags:
 *   --clip=N | --clip=auto     max_rebalance_clip_lots  (auto = measure the book)
 *   --max-position-lots=N      max_position_base_lots   (0 disables)
 *   --delta-band=N             delta_band_bps           (0 disables rebalancing)
 *   --hard-margin-floor=N      hard_margin_floor_bps    (0 = keeper-only delever)
 *   --mint-window=N            mint_window_seconds      (0 disables the ramp)
 *   --mint-limit=N             mint_limit_per_window_usdc, whole USDC
 *   --deposit-cap=N            deposit_cap_usdc, whole USDC
 *   --keeper=<pubkey>          authorized_keeper
 *
 *   npx tsx scripts/mainnet/set-params.ts --clip=auto --max-position-lots=8000
 *   DRY_RUN=1 npm run params:set -- --clip=1200
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";
import {
  getNetworkConfig, loadWallet, deriveVaultPDA,
  logInfo, logWarn, logError, parseUSDC,
} from "../config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const idl = JSON.parse(
  readFileSync(path.join(__dirname, "../../target/idl/keystone_finance.json"), "utf8"),
);

const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";

const arg = (k: string): string | undefined =>
  process.argv.slice(2).find((a) => a.startsWith(`--${k}=`))?.split("=")[1];

/**
 * Parse a flag as a non-negative integer, rejecting the shapes that silently
 * become something else: `NaN`, a float, a negative. An operator typing
 * `--clip=1.5e3` should get an error, not `1`.
 */
function intFlag(name: string, max?: number): number | undefined {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--${name}=${raw} must be a non-negative integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`--${name}=${raw} is out of range`);
  if (max !== undefined && n > max) {
    throw new Error(`--${name}=${n} exceeds the program's bound of ${max}`);
  }
  return n;
}

/**
 * Client-side mirrors of the `require!` bounds in `admin.rs`. Duplicated on
 * purpose: the program rejects an out-of-range value as a bare `InvalidParams`,
 * which tells an operator nothing about WHICH of the 25 fields was wrong.
 */
const DELTA_BAND_BPS_MAX = 500;
const HARD_MARGIN_FLOOR_BPS_MAX = 9_999;
const MINT_WINDOW_SECONDS_MIN = 60;
const MINT_WINDOW_SECONDS_MAX = 30 * 24 * 60 * 60;

/** Any settable flag other than `--clip` present on the command line? */
function hasAnyOtherFlag(): boolean {
  // Keep in step with the flags parsed in `main`. A name left here after its
  // flag is gone is worse than useless: it satisfies the "nothing to set"
  // guard, so the flag is accepted and then silently does nothing.
  // (`max-oi-fraction` was dropped when `max_oi_fraction_bps` left the program.)
  const names = [
    "max-position-lots", "delta-band", "hard-margin-floor",
    "mint-window", "mint-limit", "deposit-cap", "keeper",
  ];
  return names.some((n) => arg(n) !== undefined);
}

function ln() { console.log(""); }

async function main() {
  const cfg = getNetworkConfig();
  // ── Parse and validate every flag BEFORE touching the network, so a typo
  //    fails in milliseconds instead of after an RPC round trip. ──
  const deltaBandBps = intFlag("delta-band", DELTA_BAND_BPS_MAX);
  const hardMarginFloorBps = intFlag("hard-margin-floor", HARD_MARGIN_FLOOR_BPS_MAX);
  const maxPositionBaseLots = intFlag("max-position-lots");
  const mintWindowSeconds = intFlag("mint-window", MINT_WINDOW_SECONDS_MAX);
  const mintLimitUsdc = intFlag("mint-limit");
  const depositCapUsdc = intFlag("deposit-cap");
  const keeperRaw = arg("keeper");
  const authorizedKeeper = keeperRaw ? new PublicKey(keeperRaw) : undefined;

  if (
    mintWindowSeconds !== undefined &&
    mintWindowSeconds !== 0 &&
    mintWindowSeconds < MINT_WINDOW_SECONDS_MIN
  ) {
    throw new Error(
      `--mint-window=${mintWindowSeconds} must be 0 (disabled) or at least ${MINT_WINDOW_SECONDS_MIN}s`,
    );
  }

  const clipRaw = arg("clip");
  if (clipRaw !== undefined && clipRaw !== "auto" && !/^\d+$/.test(clipRaw)) {
    throw new Error(`--clip=${clipRaw} must be a non-negative integer or "auto"`);
  }
  if (clipRaw === undefined && !hasAnyOtherFlag()) {
    throw new Error(
      "nothing to set — pass at least one flag.\n" +
        "  Measure the clip first:  npm run phoenix:capacity\n" +
        "  Then:                    npm run params:set -- --clip=<lots>",
    );
  }

  // ── Now the network. ──
  const conn = cfg.connection;
  const admin = loadWallet(cfg.network);
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = new Program(idl as anchor.Idl, provider);
  const PROGRAM_ID = new PublicKey(idl.address);
  const [vaultPda] = deriveVaultPDA(PROGRAM_ID);

  const vault: any = await (program.account as any).vault.fetch(vaultPda).catch(() => null);
  if (!vault) {
    throw new Error(
      `no vault at ${vaultPda.toBase58()} on ${cfg.network} — run scripts/mainnet/init-v1.ts first`,
    );
  }
  // `update_params` is `has_one = admin`, so a keeper key here fails on-chain
  // with a bare Unauthorized. Say it up front instead.
  if (!vault.admin.equals(admin.publicKey)) {
    throw new Error(
      `wallet ${admin.publicKey.toBase58()} is not the vault admin (${vault.admin.toBase58()}).\n` +
        `  Point WALLET_PATH at the admin keypair.`,
    );
  }

  // ── The clip. `auto` measures the book rather than trusting a flag. ──
  let maxRebalanceClipLots: number | undefined;
  if (clipRaw === "auto") {
    const { measureVenueCapacity } = await import("../lib/phoenix.js");
    const { recommendedClipLots } = await import("../lib/policy.js");
    const m = await measureVenueCapacity({ symbol: "SOL", basis: "median", windowDays: 30 });
    // Size against the vault's OWN lot size, not the SOL-PERP constant — admin
    // can repoint `perp_base_lot_lamports`, and sizing a clip against a lot the
    // program no longer uses would be wrong by exactly that ratio.
    const lots = recommendedClipLots({
      dailyVolumeUsd: m.dailyVolumeUsd,
      markPrice: m.markPrice,
      baseLotLamports: BigInt(vault.perpBaseLotLamports.toString()),
    });
    maxRebalanceClipLots = Number(lots);
    logInfo(
      `clip measured: ${lots} lots  (1% of a ${usdShort(m.dailyVolumeUsd)}/day median book at $${m.markPrice.toFixed(2)})`,
    );
  } else if (clipRaw !== undefined) {
    maxRebalanceClipLots = intFlag("clip");
  }

  const requested: Array<[string, unknown]> = [
    ["max_rebalance_clip_lots", maxRebalanceClipLots],
    ["max_position_base_lots", maxPositionBaseLots],
    ["delta_band_bps", deltaBandBps],
    ["hard_margin_floor_bps", hardMarginFloorBps],
    ["mint_window_seconds", mintWindowSeconds],
    ["mint_limit_per_window_usdc", mintLimitUsdc],
    ["deposit_cap_usdc", depositCapUsdc],
    ["authorized_keeper", authorizedKeeper?.toBase58()],
  ].filter(([, v]) => v !== undefined) as Array<[string, unknown]>;

  if (requested.length === 0) {
    throw new Error(
      "nothing to set — pass at least one flag.\n" +
        "  Measure the clip first:  npm run phoenix:capacity\n" +
        "  Then:                    npm run params:set -- --clip=<lots>",
    );
  }

  logInfo(`update_params on ${cfg.network}${DRY_RUN ? "  (DRY RUN)" : ""}`);
  ln();
  console.log("  program   ", PROGRAM_ID.toBase58());
  console.log("  vault     ", vaultPda.toBase58());
  console.log("  admin     ", admin.publicKey.toBase58());
  ln();

  // ── Before/after diff. A parameter change with no visible diff is how the
  //    wrong field gets written and nobody notices. ──
  const current: Record<string, string> = {
    max_rebalance_clip_lots: vault.maxRebalanceClipLots.toString(),
    max_position_base_lots: vault.maxPositionBaseLots.toString(),
    delta_band_bps: String(vault.deltaBandBps),
    hard_margin_floor_bps: String(vault.hardMarginFloorBps),
    mint_window_seconds: String(vault.mintWindowSeconds),
    mint_limit_per_window_usdc: vault.mintLimitPerWindowUsdc.toString(),
    deposit_cap_usdc: vault.depositCapUsdc.toString(),
    authorized_keeper: vault.authorizedKeeper.toBase58(),
  };
  // USDC-denominated fields are stored in base units; the flags are whole USDC.
  const asSent = (field: string, v: unknown): string =>
    field === "mint_limit_per_window_usdc" || field === "deposit_cap_usdc"
      ? parseUSDC(Number(v)).toString()
      : String(v);

  const changes = requested.filter(([f, v]) => asSent(f, v) !== current[f]);
  const noops = requested.filter(([f, v]) => asSent(f, v) === current[f]);

  console.log("  field                        current                → new");
  for (const [f, v] of requested) {
    const to = asSent(f, v);
    const same = to === current[f];
    console.log(
      `  ${f.padEnd(28)} ${current[f].padEnd(22)} ${same ? "=  (unchanged)" : "→  " + to}`,
    );
  }
  ln();

  if (changes.length === 0) {
    logInfo("every requested value already matches on-chain state — nothing to send.");
    return;
  }
  for (const [f] of noops) logInfo(`skip  ${f} (already set)`);

  // ── Loud warnings for the settings that disable a guard. ──
  if (asSent("max_rebalance_clip_lots", maxRebalanceClipLots) === "0" && maxRebalanceClipLots !== undefined) {
    logWarn("clip 0 DISABLES the clip — a rebalance may take the whole correction in one order");
  }
  if (deltaBandBps === 0) {
    logWarn("delta_band_bps 0 DISABLES rebalancing entirely — the hedge will drift unattended");
  }
  if (maxPositionBaseLots === 0) {
    logWarn("max_position_base_lots 0 DISABLES the absolute perp-size cap");
  }

  if (cfg.network === "mainnet" && !DRY_RUN && process.env.CONFIRM !== "1") {
    throw new Error(
      "refusing to change live mainnet parameters without CONFIRM=1.\n" +
        "  Re-read the diff above, then re-run with CONFIRM=1.",
    );
  }

  // ── Send. Every one of the 25 members is named — a missing member does not
  //    throw, it shifts the borsh encoding and writes a DIFFERENT field, and
  //    the transaction still succeeds. `npm run freeze:check` enforces this,
  //    and only matches an inline object literal, so keep it inline. ──
  const builder = program.methods
    .updateParams({
      liquidityBufferBps: null,
      instantBufferBps: null,
      fundingThresholdNormalBps: null,
      perfFeeBps: null,
      minDwellSeconds: null,
      maxSwapSlippageBps: null,
      emergencyCloseDdBps: null,
      depositCapUsdc: depositCapUsdc === undefined
        ? null
        : new BN(parseUSDC(depositCapUsdc).toString()),
      authorizedKeeper: authorizedKeeper ?? null,
      minRequestShares: null,
      maxPendingQueueUsdc: null,
      maxNavChangeBpsPerHour: null,
      fundingMaxStalenessSeconds: null,
      consecutiveDdSettlesRequired: null,
      lstDepegBps: null,
      maxPositionBaseLots: maxPositionBaseLots === undefined
        ? null
        : new BN(maxPositionBaseLots),
      minMarginBps: null,
      hurdleAprBps: null,
      perpBaseLotLamports: null,
      deltaBandBps: deltaBandBps ?? null,
      maxRebalanceClipLots: maxRebalanceClipLots === undefined
        ? null
        : new BN(maxRebalanceClipLots),
      hardMarginFloorBps: hardMarginFloorBps ?? null,
      mintWindowSeconds: mintWindowSeconds ?? null,
      mintLimitPerWindowUsdc: mintLimitUsdc === undefined
        ? null
        : new BN(parseUSDC(mintLimitUsdc).toString()),
    } as any)
    .accounts({ vault: vaultPda, admin: admin.publicKey });

  if (DRY_RUN) {
    const ix = await builder.instruction();
    logInfo(`plan  update_params  (${ix.keys.length} accounts, ${ix.data.length}B — encoded OK, not sent)`);
    logWarn("DRY RUN — nothing was sent. Re-run without DRY_RUN=1 to execute.");
    return;
  }

  const sig: string = await builder.rpc();
  logInfo(`done  update_params  (${sig})`);
  ln();

  // ── Re-read and prove the write landed on the fields we asked for. This is
  //    the check that catches a borsh shift: the tx succeeding proves nothing. ──
  const after: any = await (program.account as any).vault.fetch(vaultPda);
  const observed: Record<string, string> = {
    max_rebalance_clip_lots: after.maxRebalanceClipLots.toString(),
    max_position_base_lots: after.maxPositionBaseLots.toString(),
    delta_band_bps: String(after.deltaBandBps),
    hard_margin_floor_bps: String(after.hardMarginFloorBps),
    mint_window_seconds: String(after.mintWindowSeconds),
    mint_limit_per_window_usdc: after.mintLimitPerWindowUsdc.toString(),
    deposit_cap_usdc: after.depositCapUsdc.toString(),
    authorized_keeper: after.authorizedKeeper.toBase58(),
  };
  const wrong = requested.filter(([f, v]) => observed[f] !== asSent(f, v));
  for (const [f, v] of requested) {
    console.log(`  ${observed[f] === asSent(f, v) ? "✓" : "✗"} ${f.padEnd(28)} ${observed[f]}`);
  }
  ln();
  if (wrong.length) {
    throw new Error(
      `${wrong.length} field(s) did not take the requested value: ${wrong.map(([f]) => f).join(", ")}.\n` +
        `  This is what a shifted args struct looks like — the tx succeeded and wrote the wrong field.\n` +
        `  Run \`npm run freeze:check\` and compare idl/keystone_finance.json against the deployed program.`,
    );
  }
  logInfo("every requested field reads back at its requested value.");
}

function usdShort(x: number): string {
  return x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : `$${(x / 1e3).toFixed(0)}k`;
}

main().catch((e) => {
  logError(e?.message ?? String(e));
  if (e?.logs) console.error(e.logs.join("\n"));
  process.exit(1);
});
