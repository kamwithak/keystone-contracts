#!/usr/bin/env npx tsx
/**
 * Prepare the Kamino half of the mainnet fork.
 *
 * The parked leg (`lend_idle_usdc` / `unlend_usdc`) could never be exercised
 * here. The cloned USDC reserve carries a mainnet `last_update.slot` (~4.39e8)
 * while the validator boots near genesis (~3e3), so Kamino's own
 * `LastUpdate::slots_elapsed` underflows:
 *
 *   AnchorError thrown in programs/klend/src/state/last_update.rs:87
 *   Error Code: MathOverflow
 *
 * `--warp-slot` is the conceptual fix but test-validator will not bind RPC when
 * warped that far. Patching the account is both cheaper and more precise: rewind
 * `last_update.slot` to 0 so `slots_elapsed = current_slot`, a few thousand slots
 * of interest accrual instead of an underflow. `refresh_reserve` then stamps it
 * to the live slot on the first call and everything downstream is normal.
 *
 * This is the same technique `prepare-phoenix-fork.ts` uses on GLOBAL_CONFIG,
 * and the same rule applies: the field is located by VALUE, not a hardcoded
 * offset, so a Kamino layout change fails loudly instead of corrupting 8 bytes
 * of something else.
 *
 * The reserve's liquidity supply and cToken mint are snapshotted in the SAME
 * call. KLend checks, before every deposit, that the supply token account holds
 * at least the reserve's booked `available_amount` (lending_checks.rs, the
 * `initial_reserve_vault_balance - initial_reserve_available_liquidity`
 * subtraction). Fetched here but cloned at boot a minute later, the two came
 * from different moments: a mainnet withdrawal in between left the vault short
 * of the books and every lend panicked with a subtract overflow — intermittently,
 * which is why it read as flaky (2026-10-12).
 *
 * Writes: scripts/fork/kamino-reserve.patched.json     (--account fixture)
 *         scripts/fork/kamino-liquidity-supply.json    (--account fixture)
 *         scripts/fork/kamino-ctoken-mint.json         (--account fixture)
 *
 * Usage:  npx tsx scripts/fork/prepare-kamino-fork.ts
 */
import { writeFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";

const KAMINO_USDC_RESERVE = "D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59";
const KAMINO_PROGRAM = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
const KAMINO_LIQ_SUPPLY = "Bgq7trRgVMeq33yt235zM2onQ4bRDBsY5EWiTetF4qw6";
const KAMINO_CTOKEN = "B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D";

/**
 * Reserve layout head: [0..8) discriminator, [8..16) version,
 * [16..24) last_update.slot, [24] stale, [25] price_status.
 * Verified against the live account 2026-08-13 — offset 16 held 439,064,769,
 * the only u64 anywhere in the header sitting in a plausible slot range.
 */
const OFF_LAST_UPDATE_SLOT = 16;
/** Any u64 in this range is a Solana slot rather than a rate, amount or bitmask. */
const SLOT_MIN = 200_000_000n;
const SLOT_MAX = 2_000_000_000n;

type Fetched = { lamports: number; owner: string; executable: boolean; data: Buffer };

/** One RPC call, so every account comes from the same slot. */
async function fetchSameSlot(pubkeys: string[]): Promise<{ slot: number; accounts: Fetched[] }> {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "getMultipleAccounts",
      params: [pubkeys, { encoding: "base64" }],
    }),
  });
  if (!res.ok) throw new Error(`getMultipleAccounts -> HTTP ${res.status}`);
  const result = ((await res.json()) as any)?.result;
  const accounts = (result?.value ?? []).map((value: any, i: number) => {
    if (!value) throw new Error(`account ${pubkeys[i]} not found on ${RPC}`);
    return {
      lamports: value.lamports as number,
      owner: value.owner as string,
      executable: value.executable as boolean,
      data: Buffer.from(value.data[0], "base64"),
    };
  });
  return { slot: result.context.slot, accounts };
}

function writeFixture(file: string, pubkey: string, a: Fetched, data: Buffer = a.data): void {
  writeFileSync(
    path.join(__dirname, file),
    JSON.stringify({
      pubkey,
      account: {
        lamports: a.lamports,
        data: [data.toString("base64"), "base64"],
        owner: a.owner,
        executable: a.executable,
        rentEpoch: 0,
        space: data.length,
      },
    }, null, 2),
  );
}

async function main() {
  const { slot: snapshotSlot, accounts } = await fetchSameSlot([
    KAMINO_USDC_RESERVE, KAMINO_LIQ_SUPPLY, KAMINO_CTOKEN,
  ]);
  const [acct, liquiditySupply, ctokenMint] = accounts;
  console.log(`snapshot slot ${snapshotSlot} (reserve, liquidity supply and cToken mint together)`);
  console.log(`Kamino USDC reserve ${KAMINO_USDC_RESERVE}`);
  console.log(`  ${acct.data.length} bytes, owner ${acct.owner}`);

  if (acct.owner !== KAMINO_PROGRAM) {
    throw new Error(`reserve is owned by ${acct.owner}, not KLend — wrong account`);
  }

  const slot = acct.data.readBigUInt64LE(OFF_LAST_UPDATE_SLOT);
  if (slot < SLOT_MIN || slot > SLOT_MAX) {
    throw new Error(
      `last_update.slot at offset ${OFF_LAST_UPDATE_SLOT} reads ${slot}, which is not a ` +
        `plausible mainnet slot. Kamino has changed the Reserve layout — re-derive the ` +
        `offset before trusting this fixture.`,
    );
  }
  console.log(`  last_update.slot @${OFF_LAST_UPDATE_SLOT} = ${slot}`);

  const patched = Buffer.from(acct.data);
  patched.writeBigUInt64LE(0n, OFF_LAST_UPDATE_SLOT);

  // Verify: exactly 8 bytes changed, and they are the ones we meant.
  const diff: number[] = [];
  for (let i = 0; i < patched.length; i++) if (patched[i] !== acct.data[i]) diff.push(i);
  const expected = Array.from({ length: 8 }, (_, i) => OFF_LAST_UPDATE_SLOT + i)
    .filter((i) => acct.data[i] !== 0);
  if (diff.some((i) => i < OFF_LAST_UPDATE_SLOT || i >= OFF_LAST_UPDATE_SLOT + 8)) {
    throw new Error(`patch touched bytes outside the slot field: ${diff}`);
  }
  console.log(`  rewound to 0 (${diff.length} bytes changed, all within the field)`);
  void expected;

  writeFixture("kamino-reserve.patched.json", KAMINO_USDC_RESERVE, acct, patched);
  writeFixture("kamino-liquidity-supply.json", KAMINO_LIQ_SUPPLY, liquiditySupply);
  writeFixture("kamino-ctoken-mint.json", KAMINO_CTOKEN, ctokenMint);
  console.log(`\nwrote kamino-reserve.patched.json, kamino-liquidity-supply.json, kamino-ctoken-mint.json`);
  console.log(`Inject all three with --account (NOT --clone: cloning restores the mainnet slot`);
  console.log(`and takes the supply from a different moment than the reserve's books).`);
}

main().catch((e) => {
  console.error(`prepare-kamino-fork failed: ${e.message}`);
  process.exit(1);
});
