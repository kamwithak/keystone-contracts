/**
 * The REAL Pyth reader, against real mainnet PriceUpdateV2 accounts.
 *
 * Every fork run before 2026-08 built with a `devnet` feature that stubbed the price
 * readers at $100 SOL / $108 jitoSOL and never dereferences the oracle accounts
 * at all. So `utils/oracle.rs`'s mainnet path had never once executed on-chain
 * — and it did not work: `try_from_slice` rejected every real Pyth account,
 * because Anchor sizes `verification_level` for its two-byte variant while Pyth
 * writes the one-byte one, leaving a trailing byte that borsh 0.10 refuses to
 * leave unread. The mainnet build could not read a single price.
 *
 * These tests require a fork booted by `scripts/fork/start-fork.sh` (which runs
 * `prepare-pyth-fork.ts`) and a program built WITHOUT the `devnet` feature.
 * They skip themselves otherwise, so `npm run test:fork` stays green on the
 * stubbed build.
 *
 *   anchor build                       # there is only one build now
 *   scripts/fork/start-fork.sh
 *   npm run test:fork
 *
 * `prepare-pyth-fork.ts` injects a matrix of deliberately-broken variants at
 * throwaway addresses. `set_oracles` is admin-callable, so each test repoints
 * the vault at one variant, asserts the reader's verdict, and restores.
 */

import { strict as assert } from "node:assert";
import { after, describe, it } from "node:test";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotent,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

import { getHarness, isValidatorUp, pythFixtures, pythDegraded, type Harness } from "./harness.js";

const up = await isValidatorUp();
const pyth = up ? pythFixtures() : null;

/**
 * The stubbed build answers every read from a constant, so pointing it at a
 * deliberately-corrupt account proves nothing and this whole suite would pass
 * vacuously. Detect the stub by handing `attest_nav` an account owned by the
 * system program: the real reader rejects it `StaleOracle`, the stub never
 * dereferences it at all and succeeds.
 *
 * `settle` is NOT usable as the probe — it tolerates an unreadable oracle by
 * design, dropping the depeg guard rather than reverting, so it succeeds under
 * both builds.
 */
// This used to be a SKIP condition: a `devnet` feature stubbed the readers at a
// flat $100/$108, and under it every assertion in this file passed vacuously.
// That feature is gone — there is one reader and it is the mainnet one — so the
// same probe is now an assertion. A build whose reader accepts a system-owned
// account is a build that cannot price the book.
let readerRejectsBadOwner = false;
if (up && pyth) {
  const h = await getHarness();
  await ensureVaultJitosolAta(h);
  readerRejectsBadOwner = (await attestNavWith(h, pyth.variant.jitosol_bad_owner)) === "StaleOracle";
}

const skip = !up
  ? "no validator on 127.0.0.1:8899"
  : !pyth
    ? "fork booted without scripts/fork/prepare-pyth-fork.ts — no Pyth fixtures"
    : false;

/** Repoint `vault.{sol_oracle,jitosol_oracle}`, keeping the pinned stake pool. */
async function setOracles(h: Harness, sol: PublicKey, jitosol: PublicKey) {
  await (h.program.methods as any)
    .setOracles()
    .accounts({
      vault: h.vaultPda,
      solOracle: sol,
      jitosolOracle: jitosol,
      jitoStakePool: pyth!.jitoStakePool,
      admin: h.admin.publicKey,
    })
    .rpc();
}

/** `attest_nav` pins the vault's jitoSOL ATA even when the balance is zero. */
async function ensureVaultJitosolAta(h: Harness) {
  const v = await h.vault();
  await createAssociatedTokenAccountIdempotent(
    h.conn, h.admin, v.jitosolMint, h.vaultPda, {}, undefined, undefined, true);
}

/** `settle` never propagates an oracle failure — it drops the guard instead. */
async function settleSucceedsWith(h: Harness, jitosol: PublicKey): Promise<boolean> {
  await setOracles(h, pyth!.solFresh, jitosol);
  try {
    await (h.program.methods as any)
      .settle(0)
      .accounts({
        vault: h.vaultPda,
        vaultUsdcAccount: h.vaultUsdcAta,
        solOracle: pyth!.solFresh,
        jitosolOracle: jitosol,
        jitoStakePool: pyth!.jitoStakePool,
        cranker: h.admin.publicKey,
      })
      .rpc();
    return true;
  } catch {
    return false;
  } finally {
    await setOracles(h, pyth!.solFresh, pyth!.jitosolFresh);
  }
}

/**
 * `attest_nav` is the pure VALUATION probe: it reads jitoSOL/USD and nothing
 * else oracle-shaped. Re-attesting the NAV already cached is always inside the
 * per-hour cap and both sanity bands, so any failure is the oracle read.
 */
