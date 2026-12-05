#!/usr/bin/env npx tsx
/**
 * Prepare the Pyth half of the mainnet fork.
 *
 * Until now every fork run built with `--features devnet`, which stubs the
 * price readers at $100 SOL / $108 jitoSOL and passes Phoenix's GLOBAL_CONFIG
 * as a stand-in oracle account. The real reader in `utils/oracle.rs` had
 * therefore never executed on-chain even once — and it did not work. See
 * `pyth_layout_tests` for what that hid.
 *
 * This script clones the two real PriceUpdateV2 accounts from mainnet and
 * rewrites their `publish_time` so a validator booting at genesis reads them as
 * fresh, then emits a MATRIX of deliberately-broken variants at throwaway
 * addresses. `set_oracles` is admin-callable, so a test can repoint the vault
 * at any variant and assert the reader rejects it for the right reason.
 *
 *   fresh        real addresses, published at boot          -> accepted
 *   stale-depeg  30 min old: inside valuation, outside depeg -> guard skipped,
 *                                                              valuation still OK
 *   ancient      2 h old: outside both bounds                -> StaleOracle
 *   skewed       inside the depeg bound but >120s off SOL    -> StaleOracle
 *   wrong-feed   SOL's feed id in the jitoSOL slot           -> StaleOracle
 *   wide-conf    confidence pushed past 2% of price          -> OracleConfidence
 *   bad-owner    right bytes, owned by the system program    -> StaleOracle
 *   bad-disc     discriminator zeroed                        -> StaleOracle
 *
 * The Jito stake pool is cloned unmodified — nothing in it is time-dependent,
 * and `read_jitosol_sol_rr_1e9` pins its address in the program, so it cannot
 * be substituted.
 *
 * Writes: scripts/fork/pyth-*.json  (--account fixtures)
 *         scripts/fork/pyth-fork.env  (addresses, for start-fork.sh and tests)
 *
 * Usage: npx tsx scripts/fork/prepare-pyth-fork.ts
 */
import { writeFileSync, existsSync, unlinkSync } from "fs";
import { createHash } from "crypto";
import { fileURLToPath } from "url";
import * as path from "path";
import { Keypair, PublicKey } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";
const HERMES = process.env.PYTH_HERMES_URL ?? "https://hermes.pyth.network";

const SOL_ORACLE = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const JITOSOL_ORACLE = "AxaxyeDT8JnWERSaTKvFXvPKkEdxnamKSqpWbsSjYg1g";
const JITO_STAKE_POOL = "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb";

const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_PUSH_ORACLE = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const SOL_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const JITOSOL_FEED_ID = "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb";

/** `PriceUpdateV2`, from the Pyth receiver IDL. */
const DISCRIMINATOR = "22f123639d7ef4cd";

/**
 * These must match `utils/oracle.rs`. The variants below are built to sit on
 * specific sides of them, so a change there without a change here produces a
 * fixture that no longer tests what its name says.
 */
const MAX_ORACLE_AGE_VALUATION = 3600;
const MAX_ORACLE_AGE_DEPEG = 300;
const MAX_ORACLE_SKEW = 120;

/**
 * Field offsets RELATIVE to `feed_id`, which is itself located by searching for
 * the known 32 bytes rather than by a hardcoded offset. Pyth writes
 * `verification_level` as one byte when it is `Full` and two when `Partial`, so
 * the absolute position of everything after it is not fixed — searching is the
 * only thing that stays correct across both, and it fails loudly if Pyth
 * reorders `PriceFeedMessage` instead of silently patching a neighbour.
 */
const REL = { price: 32, conf: 40, exponent: 48, publishTime: 52, prevPublishTime: 60,
              emaPrice: 68, emaConf: 76, postedSlot: 84, end: 92 };

interface Account { lamports: number; owner: string; executable: boolean; data: Buffer }

async function fetchAccount(pubkey: string): Promise<Account> {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "getAccountInfo",
      params: [pubkey, { encoding: "base64" }],
    }),
  });
  if (!res.ok) throw new Error(`getAccountInfo ${pubkey} -> HTTP ${res.status}`);
  const value = ((await res.json()) as any)?.result?.value;
  if (!value) throw new Error(`account ${pubkey} not found on ${RPC}`);
  return {
    lamports: value.lamports, owner: value.owner, executable: value.executable,
    data: Buffer.from(value.data[0], "base64"),
  };
}

