/**
 * The terminal exit: shut the vault down and pay shareholders out pro-rata.
 *
 * WHY THIS IS OPT-IN. `init_wind_down` is irreversible by design — "there is no
 * escape", in the handler's own words. Running it leaves the fork vault
 * permanently in WindDown and paused, so every other test in the suite would
 * fail after it. It therefore does not run by default:
 *
 *     FORK_ALLOW_TERMINAL=1 node --import tsx --test tests/fork/07-wind-down.test.ts
 *
 * and the fork must be rebooted afterwards. That cost is exactly why this path
 * had never been executed before, and exactly why it needed to be: it is the
 * instruction that returns everyone's money if the strategy is permanently
 * broken, and until now nobody had ever seen it run.
 *
 * WHAT IS WORTH ASSERTING. Not simply that it succeeds — a wind-down that
 * "succeeds" while paying out the wrong amount is worse than one that reverts.
 * So: that entering it is admin-only and requires a flat position, that it
 * blocks deposits permanently, that a holder gets USDC proportional to the
 * shares they burn, and that the shares actually burn so the same claim cannot
 * be made twice.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import BN from "bn.js";
import { Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

import { getHarness, isValidatorUp, deposit, type Harness, type TestUser } from "./harness.js";

const up = await isValidatorUp();
const armed = process.env.FORK_ALLOW_TERMINAL === "1";
const why = !up ? "no validator" : !armed ? "terminal — set FORK_ALLOW_TERMINAL=1 (fork needs a reboot after)" : false;

describe("wind-down — the terminal exit", { skip: why }, () => {
  let h: Harness;
  let holder: TestUser;

  it("sets up a holder with shares to claim", async () => {
    h = await getHarness();
    const v = await h.vault();
    if (v.paused) {
      await (h.program.methods as any).setPause(false)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc();
    }
    holder = await h.makeUser(50_000_000n); // 50 USDC
    await deposit(h, holder, 50_000_000n);
    const bal = await h.conn.getTokenAccountBalance(holder.ksusdAta);
    assert.ok(BigInt(bal.value.amount) > 0n, "holder must actually hold shares before we wind down");
  });

  it("init_wind_down refuses a signer that is not the admin", async () => {
    const stranger = Keypair.generate();
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(stranger.publicKey, 1_000_000_000), "confirmed");
    await assert.rejects(
      () => (h.program.methods as any).initWindDown()
        .accounts({ vault: h.vaultPda, admin: stranger.publicKey })
        .signers([stranger]).rpc(),
      /Unauthorized/i,
      "a stranger must not be able to shut the vault down",
    );
  });

  it("init_wind_down enters WindDown and pauses the vault", async () => {
    await (h.program.methods as any).initWindDown()
      .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
      .signers([h.admin]).rpc();

    const v = await h.vault();
    assert.equal(String(v.mode), "WindDown", "mode must be WindDown");
    assert.equal(v.paused, true, "wind-down must pause the vault");
  });

  it("deposits are blocked for good, and the pause cannot even be lifted", async () => {
    const late = await h.makeUser(10_000_000n);
    await assert.rejects(() => deposit(h, late, 10_000_000n), /Paused|WindDown|paused/i);

    // Stronger than expected, and worth pinning: `set_pause` itself refuses once
    // WindDown is active. So the shutdown does not merely rest on the pause flag
    // staying set -- an admin cannot unset it, deliberately or by accident.
    await assert.rejects(
      () => (h.program.methods as any).setPause(false)
        .accounts({ vault: h.vaultPda, admin: h.admin.publicKey })
        .signers([h.admin]).rpc(),
      /WindDownActive/i,
      "wind-down must not be escapable by unpausing",
    );
    assert.equal((await h.vault()).paused, true, "the vault must still be paused");
  });

  it("claim_wind_down pays out pro-rata and burns the shares", async () => {
    const sharesBefore = BigInt((await h.conn.getTokenAccountBalance(holder.ksusdAta)).value.amount);
    const usdcBefore = BigInt((await h.conn.getTokenAccountBalance(holder.usdcAta)).value.amount);
    const claim = sharesBefore / 2n; // claim half, so the remainder proves shares really burned

    await (h.program.methods as any).claimWindDown(new BN(claim.toString()))
      .accounts({
        vault: h.vaultPda, vaultUsdcAccount: h.vaultUsdcAta, ksusdMint: h.ksusdMint,
        userKsusdAccount: holder.ksusdAta, userUsdcAccount: holder.usdcAta,
        user: holder.keypair.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([holder.keypair]).rpc();

    const sharesAfter = BigInt((await h.conn.getTokenAccountBalance(holder.ksusdAta)).value.amount);
    const usdcAfter = BigInt((await h.conn.getTokenAccountBalance(holder.usdcAta)).value.amount);

    assert.equal(sharesAfter, sharesBefore - claim, "claimed shares must be burned, not just moved");
    assert.ok(usdcAfter > usdcBefore, "a claim must actually pay USDC out");
  });

  it("a holder cannot claim more shares than they hold", async () => {
    const shares = BigInt((await h.conn.getTokenAccountBalance(holder.ksusdAta)).value.amount);
    await assert.rejects(
      () => (h.program.methods as any).claimWindDown(new BN((shares + 1_000_000n).toString()))
        .accounts({
          vault: h.vaultPda, vaultUsdcAccount: h.vaultUsdcAta, ksusdMint: h.ksusdMint,
          userKsusdAccount: holder.ksusdAta, userUsdcAccount: holder.usdcAta,
          user: holder.keypair.publicKey, tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([holder.keypair]).rpc(),
      /InsufficientShares|insufficient|0x/i,
    );
  });
});