async function attestNavWith(h: Harness, jitosol: PublicKey): Promise<string | null> {
  await setOracles(h, pyth!.solFresh, jitosol);
  const v = await h.vault();
  const vaultJitosolAta = getAssociatedTokenAddressSync(v.jitosolMint, h.vaultPda, true);
  try {
    await (h.program.methods as any)
      .attestNav(new BN(v.cachedNavUsdc.toString()))
      .accounts({
        vault: h.vaultPda,
        vaultUsdcAccount: h.vaultUsdcAta,
        vaultJitosolAccount: vaultJitosolAta,
        solOracle: pyth!.solFresh,
        jitosolOracle: jitosol,
        phoenixTrader: v.raw.phoenixTrader,
        jitoStakePool: v.jitoStakePool,
        keeper: h.keeper.publicKey,
      })
      .signers([h.keeper])
      .rpc();
    return null;
  } catch (e: any) {
    return e?.error?.errorCode?.code ?? e?.message ?? "unknown";
  } finally {
    await setOracles(h, pyth!.solFresh, pyth!.jitosolFresh);
  }
}

describe("real Pyth reader", { skip }, () => {
  it("is the real reader, not a stub", () => {
    // Guards the property the deleted `devnet` feature used to destroy: with a
    // stubbed reader this whole file is green and proves nothing.
    assert.ok(
      readerRejectsBadOwner,
      "attest_nav accepted a system-owned account as a price feed — the reader is not validating owners",
    );
  });

  after(async () => {
    if (!skip) await setOracles(await getHarness(), pyth!.solFresh, pyth!.jitosolFresh);
  });

  it("reads the real mainnet SOL/USD and jitoSOL/USD accounts", async () => {
    const h = await getHarness();
    assert.equal(
      await attestNavWith(h, pyth!.jitosolFresh),
      null,
      "the valuation read must accept a genuine, fresh PriceUpdateV2 account",
    );
  });

  // Skipped when the fixtures were built without Hermes: the cloned jitoSOL mark
  // does not agree with the stake pool's redemption rate, so the depeg guard
  // fires on the FIXTURE rather than on anything the program did.
  it("settles against the real accounts without pausing",
     { skip: pythDegraded() ? "pyth fixtures are degraded (no Hermes) — mark disagrees with the pool" : false },
     async () => {
    const h = await getHarness();
    assert.ok(await settleSucceedsWith(h, pyth!.jitosolFresh), "settle must land");
    const v = await h.vault();
    assert.equal(v.paused, false, "a healthy peg must not auto-pause the vault");
    assert.ok(v.lastNavAttestTs > 0, "settle must have stamped NAV");
  });

  // ── The split freshness policy, which is the whole point ──────────────────

  it("values off a 30-minute-old mark, which is the jitoSOL feed's normal state", async () => {
    // The sponsored jitoSOL account is written roughly HOURLY (measured
    // 2026-08-21). Under a single 300s bound every attest_nav on mainnet would
    // have reverted ~95% of the time. Valuation tolerates it; the ±50% sanity
    // band it feeds is nowhere near tight enough to care.
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_stale_depeg), null);
  });

  it("drops the depeg guard on that same mark rather than pausing", async () => {
    // Too old for the depeg comparison, so the guard declines to run. `settle`
    // is permissionless, so it must degrade to "no opinion" — never a latched
    // pause (audit finding F5).
    const h = await getHarness();
    assert.ok(await settleSucceedsWith(h, pyth!.variant.jitosol_stale_depeg));
    assert.equal((await h.vault()).paused, false);
  });

  it("rejects a mark too old even to value", async () => {
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_ancient), "StaleOracle");
  });

  it("drops the guard when the two marks are too far apart in time", async () => {
    // Fresh enough on its own, but >120s from the SOL mark. Dividing feeds of
    // different vintages manufactures a depeg out of a SOL move alone: a 6%
    // rally against an hour-old jitoSOL mark reads as a 5% depeg on a perfectly
    // healthy peg. The skew bound is what stops that pair being compared.
    const h = await getHarness();
    assert.ok(await settleSucceedsWith(h, pyth!.variant.jitosol_skewed));
    assert.equal((await h.vault()).paused, false);
  });

  it("still values off a skewed mark — skew only constrains the comparison", async () => {
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_skewed), null);
  });

  // ── Structural rejections ────────────────────────────────────────────────

  it("rejects an account carrying the wrong feed id", async () => {
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_wrong_feed), "StaleOracle");
  });

  it("rejects a confidence interval wider than 2% of price", async () => {
    const h = await getHarness();
    assert.equal(
      await attestNavWith(h, pyth!.variant.jitosol_wide_conf),
      "OracleConfidenceExceeded",
    );
  });

  it("rejects an account not owned by a Pyth program", async () => {
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_bad_owner), "StaleOracle");
  });

  it("rejects an account whose discriminator is not PriceUpdateV2's", async () => {
    // Owned by the receiver and shaped like a price, but not a PriceUpdateV2.
    // Without the discriminator check the reader would parse it as one.
    const h = await getHarness();
    assert.equal(await attestNavWith(h, pyth!.variant.jitosol_bad_disc), "StaleOracle");
  });
});