/** Locate `feed_id` by value and sanity-check the struct that follows it. */
function locate(acct: Account, feedIdHex: string, label: string): number {
  if (acct.data.subarray(0, 8).toString("hex") !== DISCRIMINATOR) {
    throw new Error(
      `${label}: discriminator is ${acct.data.subarray(0, 8).toString("hex")}, ` +
      `not PriceUpdateV2's ${DISCRIMINATOR} — wrong account, or Pyth changed the type`);
  }
  if (acct.owner !== PYTH_RECEIVER && acct.owner !== PYTH_PUSH_ORACLE) {
    throw new Error(`${label}: owner ${acct.owner} is neither Pyth program`);
  }
  const at = acct.data.indexOf(Buffer.from(feedIdHex, "hex"));
  if (at < 0) throw new Error(`${label}: feed id ${feedIdHex.slice(0, 12)}… not present`);
  if (at + REL.end > acct.data.length) {
    throw new Error(`${label}: feed id at ${at} leaves no room for PriceFeedMessage`);
  }
  const exponent = acct.data.readInt32LE(at + REL.exponent);
  if (exponent > 0 || exponent < -12) {
    throw new Error(`${label}: exponent ${exponent} is implausible — layout has moved`);
  }
  const price = acct.data.readBigInt64LE(at + REL.price);
  if (price <= 0n) throw new Error(`${label}: price reads ${price}`);
  return at;
}

function describe(acct: Account, at: number): string {
  const exp = acct.data.readInt32LE(at + REL.exponent);
  const price = Number(acct.data.readBigInt64LE(at + REL.price)) * 10 ** exp;
  const conf = Number(acct.data.readBigUInt64LE(at + REL.conf)) * 10 ** exp;
  return `$${price.toFixed(4)} ±${((conf / price) * 1e4).toFixed(1)}bp`;
}

/** Stamp both publish times. Pyth keeps them equal on an unchanged price. */
function withPublishTime(acct: Account, at: number, ts: number): Buffer {
  const out = Buffer.from(acct.data);
  out.writeBigInt64LE(BigInt(ts), at + REL.publishTime);
  out.writeBigInt64LE(BigInt(ts), at + REL.prevPublishTime);
  return out;
}

/**
 * Overwrite price and confidence with Hermes' current values.
 *
 * Restamping `publish_time` alone produces a fixture that CLAIMS to be fresh
 * while carrying an hours-old price, and that is not a state mainnet can ever
 * be in — a refreshed account has a new timestamp AND a new price. It also
 * breaks the perp round-trip in a way that looks like a bug and is not: the
 * Jupiter route quotes the live pool at ~$122.75 while the stale mark says
 * $121.86, and `open_position`'s oracle floor is `expected × (1 − 50bps)`, so
 * the 0.7% gap between mark and market eats the entire slippage budget and the
 * swap fails `SlippageExceeded`.
 *
 * Taking the price from Hermes makes the fixture what the keeper's refresh
 * produces on mainnet, and puts the mark and the AMM back in the same world.
 */
/**
 * True when any feed fell back to the cloned on-chain mark. Reported at the end
 * so a degraded fixture set is never mistaken for a faithful one.
 */
let degraded = false;

/** Read by the fork tests: peg-sensitive assertions skip when this exists. */
const DEGRADED_MARKER = path.join(__dirname, ".pyth-degraded");

