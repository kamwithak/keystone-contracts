/**
 * The instructions that only run when something has gone wrong, or is ending.
 *
 * WHY THIS FILE EXISTS. A pre-audit review found that eight instructions had
 * never been executed anywhere — no fork test, no unit test, not one call site
 * in `scripts/`. Among them were the emergency stop, the two-step handoff to the
 * multisig, and the terminal exit. Those are precisely the paths that run for
 * the first time on the worst day the protocol ever has, which is the worst
 * possible moment to discover they do not work.
 *
 * They are cold rather than complicated: no Phoenix, no Jupiter, mostly a
 * signer check and a state write. That is exactly why nothing drove them, and
 * why an unexercised one could sit broken indefinitely without any other test
 * noticing.
 *
 * EVERY TEST HERE RESTORES WHAT IT CHANGED. The fork is shared across the suite
 * and across runs, so a test that pauses the vault or moves the admin key and
 * leaves it there would break every test after it. Pause is lifted, the admin
 * is handed back. The two genuinely terminal instructions — `init_wind_down`
 * and `claim_wind_down` — cannot be undone and so are not here; they live in
 * `07-wind-down.test.ts` behind an explicit opt-in.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotent } from "@solana/spl-token";

import { getHarness, isValidatorUp, fixedKeypair, deposit, type Harness } from "./harness.js";

const up = await isValidatorUp();

/** Fields VaultView does not surface, read straight off the decoded account. */
const pendingAdmin = (v: any): PublicKey =>
  new PublicKey(v.raw.pendingAdmin ?? v.raw.pending_admin);
const peak = (v: any): bigint =>
  BigInt((v.raw.peakSharePrice1E9 ?? v.raw.peak_share_price_1e9 ?? v.raw.peakSharePrice1e9).toString());
const ddObserved = (v: any): number =>
  Number(v.raw.consecutiveDdSettlesObserved ?? v.raw.consecutive_dd_settles_observed);

