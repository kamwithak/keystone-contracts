#!/usr/bin/env npx tsx
/**
 * Self-grant the vault trader's Phoenix capabilities ON A FORK.
 *
 * On mainnet, lifting the trader's flags from 6 (CAN_PLACE_MARKET only) to 63
 * (adds DepositCollateral + WithdrawCollateral, the two bits Ember margin needs)
 * requires Ellipsis's server-side onboarder — see `onboard.ts`. It still reports
 * `gated: true`.
 *
 * On a fork we don't need them. `start-fork.sh` injects a GLOBAL_CONFIG whose
 * authority slots point at `scripts/fork/risk-authority.json`, so we hold the
 * permission authority ourselves and can walk the same three instructions
 * Phoenix would:
 *
 *   create_permission          -> allocate the permission PDA
 *   set_permission             -> grant TRADER_ONBOARDING_PERMISSION (16)
 *   onboard_trader_delegated   -> lift the trader's capability flags to 63
 *
 * The last one carries discriminator [207,170,17,21,53,35,88,151], which is the
 * same instruction `onboard.ts` calls `set_trader_capabilities_delegated` — the
 * Rise SDK just names it differently.
 *
 * Usage:  npx tsx scripts/onboard/fork-grant.ts
 *         SOLANA_RPC_URL=http://127.0.0.1:8899 (default here)
 */
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  signTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  buildCreatePermissionIx,
  buildSetPermissionIx,
  buildOnboardTraderDelegatedIx,
  phoenixInstructionAddresses,
  decodeTrader,
  getPhoenixPermissionAddress,
  TRADER_ONBOARDING_PERMISSION,
} from "@ellipsis-labs/rise";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");

const RPC_URL = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const KEYSTONE_PROGRAM = "E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ";
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";

const CAP_NAMES = [
  "PlaceLimitOrder",
  "PlaceMarketOrder",
  "RiskIncreasingTrade",
  "RiskReducingTrade",
  "DepositCollateral",
  "WithdrawCollateral",
];
const TARGET_FLAGS = 0b111111;
const MARGIN_BITS = (1 << 4) | (1 << 5);

/**
 * The Rise SDK brands its address params (PhoenixProgramAddress, TraderAddress,
 * GlobalTraderIndexHeaderAddress, …) as nominal types. At runtime they are plain
 * base58 addresses; the brands exist so you can't pass the market where the
 * trader goes. We derive these ourselves — PDA derivation and the fork env file
 * — so cast at this one boundary instead of threading brands through.
 */
const brand = <T>(a: unknown): T => a as T;

const enc = new TextEncoder();
const describe = (f: number) =>
  `${f} (0b${f.toString(2).padStart(6, "0")}) — ${CAP_NAMES.filter((_, i) => f & (1 << i)).join(", ") || "none"}`;