async function withHermesPrice(data: Buffer, at: number, feedIdHex: string, label: string): Promise<Buffer> {
  // HERMES IS A THIRD PARTY, AND IT CAN REFUSE TRAFFIC. Its public instance
  // began returning 401 mid-review, which stops `start-fork.sh` outright and so
  // takes the entire fork suite down -- the only thing that proves this program
  // works -- over a price mark.
  //
  // But falling back SILENTLY is worse than failing. The account data is cloned
  // from mainnet either way; Hermes only refreshes the price so the mark agrees
  // with what the AMM and the stake pool are quoting right now. Keep the cloned
  // mark instead and the jitoSOL price no longer matches the pool's redemption
  // rate, so the depeg guard fires and auto-pauses the vault — measured, not
  // theorised: it turns "a healthy peg must not auto-pause" from a passing test
  // into a failing one, for a reason that has nothing to do with the code.
  //
  // So the fallback is OPT-IN. Without the flag this still fails loudly and
  // names both remedies. With it, the fixtures are marked degraded and the
  // peg-sensitive tests skip rather than report a fault that is not there.
  let parsed: any;
  try {
    const res = await fetch(`${HERMES}/v2/updates/price/latest?ids[]=${feedIdHex}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    parsed = ((await res.json()) as any)?.parsed?.[0]?.price;
    if (!parsed) throw new Error("no price in response");
  } catch (e: any) {
    if (process.env.PYTH_ALLOW_STALE_MARK !== "1") {
      throw new Error(
        `${label}: Hermes -> ${e.message}\n` +
        `  Set PYTH_HERMES_URL to a keyed endpoint for a faithful fixture, or\n` +
        `  PYTH_ALLOW_STALE_MARK=1 to boot with the cloned on-chain mark instead\n` +
        `  (peg-sensitive oracle tests will skip — the mark will not match the pool).`,
      );
    }
    degraded = true;
    console.warn(`  !! ${label}: Hermes unavailable (${e.message}) — using the cloned on-chain mark.`);
    return Buffer.from(data);
  }

  const exponent = data.readInt32LE(at + REL.exponent);
  if (Number(parsed.expo) !== exponent) {
    throw new Error(
      `${label}: Hermes exponent ${parsed.expo} != on-chain ${exponent} — ` +
      `rescale before writing, or the fixture will be off by orders of magnitude`,
    );
  }
  const out = Buffer.from(data);
  out.writeBigInt64LE(BigInt(parsed.price), at + REL.price);
  out.writeBigUInt64LE(BigInt(parsed.conf), at + REL.conf);
  // Keep the EMA consistent with the spot mark rather than leaving it hours behind.
  out.writeBigInt64LE(BigInt(parsed.price), at + REL.emaPrice);
  out.writeBigUInt64LE(BigInt(parsed.conf), at + REL.emaConf);
  return out;
}

/** A stable throwaway address, so tests can name a variant without a lookup. */
function derivedAddress(seed: string): PublicKey {
  return Keypair.fromSeed(createHash("sha256").update(`ksusd-pyth-fork:${seed}`).digest()).publicKey;
}

const fixtures: { name: string; pubkey: string; file: string }[] = [];

function emit(name: string, pubkey: string, owner: string, lamports: number, data: Buffer) {
  const file = `pyth-${name}.json`;
  writeFileSync(
    path.join(__dirname, file),
    JSON.stringify({
      pubkey,
      account: {
        lamports, data: [data.toString("base64"), "base64"],
        owner, executable: false, rentEpoch: 0, space: data.length,
      },
    }, null, 2),
  );
  fixtures.push({ name, pubkey, file });
}

async function main() {
  // The validator's genesis clock is set when it boots, moments from now.
  const boot = Math.floor(Date.now() / 1000);

  const sol = await fetchAccount(SOL_ORACLE);
  const jito = await fetchAccount(JITOSOL_ORACLE);
  const solAt = locate(sol, SOL_FEED_ID, "SOL/USD");
  const jitoAt = locate(jito, JITOSOL_FEED_ID, "jitoSOL/USD");

  const solAge = boot - Number(sol.data.readBigInt64LE(solAt + REL.publishTime));
  const jitoAge = boot - Number(jito.data.readBigInt64LE(jitoAt + REL.publishTime));
  console.log(`SOL/USD     ${SOL_ORACLE}`);
  console.log(`  ${sol.data.length} bytes, feed_id @${solAt}, ${describe(sol, solAt)}, ${solAge}s old on mainnet`);
  console.log(`jitoSOL/USD ${JITOSOL_ORACLE}`);
  console.log(`  ${jito.data.length} bytes, feed_id @${jitoAt}, ${describe(jito, jitoAt)}, ${jitoAge}s old on mainnet`);
  if (jitoAge > MAX_ORACLE_AGE_DEPEG) {
    console.log(`  NOTE the live jitoSOL mark is already past the ${MAX_ORACLE_AGE_DEPEG}s depeg bound.`);
    console.log(`       That is the sponsored feed's normal state — it writes hourly.`);
  }

  // ── The two the vault actually points at ──────────────────────────────────
  //
  // PYTH_FORK_STALE_JITOSOL reproduces mainnet's actual state: the sponsored
  // jitoSOL account sitting hours past every bound, so `attest_nav` and
  // `open_position` revert until something refreshes it. That is the starting
  // condition `pyth-refresh-proof.ts` needs; the default (fresh at boot) is
  // what the integration suite needs.
  const staleJitosol = process.env.PYTH_FORK_STALE_JITOSOL === "1";
  const jitosolTs = staleJitosol ? boot - MAX_ORACLE_AGE_VALUATION - 3600 : boot;
  if (staleJitosol) {
    console.log(`\n  PYTH_FORK_STALE_JITOSOL=1 — jitoSOL/USD stamped ${boot - jitosolTs}s old,`);
    console.log(`  past every bound, exactly as mainnet has it. Refresh it to recover.`);
  }
  // Live marks, so the fixtures look like a feed the keeper just refreshed.
  const solLive = await withHermesPrice(sol.data, solAt, SOL_FEED_ID, "SOL/USD");
  const jitoLive = await withHermesPrice(jito.data, jitoAt, JITOSOL_FEED_ID, "jitoSOL/USD");
  const solBase: Account = { ...sol, data: solLive };
  const jitoBase: Account = { ...jito, data: jitoLive };
  console.log(`\n  Hermes marks: SOL ${describe(solBase, solAt)} · jitoSOL ${describe(jitoBase, jitoAt)}`);

  emit("sol-fresh", SOL_ORACLE, sol.owner, sol.lamports, withPublishTime(solBase, solAt, boot));
  emit("jitosol-fresh", JITOSOL_ORACLE, jito.owner, jito.lamports, withPublishTime(jitoBase, jitoAt, jitosolTs));

  // ── Variants, each one side of exactly one bound ──────────────────────────
  const variant = (name: string, data: Buffer, owner = jito.owner) =>
    emit(name, derivedAddress(name).toBase58(), owner, jito.lamports, data);

  // Inside valuation, outside depeg: the case the split freshness policy exists
  // for. Valuation must still succeed; the depeg guard must decline to run.
  variant("jitosol-stale-depeg", withPublishTime(jitoBase, jitoAt, boot - 1800));
  // Outside both.
  variant("jitosol-ancient", withPublishTime(jitoBase, jitoAt, boot - MAX_ORACLE_AGE_VALUATION - 600));
  // Fresh enough for the depeg bound, too far from SOL's mark.
  variant("jitosol-skewed", withPublishTime(jitoBase, jitoAt, boot - MAX_ORACLE_SKEW - 60));

  const wrongFeed = withPublishTime(jitoBase, jitoAt, boot);
  Buffer.from(SOL_FEED_ID, "hex").copy(wrongFeed, jitoAt);
  variant("jitosol-wrong-feed", wrongFeed);

  // Confidence to 3% of price — past the 2% ceiling.
  const wideConf = withPublishTime(jitoBase, jitoAt, boot);
  wideConf.writeBigUInt64LE(
    (wideConf.readBigInt64LE(jitoAt + REL.price) * 3n) / 100n, jitoAt + REL.conf);
  variant("jitosol-wide-conf", wideConf);

  variant("jitosol-bad-owner", withPublishTime(jitoBase, jitoAt, boot), SYSTEM_PROGRAM);

  const badDisc = withPublishTime(jitoBase, jitoAt, boot);
  badDisc.fill(0, 0, 8);
  variant("jitosol-bad-disc", badDisc);

  // ── The stake pool, verbatim ──────────────────────────────────────────────
  const pool = await fetchAccount(JITO_STAKE_POOL);
  const totalLamports = pool.data.readBigUInt64LE(258);
  const poolSupply = pool.data.readBigUInt64LE(266);
  if (poolSupply === 0n) throw new Error("Jito stake pool: zero supply — layout has moved");
  const rr = Number(totalLamports) / Number(poolSupply);
  if (rr < 1 || rr > 2) {
    throw new Error(`Jito stake pool: redemption rate reads ${rr}, outside [1,2] — layout has moved`);
  }
  console.log(`\nJito stake pool ${JITO_STAKE_POOL}`);
  console.log(`  ${pool.data.length} bytes, redemption rate ${rr.toFixed(9)}`);
  emit("jito-stake-pool", JITO_STAKE_POOL, pool.owner, pool.lamports, pool.data);

  // ── Emit the address map for start-fork.sh and the tests ──────────────────
  const env = [
    "# Generated by prepare-pyth-fork.ts — do not edit.",
    `PYTH_BOOT_TS=${boot}`,
    `PYTH_ACCOUNT_FIXTURES="${fixtures.map((f) => `${f.pubkey}:${f.file}`).join(" ")}"`,
    ...fixtures.map((f) => `PYTH_${f.name.toUpperCase().replace(/-/g, "_")}=${f.pubkey}`),
  ].join("\n");
  writeFileSync(path.join(__dirname, "pyth-fork.env"), env + "\n");

  if (degraded) writeFileSync(DEGRADED_MARKER, "hermes unavailable; marks are the cloned on-chain ones\n");
  else if (existsSync(DEGRADED_MARKER)) unlinkSync(DEGRADED_MARKER);
  console.log(
    `\n${fixtures.length} fixtures written, published at ${boot}` +
    (degraded ? "  [DEGRADED — marks are the cloned on-chain ones, not live Hermes]" : "") + ":",
  );
  for (const f of fixtures) console.log(`  ${f.name.padEnd(20)} ${f.pubkey}  ${f.file}`);
  console.log(`\nInject with --account (NOT --clone; cloning restores the mainnet publish_time).`);
  console.log(`Fresh for ${MAX_ORACLE_AGE_DEPEG}s (depeg) / ${MAX_ORACLE_AGE_VALUATION}s (valuation) from boot.`);
}

main().catch((e) => {
  console.error(`prepare-pyth-fork failed: ${e.message}`);
  process.exit(1);
});
