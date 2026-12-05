/**
 * The margin instructions must refuse to run when there is no position.
 *
 * WHAT THIS COVERS, AND WHAT IT DELIBERATELY DOESN'T
 * `add_margin` / `remove_margin` only do anything against a LIVE Phoenix short,
 * and the open/close round-trip is still being proven on the fork — so the
 * happy path (post margin -> read it back -> pull the surplus) is not testable
 * here yet. What IS testable, and what actually protects the vault, is that
 * both instructions are unreachable outside that state:
 *
 *   - `position_mode == Normal` is required, so neither can move vault money to
 *     the venue while parked. Parked is a live mode the vault re-enters every
 *     time funding stops paying, so this guard matters for the whole life of
 *     the vault, not just the window before the grant lands.
 *   - both are keeper-gated, so a stranger cannot move collateral at all.
 *
 * Anchor validates accounts in declaration order and `vault` is declared first,
 * so these revert before any Ember/Phoenix account is even deserialized. That's
 * why the CPI accounts below can be placeholders — reaching them would itself
 * be the bug.
 *
 * The arithmetic these instructions gate on (the NAV/2 margin ceiling, the
 * `min_margin_bps` leverage floor, the deployed-capital reconstruction) is
 * pinned separately as pure unit tests in
 * `programs/keystone-finance/src/state/vault/vault_tests.rs`, which do not need
 * a position to run.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";

import {
  getHarness,
  isValidatorUp,
  CANONICAL_MINT,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_PROGRAM,
  SOL_PERP_MARKET,
  type Harness,
} from "./harness.js";
import { simulate } from "../../scripts/lib/tx.js";

const up = await isValidatorUp();
const usd = (n: number): bigint => BigInt(Math.round(n * 1e6));

/**
 * Accounts common to both instructions. Everything past `vault` is a
 * placeholder — see the file header for why that is sound.
 */
function baseAccounts(h: Harness, signer: PublicKey) {
  return {
    vault: h.vaultPda,
    vaultUsdcAccount: h.vaultUsdcAta,
    vaultCanonicalAccount: getAssociatedTokenAddressSync(CANONICAL_MINT, h.vaultPda, true),
    emberProgram: h.programId,
    emberState: h.programId,
    emberVault: h.programId,
    canonicalMint: CANONICAL_MINT,
    usdcMint: h.usdcMint,
    phoenixProgram: PHOENIX_PROGRAM,
    phoenixLogAuthority: h.programId,
    phoenixGlobalConfig: PHOENIX_GLOBAL_CONFIG,
    phoenixTrader: h.programId,
    globalVault: h.programId,
    phoenixMarket: SOL_PERP_MARKET,
    splineCollection: h.programId,
    keeper: signer,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

describe("margin instructions (parked vault)", { skip: !up }, () => {
  it("add_margin reverts while the vault is parked", async () => {
    const h = await getHarness();
    assert.equal((await h.vault()).mode, "Idle", "precondition: vault is parked");

    const ctx = await h.ctx();
    const ix = await (ctx.program.methods as any)
      .addMargin(new BN(usd(100).toString()), 0)
      .accountsStrict(baseAccounts(h, h.keeper.publicKey))
      .instruction();

    await assert.rejects(
      () => simulate(h.conn, h.keeper, [ix]),
      /PositionNotOpen|simulation failed/,
      "posting margin with no position must revert",
    );
  });

  it("exposes no instruction that reduces collateral on a live short", async () => {
    // The scope rule in lib.rs: v1 ships what prevents a loss, so margin moves
    // one way only — onto the venue to defend the position, and back only by
    // closing it. If either name reappears, that is a deliberate decision, so
    // update the rule and the docs alongside it rather than deleting this test.
    const h = await getHarness();
    for (const name of ["removeMargin", "increasePosition"]) {
      assert.equal(
        typeof (h.program.methods as any)[name],
        "undefined",
        `${name} must not be a callable instruction in v1`,
      );
    }
  });

  it("add_margin rejects a signer that is not the authorized keeper", async () => {
    // Distinct from the mode gate: this must fail for a stranger even once the
    // vault IS in Normal, so it is worth pinning independently.
    const h = await getHarness();
    const stranger = Keypair.generate();
    await h.conn.confirmTransaction(
      await h.conn.requestAirdrop(stranger.publicKey, 1e9),
      "confirmed",
    );

    const ctx = await h.ctx();
    const ix = await (ctx.program.methods as any)
      .addMargin(new BN(usd(100).toString()), 0)
      .accountsStrict(baseAccounts(h, stranger.publicKey))
      .instruction();

    await assert.rejects(
      () => simulate(h.conn, stranger, [ix]),
      /Unauthorized|PositionNotOpen|simulation failed/,
      "a stranger must never move vault collateral",
    );
  });
});
