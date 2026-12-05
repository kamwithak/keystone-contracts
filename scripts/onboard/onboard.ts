/**
 * Phoenix trader onboarding.
 *
 * Registers the ksUSD vault's Phoenix trader PDA and lifts its capability flags
 * from 6 (place-market only) to 63 (adds DepositCollateral + WithdrawCollateral),
 * which is what `open_position` needs to post Ember margin.
 *
 * Self-serve: no delegate key on our side and no program change. Phoenix's API
 * returns BOTH instructions, we sign only the fee-payer slot, and their server
 * adds the onboarder signature and submits.
 *
 *   POST /v1/exchange/build-register-ixs   -> [register_trader, set_trader_capabilities_delegated]
 *   POST /v1/exchange/send-register-ixs    -> they co-sign + land it
 *
 * Usage (from scripts/onboard/):
 *   npm run onboard -- --status     # read-only: addresses, balance, on-chain flags
 *   npm run onboard -- --dry-run    # build + verify + sign, print the tx, send nothing
 *   npm run onboard                 # the real thing
 *
 * Env:
 *   SOLANA_RPC_URL       mainnet RPC (default: public mainnet-beta — rate-limited)
 *   ONBOARD_PAYER_PATH   fee-payer keypair (default: ./onboard-payer-keypair.json,
 *                        generated on first run; it only pays rent + fees)
 *   PHOENIX_API          default https://perp-api.phoenix.trade
 *   TRADER_AUTHORITY     override the trader authority (default: derived vault PDA)
 *   TX_VERSION           "0" (default) or "legacy", if their server rejects the format
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { decodeTrader } from "@ellipsis-labs/rise";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Constants ───────────────────────────────────────────────────────────────
const KEYSTONE_PROGRAM = "E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ";
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

/** sha256("global:register_trader")[..8] */
const DISC_REGISTER_TRADER = [75, 243, 224, 167, 1, 5, 51, 32];
/** sha256("global:set_trader_capabilities_delegated")[..8] */
const DISC_SET_CAPS = [207, 170, 17, 21, 53, 35, 88, 151];

/** Bit index -> capability, per the Rise SDK's TraderCapabilities ordering. */
const CAP_NAMES = [
  "PlaceLimitOrder",
  "PlaceMarketOrder",
  "RiskIncreasingTrade",
  "RiskReducingTrade",
  "DepositCollateral",
  "WithdrawCollateral",
];
/** All six set. This is the target — anything less can't post Ember margin. */
const TARGET_FLAGS = 0b111111;
/** The two bits that actually gate the hedge. */
const MARGIN_BITS = (1 << 4) | (1 << 5);

/** Observed trader account size (maxPositions 128). Used to size the rent ask. */
const TRADER_ACCOUNT_BYTES = 5360n;

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const API_URL = (process.env.PHOENIX_API || "https://perp-api.phoenix.trade").replace(/\/$/, "");
const PAYER_PATH = process.env.ONBOARD_PAYER_PATH ?? path.join(__dirname, "onboard-payer-keypair.json");
const TX_VERSION = process.env.TX_VERSION === "legacy" ? "legacy" : 0;

const STATUS_ONLY = process.argv.includes("--status");
const DRY_RUN = process.argv.includes("--dry-run");

// ── Small helpers ───────────────────────────────────────────────────────────
const enc = new TextEncoder();
const sol = (l: bigint) => `${(Number(l) / 1e9).toFixed(4)} SOL`;

function describeFlags(flags: number): string {
  const on = CAP_NAMES.filter((_, i) => flags & (1 << i));
  return `${flags} (0b${flags.toString(2).padStart(6, "0")})${on.length ? " — " + on.join(", ") : " — none"}`;
}

/** Decode a set_trader_capabilities_delegated payload into the flags it grants. */
function decodeCapPayload(data: Uint8Array) {
  const body = data.subarray(8);
  const count = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) pairs.push([body[4 + i * 2], body[5 + i * 2]]);
  let flags = 0;
  for (const [bit, on] of pairs) if (on) flags |= 1 << bit;
  return { count, pairs, flags };
}

function discMatches(data: Uint8Array, disc: number[]) {
  return disc.every((b, i) => data[i] === b);
}

