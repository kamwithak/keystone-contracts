/**
 * Integration tests: real program, real keeper duties, local validator.
 *
 * These skip automatically when no validator is reachable, so `npm test` stays
 * green on a laptop without one. See tests/fork/README.md to run them.
 *
 * The vault PDA is a singleton (`seeds = [b"vault"]`), so all tests share ONE
 * vault and assert on deltas rather than absolute balances. Each test makes its
 * own funded user.
 *
 * NOT covered here (needs a slot-aligned or snapshot-based fork — see the note
 * in harness.ts): anything touching Kamino, i.e. lend/unlend/harvest. Those are
 * covered by the policy unit tests plus `KEEPER_MODE=simulate` against a real
 * cluster.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";

import { deposit, getHarness, isValidatorUp, requestWithdrawal } from "./harness.js";
import { runDuty } from "../../scripts/lib/duty.js";
import { settleDuty } from "../../scripts/keeper/duties/settle.js";
import { queueDrainDuty } from "../../scripts/keeper/duties/queue-drain.js";
import { preflightDuty } from "../../scripts/keeper/duties/preflight.js";
import { deriveWithdrawalRequestPda, payableUsdc } from "../../scripts/lib/vault.js";
import { isRetryable, simulate, TerminalTxError } from "../../scripts/lib/tx.js";

const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

// node:test evaluates a suite's `skip` at REGISTRATION time, so this must be
// resolved at module load — a `before` hook would be too late.
const up = await isValidatorUp();
if (!up) {
  console.log("\n  ⚠️  no validator at 127.0.0.1:8899 — integration tests skipped");
  console.log("     see tests/fork/README.md\n");
}

describe("keeper integration", { skip: !up }, () => {
  describe("settle duty", () => {
    it("refreshes NAV and the attest timestamp", async () => {
      const h = await getHarness();
      const user = await h.makeUser(usd(1_000));

      const navBefore = (await h.vault()).cachedNavUsdc;
      await deposit(h, user, usd(500));

      const out = await runDuty(await h.ctx(), settleDuty);
      assert.equal(out.error, undefined, `settle failed: ${out.error}`);
      assert.equal(out.sent, 1);

      const after = await h.vault();
      assert.equal(after.cachedNavUsdc - navBefore, usd(500), "NAV should reflect the deposit");
      assert.equal(after.navStale, false, "settle must refresh last_nav_attest_ts");
    });

    it("keeps NAV equal to idle while parked", async () => {
      const h = await getHarness();
      await runDuty(await h.ctx(), settleDuty);

      const v = await h.vault();
      const idle = (await getAccount(h.conn, h.vaultUsdcAta)).amount;
      // settle.rs (Idle branch): nav = idle + lent_basis.
      // Nothing is lent in these tests, so lent_basis is 0.
      assert.equal(v.usdcLentKamino, 0n);
      assert.equal(v.cachedNavUsdc, idle);
    });
  });

  describe("preflight", () => {
    it("rejects a signer that is not vault.authorized_keeper", async () => {
      const h = await getHarness();
      const stranger = (await h.makeUser(0n)).keypair;
      const ctx = await h.ctx();

      await assert.rejects(
        () => runDuty({ ...ctx, keeper: stranger }, preflightDuty),
        /authorized keeper/,
        "preflight must refuse to crank with the wrong key",
      );
    });

    it("passes for the real keeper", async () => {
      const h = await getHarness();
      const out = await runDuty(await h.ctx(), preflightDuty);
      assert.equal(out.error, undefined);
      assert.equal(out.planned, 0, "preflight sends no transactions");
    });
  });

  describe("withdrawal queue", () => {
    it("drains FIFO, paying the request's own account and refunding rent to the requester", async () => {
      const h = await getHarness();
      const user = await h.makeUser(usd(1_000));
      await deposit(h, user, usd(1_000));
      await runDuty(await h.ctx(), settleDuty);

      const requestId = await requestWithdrawal(h, user, usd(400));
      const requestPda = deriveWithdrawalRequestPda(h.programId, h.vaultPda, requestId);

      const v0 = await h.vault();
      assert.equal(
        v0.queueProcessedThrough,
        requestId,
        "the next processable id IS queue_processed_through, not +1",
      );

      const usdcBefore = (await getAccount(h.conn, user.usdcAta)).amount;
      const lamportsBefore = await h.conn.getBalance(user.keypair.publicKey, "confirmed");
      const rent = await h.conn.getBalance(requestPda, "confirmed");
      assert.ok(rent > 0, "request PDA should hold rent");

      const out = await runDuty(await h.ctx(), queueDrainDuty);
      assert.equal(out.error, undefined, `drain failed: ${out.error}`);
      assert.equal(out.sent, 1);

      // Paid to the account pinned on the request, not a derived ATA.
      const usdcAfter = (await getAccount(h.conn, user.usdcAta)).amount;
      assert.ok(usdcAfter > usdcBefore, "user USDC should have increased");

      // Rent refunded to the REQUESTER, not the cranker. This is exactly the
      // bug the old scripts/devnet/drain-queue.ts had.
      const lamportsAfter = await h.conn.getBalance(user.keypair.publicKey, "confirmed");
      assert.equal(
        lamportsAfter - lamportsBefore,
        rent,
        "rent must be refunded to withdrawal_request.user",
      );

      assert.equal(await h.conn.getAccountInfo(requestPda), null, "request PDA should be closed");

      const v1 = await h.vault();
      assert.equal(v1.queueProcessedThrough, requestId + 1n);
    });

    it("pays min(usdc_owed, shares x price)", async () => {
      const h = await getHarness();
      const user = await h.makeUser(usd(1_000));
      await deposit(h, user, usd(1_000));
      await runDuty(await h.ctx(), settleDuty);

      const requestId = await requestWithdrawal(h, user, usd(250));
      const req = await (h.program.account as any).withdrawalRequest.fetch(
        deriveWithdrawalRequestPda(h.programId, h.vaultPda, requestId),
      );
      const v = await h.vault();
      const expected = payableUsdc(
        {
          usdcOwed: BigInt(req.usdcOwed.toString()),
          sharesBurned: BigInt(req.sharesBurned.toString()),
        },
        v.sharePrice1e9,
      );

      const before = (await getAccount(h.conn, user.usdcAta)).amount;
      const out = await runDuty(await h.ctx(), queueDrainDuty);
      assert.equal(out.error, undefined, `drain failed: ${out.error}`);
      const after = (await getAccount(h.conn, user.usdcAta)).amount;
      assert.equal(after - before, expected);
    });

    it("processes multiple queued requests in one tick, in order", async () => {
      const h = await getHarness();
      const a = await h.makeUser(usd(500));
      const b = await h.makeUser(usd(500));
      await deposit(h, a, usd(500));
      await deposit(h, b, usd(500));
      await runDuty(await h.ctx(), settleDuty);

      const idA = await requestWithdrawal(h, a, usd(100));
      const idB = await requestWithdrawal(h, b, usd(100));
      assert.equal(idB, idA + 1n, "ids increment by one");

      const out = await runDuty(await h.ctx(), queueDrainDuty);
      assert.equal(out.error, undefined, `drain failed: ${out.error}`);
      assert.equal(out.sent, 2);

      const v = await h.vault();
      assert.equal(v.queueProcessedThrough, idB + 1n);
      assert.equal(v.pendingQueueCount, 0n);
    });

    it("rejects an out-of-order process_withdrawal", async () => {
      const h = await getHarness();
      const user = await h.makeUser(usd(500));
      await deposit(h, user, usd(500));
      await runDuty(await h.ctx(), settleDuty);

      const id0 = await requestWithdrawal(h, user, usd(50));
      const id1 = await requestWithdrawal(h, user, usd(50));

      const req1 = await (h.program.account as any).withdrawalRequest.fetch(
        deriveWithdrawalRequestPda(h.programId, h.vaultPda, id1),
      );
      const ctx = await h.ctx();
      const ix = await (ctx.program.methods as any)
        .processWithdrawal()
        .accountsStrict({
          vault: h.vaultPda,
          withdrawalRequest: deriveWithdrawalRequestPda(h.programId, h.vaultPda, id1),
          vaultUsdcAccount: h.vaultUsdcAta,
          userUsdcAccount: req1.userUsdcAccount,
          recipientForRent: req1.user,
          cranker: h.keeper.publicKey,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction();

      await assert.rejects(
        () => simulate(h.conn, h.keeper, [ix]),
        /WithdrawalNotNextInQueue|simulation failed/,
        `processing #${id1} before #${id0} must revert`,
      );

      // Leave the queue clean for later tests.
      await runDuty(await h.ctx(), queueDrainDuty);
      assert.equal((await h.vault()).pendingQueueCount, 0n);
    });

    it("is a no-op when the queue is empty", async () => {
      const h = await getHarness();
      assert.equal((await h.vault()).pendingQueueCount, 0n, "precondition: empty queue");

      const out = await runDuty(await h.ctx(), queueDrainDuty);
      assert.equal(out.sent, 0);
      assert.equal(out.skipped, true, "duty should disable itself on an empty queue");
    });
  });

  describe("transaction layer", () => {
    it("derives a sufficient compute-unit limit from simulation", async () => {
      const h = await getHarness();
      const ctx = await h.ctx();
      const actions = await settleDuty.plan(ctx);
      const sim = await simulate(h.conn, h.keeper, actions[0].ixs);

      assert.ok(sim.computeUnits > 0, "simulation should report CU");
      assert.ok(sim.computeUnits < 1_400_000, "settle should fit well inside the block limit");

      const limit = Math.ceil(sim.computeUnits * h.env.cuLimitMargin) + 5_000;
      assert.ok(limit > sim.computeUnits, "derived limit must exceed measured usage");
    });

    it("sends and confirms through the real submitter", async () => {
      const h = await getHarness();
      const out = await runDuty(await h.ctx(), settleDuty);
      assert.equal(out.error, undefined, `settle failed: ${out.error}`);
      assert.equal(out.sent, 1, "the tx layer should have landed exactly one transaction");
    });

    it("classifies a program revert as terminal and does not retry it", async () => {
      const h = await getHarness();
      const ctx = await h.ctx();

      // A wrong oracle account violates settle's `address = vault.sol_oracle`
      // constraint -> a deterministic InvalidParams revert.
      const ix = await (ctx.program.methods as any)
        .settle(0)
        .accounts({
          vault: h.vaultPda,
          vaultUsdcAccount: h.vaultUsdcAta,
          solOracle: h.keeper.publicKey, // not vault.sol_oracle
          jitosolOracle: h.programId,
          jitoStakePool: h.programId,
          cranker: h.keeper.publicKey,
        })
        .instruction();

      const started = Date.now();
      await assert.rejects(
        () => simulate(h.conn, h.keeper, [ix]),
        (e: any) => {
          assert.ok(e instanceof TerminalTxError, `expected TerminalTxError, got ${e?.name}`);
          assert.equal(isRetryable(e), false, "a program revert must never be retried");
          assert.ok(e.logs.length > 0, "terminal errors must carry the program logs");
          return true;
        },
      );
      // The submitter returns immediately on a terminal error instead of
      // burning KEEPER_TX_ATTEMPTS rounds of backoff, as the old keeper did.
      assert.ok(Date.now() - started < 10_000, "terminal errors must short-circuit the retry loop");
    });
  });
});