/** Read the arena set start-fork.sh cloned, so we pass the same accounts. */
function readForkEnv(): { arenas: string[] } {
  const raw = readFileSync(path.join(REPO, "scripts/fork/phoenix-fork.env"), "utf8");
  const line = raw.split("\n").find((l) => l.startsWith("PHOENIX_CLONE_ACCOUNTS="));
  if (!line) throw new Error("PHOENIX_CLONE_ACCOUNTS missing — run prepare-phoenix-fork.ts");
  const all = line.split("=")[1].replace(/"/g, "").trim().split(/\s+/);
  // The first three are ember state / ember vault / spline; the rest are arenas.
  return { arenas: all.slice(3) };
}

/** Convert a Rise SDK instruction into the kit wire shape. */
function toKitInstruction(ix: any) {
  return {
    programAddress: ix.programAddress,
    accounts: ix.accounts,
    data: ix.data instanceof Uint8Array ? ix.data : Uint8Array.from(ix.data ?? []),
  };
}

async function readTraderFlags(rpc: any, trader: string): Promise<number | null> {
  const info = await rpc.getAccountInfo(address(trader), { encoding: "base64" }).send();
  if (!info.value) return null;
  const raw = Uint8Array.from(Buffer.from(info.value.data[0], "base64"));
  return decodeTrader(raw).state.flags;
}

async function send(rpc: any, payer: any, instructions: any[], label: string) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions.map(toKitInstruction), m),
  );
  const signed = await signTransactionMessageWithSigners(message);
  const wire = getBase64EncodedWireTransaction(signed);
  // Simulate first — the send path swallows program logs, and the logs are the
  // only thing that says WHICH constraint Phoenix rejected.
  try {
    const sim: any = await rpc
      .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true })
      .send();
    if (sim?.value?.err) {
      console.log(`  ⚠️  ${label} simulation err: ${String(JSON.stringify(sim.value.err, (_k,v)=>typeof v==="bigint"?v.toString():v))}`);
      const l = sim.value.logs ?? [];
      console.log("     " + l.slice(-10).join("\n     "));
      return false;
    }
  } catch (e: any) {
    console.log(`  ⚠️  ${label} simulate threw: ${e.message?.slice(0, 200)}`);
  }
  try {
    const sig = await rpc
      .sendTransaction(wire, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" })
      .send();
    console.log(`  ✅ ${label}: ${String(sig).slice(0, 16)}…`);
    // Wait for commitment before the next instruction reads the account. Without
    // this, create_permission -> set_permission fails InvalidAccountData and
    // onboard -> readback reports stale flags, both purely as a race.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const st: any = await rpc.getSignatureStatuses([sig]).send();
      const s0 = st?.value?.[0];
      if (s0 && (s0.confirmationStatus === "confirmed" || s0.confirmationStatus === "finalized")) break;
    }
    return true;
  } catch (e: any) {
    const logs = e?.context?.logs ?? e?.cause?.context?.logs ?? [];
    console.log(`  ⚠️  ${label} failed: ${e.message?.slice(0, 160)}`);
    if (logs.length) console.log("     " + logs.slice(-6).join("\n     "));
    return false;
  }
}

