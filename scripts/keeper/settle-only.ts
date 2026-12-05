#!/usr/bin/env npx tsx
/**
 * Permissionless backup cranker — runs `settle` and nothing else.
 *
 * WHY: `deposit`, `request_withdrawal` and `withdraw_instant` all revert with
 * `NavStale` once `last_nav_attest_ts` is >30 min old, and while the vault is
 * Parked only `settle` refreshes it. That makes a single keeper host a
 * single point of failure for USER-FACING availability, not just for yield.
 *
 * `settle` is permissionless (settle.rs takes `cranker: Signer`), so this can
 * run on a SEPARATE HOST with a DIFFERENT, non-keeper key and still keep NAV
 * fresh and the jitoSOL depeg guard live if the primary keeper dies.
 *
 * Blast radius is deliberately tiny: a non-keeper signer cannot move the
 * funding EMA (settle.rs applies the caller's value only for the authorized
 * keeper — audit finding F6) and cannot lend, unlend, or touch a position.
 *
 *   SOLANA_RPC_URL=... KEEPER_WALLET_PATH=/path/to/cranker.json \
 *     npm run keeper:settle
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { getNetworkConfig } from "../config.js";
import { loadEnv } from "../lib/env.js";
import { loadKeeperWallet } from "../lib/wallet.js";
import { configureAlerts, alert } from "../lib/alert.js";
import { beginTick, configureLogging, log } from "../lib/obs.js";
import { fetchVaultView, MAX_NAV_STALENESS_SECONDS } from "../lib/vault.js";
import { sendAndConfirm } from "../lib/tx.js";
import { buildSettleIx } from "./duties/settle.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const env = loadEnv();
  configureLogging(env);
  configureAlerts(env);

  const cfg = getNetworkConfig();
  const idlPath = existsSync(path.join(__dirname, "../../idl/keystone_finance.json"))
    ? path.join(__dirname, "../../idl/keystone_finance.json")
    : path.join(__dirname, "../../target/idl/keystone_finance.json");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const programId = new PublicKey(idl.address);

  const wallet = loadKeeperWallet(env, cfg.network);
  const provider = new anchor.AnchorProvider(cfg.connection, new anchor.Wallet(wallet.keypair), {
    commitment: "confirmed",
  });
  const program = new Program(idl as anchor.Idl, provider);

  const vault0 = await fetchVaultView(program, programId);
  const vaultUsdcAta = getAssociatedTokenAddressSync(vault0.usdcMint, vault0.address, true);

  if (vault0.authorizedKeeper.equals(wallet.keypair.publicKey)) {
    log.warn(
      "this key IS the authorized keeper — running settle-only on the same key as the primary " +
        "keeper gives no redundancy. Use a separate key on a separate host.",
    );
  }

  log.info("settle-only cranker starting", {
    network: cfg.network,
    vault: vault0.address.toBase58(),
    cranker: wallet.keypair.publicKey.toBase58(),
    interval_sec: env.runOnce ? "run-once" : env.intervalSec,
    mode: env.mode,
  });

  let stopping = false;
  for (const s of ["SIGINT", "SIGTERM"] as const) {
    process.on(s, () => {
      stopping = true;
      log.info(`${s} received — exiting after this tick`);
    });
  }

  let tick = 0;
  do {
    tick++;
    beginTick(tick);
    try {
      const v = await fetchVaultView(program, programId);

      // Only crank when NAV is actually aging. This is a backup: cranking every
      // tick alongside a healthy primary just burns fees for nothing.
      const threshold = Math.floor(MAX_NAV_STALENESS_SECONDS / 2);
      if (v.navAgeSeconds < threshold) {
        log.info("NAV is fresh — nothing to do", { nav_age_sec: v.navAgeSeconds, threshold_sec: threshold });
      } else {
        log.warn("NAV is aging — cranking settle", { nav_age_sec: v.navAgeSeconds });

        // Pass the last on-chain EMA: a non-keeper value is ignored for the EMA
        // anyway, and echoing it back is the neutral choice if this key ever
        // does become the authorized keeper.
        const ix = await buildSettleIx(
          program,
          v,
          vaultUsdcAta,
          wallet.keypair.publicKey,
          v.fundingAprSmoothedBps,
        );

        if (env.mode === "dry-run") {
          log.info("plan  settle (dry run)");
        } else {
          const res = await sendAndConfirm(cfg.connection, wallet.keypair, [ix], env, {
            label: "settle (backup cranker)",
          });
          log.info("settle landed", { signature: res.signature, slot: res.slot });
        }

        if (v.navAgeSeconds > MAX_NAV_STALENESS_SECONDS) {
          await alert({
            key: "primary-keeper-down",
            severity: "page",
            message:
              `backup cranker had to settle a ${v.navAgeSeconds}s-stale NAV — ` +
              "the primary keeper is very likely down",
            fields: { nav_age_sec: v.navAgeSeconds },
          });
        }
      }
    } catch (e: any) {
      log.error("settle-only tick failed", { error: e?.message ?? String(e) });
      await alert({
        key: "settle-only-failed",
        severity: "warn",
        message: `backup settle cranker failed: ${e?.message ?? e}`,
      });
    }

    if (stopping || env.runOnce) break;
    await sleep(env.intervalSec * 1000);
  } while (!stopping);
}

main().catch((e) => {
  log.error("settle-only failed to start", { error: e?.message ?? String(e) });
  process.exit(1);
});