async function api<T>(route: string, body: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}: ${text.slice(0, 600)}`);
  return JSON.parse(text) as T;
}

// ── Fee payer ───────────────────────────────────────────────────────────────
/**
 * Load the fee payer, generating a throwaway keypair on first run. This key
 * only pays rent + fees. It has no authority over the vault, over the trader
 * PDA (whose authority is the vault PDA), or over any funds.
 */
async function loadOrCreatePayer() {
  if (existsSync(PAYER_PATH)) {
    const bytes = Uint8Array.from(JSON.parse(readFileSync(PAYER_PATH, "utf8")));
    return { signer: await createKeyPairSignerFromBytes(bytes), created: false };
  }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed, true);
  const pub = getAddressEncoder().encode(signer.address);
  writeFileSync(PAYER_PATH, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
  return { signer, created: true };
}

// ── Response shape ──────────────────────────────────────────────────────────
interface RegisterIx {
  programId: string;
  keys: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: number[];
}
interface BuildResponse {
  instructions: RegisterIx[];
  traderPda: string;
  traderOnboarder: string;
  txFeePayer: string;
  maxPositions: number;
  includeRegisterTrader: boolean;
}

/**
 * Never sign server-supplied instructions unsighted. Every check here is a
 * thing that, if wrong, means we are signing something other than what we
 * think we are.
 */
function assertSafe(resp: BuildResponse, expect: { payer: string; authority: string; trader: string }) {
  const fail = (msg: string) => {
    throw new Error(`REFUSING TO SIGN — ${msg}`);
  };

  if (resp.traderPda !== expect.trader) {
    fail(`server's traderPda ${resp.traderPda} != our derivation ${expect.trader}`);
  }
  if (resp.txFeePayer !== expect.payer) fail(`server's txFeePayer ${resp.txFeePayer} != our payer ${expect.payer}`);

  const allowedSigners = new Set([expect.payer, resp.traderOnboarder]);
  for (const [i, ix] of resp.instructions.entries()) {
    if (ix.programId !== PHOENIX_PROGRAM) fail(`ix[${i}] targets ${ix.programId}, not Phoenix`);
    for (const k of ix.keys) {
      if (k.isSigner && !allowedSigners.has(k.pubkey)) fail(`ix[${i}] wants an unexpected signer: ${k.pubkey}`);
    }
  }

  const kinds = resp.instructions.map((ix) => {
    const d = Uint8Array.from(ix.data);
    if (discMatches(d, DISC_REGISTER_TRADER)) return "register_trader";
    if (discMatches(d, DISC_SET_CAPS)) return "set_trader_capabilities_delegated";
    return `unknown(${[...d.subarray(0, 8)].join(",")})`;
  });
  const unknown = kinds.find((k) => k.startsWith("unknown"));
  if (unknown) fail(`unrecognised instruction ${unknown}`);

  const capIdx = kinds.indexOf("set_trader_capabilities_delegated");
  if (capIdx < 0) fail("no capability grant in the response — this would register but not unlock");

  const capIx = resp.instructions[capIdx];
  const grant = decodeCapPayload(Uint8Array.from(capIx.data));
  if (!(grant.flags & MARGIN_BITS)) {
    fail(`grant is ${describeFlags(grant.flags)} — DepositCollateral/WithdrawCollateral not included`);
  }
  // The trader account must be OUR trader, and the onboarder must be the signer.
  if (!capIx.keys.some((k) => k.pubkey === expect.trader && k.isWritable)) {
    fail("capability grant does not write our trader PDA");
  }
  if (!capIx.keys.some((k) => k.pubkey === resp.traderOnboarder && k.isSigner)) {
    fail("capability grant is not signed by the declared onboarder");
  }

  return { kinds, grant };
}