async function main() {
  const rpc = createSolanaRpc(RPC_URL);
  console.log(`RPC ${RPC_URL}`);

  // Fork risk authority = the key start-fork.sh patched into GLOBAL_CONFIG.
  const authority = await createKeyPairSignerFromBytes(
    Uint8Array.from(JSON.parse(readFileSync(path.join(REPO, "scripts/fork/risk-authority.json"), "utf8"))),
  );
  console.log(`fork authority   ${authority.address}`);

  // Sanity: it really is the authority in the on-chain GLOBAL_CONFIG.
  const gc = await rpc.getAccountInfo(address(GLOBAL_CONFIG), { encoding: "base64" }).send();
  if (!gc.value) throw new Error("GLOBAL_CONFIG missing — is the fork running?");
  const gcData = Buffer.from(gc.value.data[0], "base64");
  const authBytes = Buffer.from(getAddressEncoder().encode(authority.address));
  if (gcData.indexOf(authBytes) === -1) {
    throw new Error(
      "the fork's GLOBAL_CONFIG does not carry our authority — start-fork.sh probably " +
        "cloned it from mainnet instead of injecting scripts/fork/global-config.json",
    );
  }
  console.log(`  ✓ authority present in GLOBAL_CONFIG at offset ${gcData.indexOf(authBytes)}`);

  // Vault PDA -> trader authority; trader PDA as Phoenix derives it.
  const [vaultPda] = await getProgramDerivedAddress({
    programAddress: address(KEYSTONE_PROGRAM),
    seeds: [enc.encode("vault")],
  });
  const [traderPda] = await getProgramDerivedAddress({
    programAddress: address(PHOENIX_PROGRAM),
    seeds: [enc.encode("trader"), getAddressEncoder().encode(vaultPda), new Uint8Array([0, 0])],
  });
  console.log(`vault PDA        ${vaultPda}`);
  console.log(`trader PDA       ${traderPda}`);

  const before = await readTraderFlags(rpc, traderPda);
  if (before === null) {
    throw new Error("trader account does not exist — run scripts/fork/e2e.ts first (register_trader)");
  }
  console.log(`\nflags before     ${describe(before)}`);
  if ((before & MARGIN_BITS) === MARGIN_BITS) {
    console.log("\n✅ already granted — nothing to do.");
    return;
  }

  const { arenas } = readForkEnv();
  console.log(`arenas           ${arenas.length}`);

  const permissionPda = await getPhoenixPermissionAddress(
    authority.address,
    authority.address,
    brand(address(PHOENIX_PROGRAM)),
  );
  console.log(`permission PDA   ${permissionPda}`);

  // The builders call getPhoenixInstructionAddresses(params), which wants
  // {programAddress, logAuthorityAddress, globalConfigurationAddress} —
  // phoenixInstructionAddresses() maps the phoenix*-prefixed names onto that.
  const common = phoenixInstructionAddresses({
    phoenixProgramAddress: brand(address(PHOENIX_PROGRAM)),
    logAuthorityAddress: brand(address(LOG_AUTHORITY)),
    globalConfigurationAddress: brand(address(GLOBAL_CONFIG)),
  });

  // 1. Allocate the permission PDA (idempotent — skip if it already exists).
  const permInfo = await rpc.getAccountInfo(permissionPda, { encoding: "base64" }).send();
  if (!permInfo.value) {
    console.log("\ncreate_permission…");
    await send(
      rpc,
      authority,
      [
        buildCreatePermissionIx({
          ...common,
          payer: authority.address,
          permissionPda,
          permissionAuthority: authority.address,
          delegatedKey: authority.address,
        }),
      ],
      "create_permission",
    );
  } else {
    console.log("\npermission PDA already exists — skipping create");
  }

  // 2. Grant TRADER_ONBOARDING_PERMISSION to ourselves.
  console.log("set_permission (TRADER_ONBOARDING_PERMISSION)…");
  await send(
    rpc,
    authority,
    [
      buildSetPermissionIx({
        ...common,
        permissionPda,
        permissionAuthority: authority.address,
        delegatedKey: authority.address,
        permission: TRADER_ONBOARDING_PERMISSION,
        expiresAtTimestamp: 4102444800n, // 2100-01-01; 0 reads as already-expired
        allowedSignerActions: 255n,
      }),
    ],
    "set_permission",
  );

  // 3. Lift the trader's capability flags.
  console.log("onboard_trader_delegated (flags -> 63)…");
  await send(
    rpc,
    authority,
    [
      buildOnboardTraderDelegatedIx({
        ...common,
        authority: brand(authority.address),
        permissionAccount: permissionPda,
        traderAccount: brand(traderPda),
        globalTraderIndex: brand([address(arenas[0])]),
        activeTraderBuffer: brand(arenas.slice(1).map((a) => address(a))),
      }),
    ],
    "onboard_trader_delegated",
  );

  let after = await readTraderFlags(rpc, traderPda);
  for (let i = 0; i < 10 && (after === null || (after & MARGIN_BITS) !== MARGIN_BITS); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    after = await readTraderFlags(rpc, traderPda);
  }
  console.log(`\nflags after      ${after === null ? "MISSING" : describe(after)}`);
  if (after !== null && (after & MARGIN_BITS) === MARGIN_BITS) {
    console.log("\n✅ DepositCollateral + WithdrawCollateral live — open_position can post margin.");
  } else {
    console.log("\n❌ margin bits still off — the hedge cannot be opened yet.");
    process.exit(1);
  }
  if (after === TARGET_FLAGS) console.log("   (full 63)");
}

main().catch((e) => {
  console.error(`\n❌ ${e.message ?? e}`);
  process.exit(1);
});