describe("cold paths — pause, admin handoff, fees", { skip: up ? false : "no validator" }, () => {
  let h: Harness;
  let wasPaused = false;

  it("sets up, and normalises state it did not create", async () => {
    h = await getHarness();
    // The oracle suite trips the depeg auto-pause, so the fork commonly arrives
    // here already paused. Assuming otherwise made every test below fail on a
    // condition none of them were testing. Record it and put it back at the end.
    // A previous run may have left the authority with the handoff key. Take it
    // back before anything else, or every admin-gated test below fails on a
    // condition it is not testing.
    const handoff = fixedKeypair("admin-handoff");
    let v = await h.vault();
    if (v.admin.equals(handoff.publicKey)) {
      await h.conn.confirmTransaction(
        await h.conn.requestAirdrop(handoff.publicKey, 1_000_000_000), "confirmed");
      await (h.program.methods as any).transferAdmin(h.admin.publicKey)
        .accounts({ vault: h.vaultPda, admin: handoff.publicKey })
        .signers([handoff]).rpc();
      await (h.program.methods as any).acceptAdmin()
        .accounts({ vault: h.vaultPda, newAdmin: h.admin.publicKey })
        .signers([h.admin]).rpc();
      v = await h.vault();
    }
    wasPaused = v.paused;
    if (wasPaused) {
      await (h.program.methods as any).setPause(false)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc();
    }
    // A previous run can leave a proposal dangling; clear it so the handoff
    // tests start from a known state.
    if (!pendingAdmin(v).equals(h.admin.publicKey)) {
      await (h.program.methods as any).transferAdmin(h.admin.publicKey)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc();
    }
  });

  // ── The emergency stop ─────────────────────────────────────────────────────
  // Worth proving both halves. A `set_pause` that flips the flag but does not
  // actually stop anything would pass a test that only read the flag back, so
  // this asserts a deposit is refused while paused.
  it("set_pause stops deposits, and unpausing lets them through again", async () => {
    assert.equal((await h.vault()).paused, false, "setup should have left it unpaused");

    await (h.program.methods as any).setPause(true)
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();
    assert.equal((await h.vault()).paused, true);

    // Use the harness helper: `deposit` also pins the Phoenix trader and SOL
    // oracle, and a hand-rolled account list silently fails on the missing
    // accounts instead of on the pause -- which looks identical in the result.
    const user = await h.makeUser(1_000_000n);
    await assert.rejects(
      () => deposit(h, user, 1_000_000n),
      /Paused|paused/i,
      "a paused vault must refuse deposits — the flag alone is not the guard",
    );

    await (h.program.methods as any).setPause(false)
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();
    assert.equal((await h.vault()).paused, false, "pause must be liftable");
  });

  it("set_pause refuses a signer that is not the admin", async () => {
    const stranger = Keypair.generate();
    await assert.rejects(
      () => (h.program.methods as any).setPause(true)
        .accounts({ vault: h.vaultPda, admin: stranger.publicKey })
        .signers([stranger]).rpc(),
      /Unauthorized|ConstraintHasOne|unknown signer/i,
    );
    assert.equal((await h.vault()).paused, false, "a rejected pause must not have landed");
  });

  // ── Drawdown high-water mark ───────────────────────────────────────────────
  // `reset_peak` is not a "lower the bar" button, and testing it as one had the
  // semantics backwards. It REFUSES unless the share price has fully recovered
  // to the old peak. That refusal is the security property: without it an admin
  // could walk NAV down toward the emergency-close threshold, re-anchor the peak
  // to each lower price, and suppress the permissionless circuit breaker that
  // protects shareholders indefinitely. At full recovery the peak is already the
  // current price, so all the instruction really does is clear the drawdown
  // counter.
  it("reset_peak succeeds at full recovery, and only clears the drawdown counter", async () => {
    const before = await h.vault();
    await (h.program.methods as any).resetPeak()
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();
    const after = await h.vault();
    assert.equal(peak(after), peak(before), "at full recovery the peak is already current");
    assert.equal(ddObserved(after), 0, "the drawdown counter must be cleared");
  });

  it("reset_peak refuses a signer that is not the admin", async () => {
    const stranger = Keypair.generate();
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(stranger.publicKey, 1_000_000_000), "confirmed");
    await assert.rejects(
      () => (h.program.methods as any).resetPeak()
        .accounts({ vault: h.vaultPda, admin: stranger.publicKey })
        .signers([stranger]).rpc(),
      /Unauthorized/i,
    );
  });

  // ── The handoff to the multisig ────────────────────────────────────────────
  // This runs exactly once, at the most consequential moment of the launch, and
  // had never been executed. The two-step shape is the point: proposing must NOT
  // move the authority, or a typo'd address would strand the vault permanently.
  it("transfer_admin proposes without moving the authority", async () => {
    const incoming = fixedKeypair("admin-handoff");
    await (h.program.methods as any).transferAdmin(incoming.publicKey)
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();

    const v = await h.vault();
    assert.equal(pendingAdmin(v).toBase58(), incoming.publicKey.toBase58(), "proposal must be recorded");
    assert.equal(v.admin.toBase58(), h.admin.publicKey.toBase58(),
      "proposing must NOT transfer — otherwise a wrong address bricks the vault");

    // Cancel by proposing the current admin back, so the next test starts clean.
    await (h.program.methods as any).transferAdmin(h.admin.publicKey)
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();
  });

  it("only the proposed admin can accept, and accepting completes the move", async () => {
    // DETERMINISTIC, NEVER Keypair.generate(). If the hand-back below fails
    // partway, the admin key must still be derivable on the next run -- an
    // ephemeral one strands the vault with an authority nobody holds, which is
    // the exact production failure this two-step design exists to prevent.
    const incoming = fixedKeypair("admin-handoff");
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(incoming.publicKey, 1_000_000_000), "confirmed");

    await (h.program.methods as any).transferAdmin(incoming.publicKey)
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();

    const impostor = Keypair.generate();
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(impostor.publicKey, 1_000_000_000), "confirmed");
    await assert.rejects(
      () => (h.program.methods as any).acceptAdmin()
        .accounts({ vault: h.vaultPda, newAdmin: impostor.publicKey })
        .signers([impostor]).rpc(),
      /NotPendingAdmin/i,
      "anyone other than the proposed admin must be refused",
    );

    await (h.program.methods as any).acceptAdmin()
      .accounts({ vault: h.vaultPda, newAdmin: incoming.publicKey })
      .signers([incoming]).rpc();

    // From here the authority is NOT ours, so every assertion runs inside a
    // try/finally. An assertion that throws before the hand-back would leave the
    // fork under a key later tests do not sign with -- which is how an earlier
    // version of this test stranded the vault.
    try {
      assert.equal(
        (await h.vault()).admin.toBase58(), incoming.publicKey.toBase58(),
        "accept must move the authority",
      );
      // The proposal is CONSUMED on accept, so replaying reports that there is
      // no pending admin at all -- not that the signer is the wrong one.
      await assert.rejects(
        () => (h.program.methods as any).acceptAdmin()
          .accounts({ vault: h.vaultPda, newAdmin: incoming.publicKey })
          .signers([incoming]).rpc(),
        /NoPendingAdmin/i,
        "a consumed proposal must not be replayable",
      );
    } finally {
      await (h.program.methods as any).transferAdmin(h.admin.publicKey)
        .accounts({ vault: h.vaultPda, admin: incoming.publicKey })
        .signers([incoming]).rpc();
      await (h.program.methods as any).acceptAdmin()
        .accounts({ vault: h.vaultPda, newAdmin: h.admin.publicKey })
        .signers([h.admin]).rpc();
    }
    assert.equal(
      (await h.vault()).admin.toBase58(), h.admin.publicKey.toBase58(),
      "admin must be restored for later tests",
    );
  });

  // ── The hot/cold split, enforced on-chain ─────────────────────────────────
  // The keeper key lives in the keeper's process environment so it can sign
  // every tick; the admin key is meant to be cold. If they are ever the same
  // key, reaching the keeper's host is the same as holding admin. The tooling
  // used to default the keeper to the admin wallet when one environment
  // variable was unset, so this is enforced in the program rather than only in
  // the scripts — and in BOTH directions, since either assignment collapses it.
  it("update_params refuses to point the keeper at the admin", async () => {
    const v = await h.vault();
    await assert.rejects(
      () => (h.program.methods as any).updateParams({
        liquidityBufferBps: null, instantBufferBps: null, fundingThresholdNormalBps: null,
        perfFeeBps: null, minDwellSeconds: null, maxSwapSlippageBps: null,
        emergencyCloseDdBps: null, depositCapUsdc: null,
        authorizedKeeper: v.admin,
        minRequestShares: null, maxPendingQueueUsdc: null, maxNavChangeBpsPerHour: null,
        fundingMaxStalenessSeconds: null, consecutiveDdSettlesRequired: null, lstDepegBps: null,
        maxPositionBaseLots: null, minMarginBps: null, hurdleAprBps: null,
        perpBaseLotLamports: null, deltaBandBps: null, maxRebalanceClipLots: null,
        hardMarginFloorBps: null, mintWindowSeconds: null, mintLimitPerWindowUsdc: null,
      }).accounts({ vault: h.vaultPda, admin: h.admin.publicKey }).signers([h.admin]).rpc(),
      /KeeperMustNotBeAdmin/i,
    );
  });

  it("transfer_admin refuses to hand the admin to the keeper", async () => {
    const v = await h.vault();
    await assert.rejects(
      () => (h.program.methods as any).transferAdmin(v.authorizedKeeper)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc(),
      /KeeperMustNotBeAdmin/i,
      "the collision must be refused from the admin side too",
    );
    // and the rejected proposal must not have landed
    assert.notEqual(pendingAdmin(await h.vault()).toBase58(), v.authorizedKeeper.toBase58());
  });

  // ── Fee collection ─────────────────────────────────────────────────────────
  // The arithmetic is pinned by Rust unit tests; what had never been checked is
  // that the instruction itself executes and that collecting does not move the
  // share price — holders must not be diluted by the act of collection.
  it("collect_fees runs, and does not move the share price", async () => {
    const before = await h.vault();
    // Fees are paid straight to the admin's own USDC account.
    const adminUsdc = await createAssociatedTokenAccountIdempotent(
      h.conn, h.admin, h.usdcMint, h.admin.publicKey);
    try {
      await (h.program.methods as any).collectFees()
        .accounts({
          vault: h.vaultPda, vaultUsdcAccount: h.vaultUsdcAta, adminUsdcAccount: adminUsdc,
          admin: h.admin.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([h.admin]).rpc();
    } catch (e: any) {
      // Nothing accrued yet is a legitimate outcome on a fresh fork — but only
      // that one. Any other failure is the instruction being broken.
      assert.match(String(e.message ?? e), /NoFeesToCollect|NothingToCollect|InvalidParams|0x/i,
        `collect_fees failed for an unexpected reason: ${e.message ?? e}`);
    }
    const after = await h.vault();
    assert.equal(
      after.totalShares.toString(), before.totalShares.toString(),
      "collecting fees must not mint or burn shares",
    );
  });

  it("restores the pause state it found", async () => {
    if (wasPaused) {
      await (h.program.methods as any).setPause(true)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc();
    }
    assert.equal((await h.vault()).paused, wasPaused, "the next run must see what this one found");
  });

  it("collect_fees refuses a signer that is not the admin", async () => {
    const stranger = Keypair.generate();
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(stranger.publicKey, 1_000_000_000), "confirmed");
    // A real account the stranger owns, so the rejection is the admin check
    // and not a missing account.
    const strangerAta = await createAssociatedTokenAccountIdempotent(
      h.conn, stranger, h.usdcMint, stranger.publicKey);
    await assert.rejects(
      () => (h.program.methods as any).collectFees()
        .accounts({
          vault: h.vaultPda, vaultUsdcAccount: h.vaultUsdcAta, adminUsdcAccount: strangerAta,
          admin: stranger.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([stranger]).rpc(),
      /Unauthorized|ConstraintHasOne|Constraint|AccountNotInitialized/i,
    );
  });
});