function toKitInstruction(ix: RegisterIx) {
  return {
    programAddress: address(ix.programId),
    accounts: ix.keys.map((k) => ({
      address: address(k.pubkey),
      role: k.isSigner
        ? k.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : k.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: Uint8Array.from(ix.data),
  };
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const rpc = createSolanaRpc(RPC_URL);

  const [vaultPda] = await getProgramDerivedAddress({
    programAddress: address(KEYSTONE_PROGRAM),
    seeds: [enc.encode("vault")],
  });
  const traderAuthority = process.env.TRADER_AUTHORITY ? address(process.env.TRADER_AUTHORITY) : vaultPda;
  const [traderPda] = await getProgramDerivedAddress({
    programAddress: address(PHOENIX_PROGRAM),
    seeds: [enc.encode("trader"), getAddressEncoder().encode(traderAuthority), new Uint8Array([0, 0])],
  });

  const { signer: payer, created } = await loadOrCreatePayer();

  console.log("\n─── Phoenix trader onboarding ─────────────────────────────");
  console.log("  rpc                ", RPC_URL);
  console.log("  api                ", API_URL);
  console.log("  keystone program   ", KEYSTONE_PROGRAM);
  console.log("  vault PDA          ", vaultPda);
  console.log("  trader authority   ", traderAuthority, traderAuthority === vaultPda ? "(vault PDA)" : "(override)");
  console.log("  trader PDA         ", traderPda);
  console.log("  fee payer          ", payer.address, created ? "(NEWLY GENERATED)" : "");
  console.log("  payer keypair      ", PAYER_PATH);

  // ── Exchange status ───────────────────────────────────────────────────────
  const status = (await (await fetch(`${API_URL}/v1/view/exchange/status`)).json()) as {
    active?: boolean;
    gated?: boolean;
    withdrawalsAvailable?: boolean;
  };
  console.log("\n  exchange status    ", JSON.stringify(status));
  if (status.gated) {
    console.log("  note: exchange reports gated=true. The build call still works;");
    console.log("        the gate, if any, shows up on send.");
  }

  // ── Current on-chain state ────────────────────────────────────────────────
  const flags = await readTraderFlags(rpc, traderPda);
  if (flags === null) {
    console.log("\n  trader account      does not exist yet");
  } else {
    console.log("\n  trader account      exists, flags =", describeFlags(flags));
    if ((flags & MARGIN_BITS) === MARGIN_BITS) {
      console.log("\n✅ Already onboarded — DepositCollateral + WithdrawCollateral are live.");
      console.log("   Nothing to do. `open_position` can post Ember margin.\n");
      return;
    }
  }

  // ── Funding ───────────────────────────────────────────────────────────────
  const rent = await rpc.getMinimumBalanceForRentExemption(TRADER_ACCOUNT_BYTES).send();
  const needed = BigInt(rent) + 10_000_000n; // rent + ~0.01 SOL for fees/headroom
  const balance = (await rpc.getBalance(payer.address).send()).value;

  console.log("\n  trader rent        ", sol(BigInt(rent)));
  console.log("  required           ", sol(needed));
  console.log("  payer balance      ", sol(balance));

  if (balance < needed && DRY_RUN) {
    console.log("\n  --dry-run: underfunded, but nothing is sent — continuing so the");
    console.log("             build/verify/sign path can be proven before you fund.");
  } else if (balance < needed) {
    console.log("\n┌──────────────────────────────────────────────────────────────┐");
    console.log("│  FUND THIS ADDRESS, THEN RE-RUN                              │");
    console.log("└──────────────────────────────────────────────────────────────┘");
    console.log(`\n    ${payer.address}\n`);
    console.log(`    send at least ${sol(needed - balance)} more (total ${sol(needed)})\n`);
    console.log("  Then:  npm run onboard\n");
    process.exit(1);
  }

  if (STATUS_ONLY) {
    console.log("\n  --status: funded and ready. Re-run without --status to onboard.\n");
    return;
  }

  // ── Build ─────────────────────────────────────────────────────────────────
  console.log("\n  building register instructions…");
  const built = await api<BuildResponse>("/v1/exchange/build-register-ixs", {
    traderAuthority,
    txFeePayer: payer.address,
  });

  const { kinds, grant } = assertSafe(built, {
    payer: payer.address,
    authority: traderAuthority,
    trader: traderPda,
  });

  console.log("  instructions       ", kinds.join(" + "));
  console.log("  onboarder (theirs) ", built.traderOnboarder);
  console.log("  maxPositions       ", built.maxPositions);
  console.log("  grant              ", describeFlags(grant.flags));
  console.log("  ✓ all checks passed — trader PDA, signers and grant match expectations");

  // ── Sign ──────────────────────────────────────────────────────────────────
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: TX_VERSION as 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(built.instructions.map(toKitInstruction), m),
  );
  const signed = await partiallySignTransactionMessageWithSigners(message);
  const wire = getBase64EncodedWireTransaction(signed);

  if (DRY_RUN) {
    console.log("\n  --dry-run: signed the fee-payer slot, sending nothing.");
    console.log("  tx version         ", TX_VERSION);
    console.log("  wire length        ", wire.length, "chars (base64)");
    console.log("\n" + wire + "\n");
    return;
  }

  // ── Send ──────────────────────────────────────────────────────────────────
  console.log("\n  submitting to Phoenix for co-signing…");
  let sent: { signature: string; traderPda: string };
  try {
    sent = await api("/v1/exchange/send-register-ixs", {
      transaction: wire,
      traderAuthority,
      txFeePayer: payer.address,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    });
  } catch (e: any) {
    console.error("\n❌ send failed:", e.message);
    if (/deserial|decode|parse|version|malformed/i.test(e.message)) {
      console.error("\n  This looks like a transaction-format mismatch.");
      console.error("  Retry with:  TX_VERSION=legacy npm run onboard");
    }
    process.exit(1);
  }

  console.log("  ✅ landed:", sent.signature);

  // ── Verify ────────────────────────────────────────────────────────────────
  console.log("\n  verifying capability flags on-chain…");
  let final: number | null = null;
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    final = await readTraderFlags(rpc, traderPda);
    if (final !== null) break;
  }

  if (final === null) {
    console.log("  ⚠️  trader account still not visible. Check the signature above.");
    process.exit(1);
  }

  console.log("  flags              ", describeFlags(final));
  if ((final & MARGIN_BITS) === MARGIN_BITS) {
    console.log(`\n✅ ONBOARDED. DepositCollateral + WithdrawCollateral are live.`);
    if (final !== TARGET_FLAGS) console.log(`   (flags ${final}, not the full ${TARGET_FLAGS} — margin bits are what matter)`);
    console.log("\n   Next: enable_phoenix pins this trader into vault state.\n");
  } else {
    console.log(`\n❌ Registered, but the margin bits are NOT set (need ${MARGIN_BITS}).`);
    console.log("   The grant half did not take effect — this is the gated case.\n");
    process.exit(1);
  }
}

async function readTraderFlags(rpc: ReturnType<typeof createSolanaRpc>, trader: any): Promise<number | null> {
  const info = await rpc.getAccountInfo(trader, { encoding: "base64" }).send();
  if (!info.value) return null;
  const raw = Uint8Array.from(Buffer.from(info.value.data[0], "base64"));
  return decodeTrader(raw).state.flags;
}

main().catch((e) => {
  console.error("\n❌", e.message ?? e);
  process.exit(1);
});
