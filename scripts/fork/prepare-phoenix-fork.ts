#!/usr/bin/env npx tsx
/**
 * Prepare the Phoenix half of the mainnet fork.
 *
 * This closes the three items that sat as a TODO at the bottom of
 * `start-fork.sh` and blocked the entire Tier-B (perp) leg from ever being
 * exercised:
 *
 *   1. Ember state / Ember vault / SOL-PERP spline PDAs  — derived
 *   2. Arena slices (`global_trader_index[] ++ active_trader_buffer[]`) — listed
 *   3. Capability self-grant — GLOBAL_CONFIG's risk authority repointed at a
 *      local keypair we hold, so the fork can call
 *      `set_trader_capabilities_delegated` itself and lift the vault trader's
 *      flags 6 -> 63 (CAN_DEPOSIT | CAN_WITHDRAW are the two that matter).
 *
 * (1) and (2) need no new code — `scripts/lib/phoenix.ts` already resolves them
 * from Phoenix's REST snapshot. They just were never fed to the validator.
 *
 * (3) is the real work, and the reason the perp leg can be tested locally at
 * all: on mainnet those bits come from Ellipsis's server-side grant, which
 * still reports `gated: true`. On a fork we own the authority instead.
 *
 * Writes:
 *   scripts/fork/risk-authority.json  fixed keypair, reused across runs
 *   scripts/fork/global-config.json   patched GLOBAL_CONFIG --account fixture
 *   scripts/fork/phoenix-fork.env     addresses for start-fork.sh to source
 *
 * Usage:  npx tsx scripts/fork/prepare-phoenix-fork.ts
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";
import { loadPhoenixConfig } from "../lib/phoenix.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";

const PUBKEY_LEN = 32;

interface AccountFixture {
  pubkey: string;
  account: {
    lamports: number;
    data: [string, "base64"];
    owner: string;
    executable: boolean;
    rentEpoch: number;
    space: number;
  };
}

async function fetchAccount(pubkey: string) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [pubkey, { encoding: "base64" }],
    }),
  });
  if (!res.ok) throw new Error(`getAccountInfo ${pubkey} -> HTTP ${res.status}`);
  const json = (await res.json()) as any;
  const value = json?.result?.value;
  if (!value) throw new Error(`account ${pubkey} not found on ${RPC}`);
  return {
    lamports: value.lamports as number,
    owner: value.owner as string,
    executable: value.executable as boolean,
    rentEpoch: 0,
    data: Buffer.from(value.data[0], "base64"),
  };
}

/** Every offset at which `needle` appears in `haystack`. */
function findAll(haystack: Buffer, needle: Buffer): number[] {
  const out: number[] = [];
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = haystack.indexOf(needle, i + 1);
  }
  return out;
}

/** Load a persisted keypair, or generate and persist one. */
function loadOrCreateKeypair(file: string): Keypair {
  if (existsSync(file)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
  }
  const kp = Keypair.generate();
  writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}


// ── Offline resolution ────────────────────────────────────────────────────────
// Phoenix's REST snapshot is the nice path, but it is a third-party dependency
// that has already taken the fork down once (DNS SERVFAIL on
// perp-api.phoenix.trade). Nothing it returns is actually exclusive to it:
//   - ember state / ember vault / spline are pure PDA derivations
//   - the arena headers live in GLOBAL_CONFIG, which we fetch over plain RPC
// So fall back rather than fail. Offsets verified against the live account
// 2026-08-13 and cross-checked against the SDK's decodeGlobalConfiguration.
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const EMBER_PROGRAM = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
const SOL_PERP_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const GLOBAL_CONFIG_ADDR = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
const OFF_GLOBAL_TRADER_INDEX = 392;
const OFF_ACTIVE_TRADER_BUFFER = 424;

/** Seeds must match phoenix_cpi::{ember_state_pda, ember_vault_pda, spline_pda}. */
function deriveOffline(gcData: Buffer) {
  const phoenix = new PublicKey(PHOENIX_PROGRAM);
  const ember = new PublicKey(EMBER_PROGRAM);
  const market = new PublicKey(SOL_PERP_MARKET);
  const [emberState] = PublicKey.findProgramAddressSync(
    [phoenix.toBuffer(), Buffer.from("state")], ember);
  const [emberVault] = PublicKey.findProgramAddressSync(
    [phoenix.toBuffer(), Buffer.from("vault")], ember);
  const [spline] = PublicKey.findProgramAddressSync(
    [Buffer.from("spline"), market.toBuffer()], phoenix);
  const arenaAt = (off: number) => new PublicKey(gcData.subarray(off, off + PUBKEY_LEN));
  return {
    globalConfig: GLOBAL_CONFIG_ADDR,
    emberState: emberState.toBase58(),
    emberVault: emberVault.toBase58(),
    splineCollection: spline.toBase58(),
    arenaAccounts: [arenaAt(OFF_GLOBAL_TRADER_INDEX), arenaAt(OFF_ACTIVE_TRADER_BUFFER)],
  };
}

async function main() {
  // ── 1 + 2. Arenas, Ember PDAs, spline ───────────────────────────────────────
  const gc = await fetchAccount(GLOBAL_CONFIG_ADDR);
  console.log(`GLOBAL_CONFIG ${GLOBAL_CONFIG_ADDR}: ${gc.data.length} bytes, owner ${gc.owner}`);

  let cfg: {
    globalConfig: string; emberState: string; emberVault: string;
    splineCollection: string; arenaAccounts: PublicKey[];
  };
  try {
    cfg = await loadPhoenixConfig(true);
    console.log(`phoenix snapshot: ${cfg.arenaAccounts.length} arena accounts`);
  } catch (e: any) {
    cfg = deriveOffline(gc.data);
    console.log(
      `phoenix snapshot unavailable (${e.message?.slice(0, 60)}) — resolved offline ` +
        `from GLOBAL_CONFIG + PDA derivation: ${cfg.arenaAccounts.length} arena accounts`,
    );
  }

  // ── 3. Capability self-grant ────────────────────────────────────────────────

  const riskAuthorityPath = path.join(__dirname, "risk-authority.json");
  const localAuthority = loadOrCreateKeypair(riskAuthorityPath);

  // Locate the authority fields by SEARCHING for the pubkey currently on-chain
  // rather than trusting a hardcoded offset. This matters more than it looks:
  // the authority occupies THREE consecutive 32-byte slots (72 / 104 / 136 as
  // of 2026-08-10), so a note that says "risk_authority @ 72" is describing one
  // of three. Patching only that one would leave the grant failing against
  // whichever slot `set_trader_capabilities_delegated` actually reads, and the
  // failure would look like a CPI error rather than a bad fixture.
  //
  // Searching also fails loudly if Phoenix reorders the struct, instead of
  // silently corrupting 32 bytes of some unrelated field.
  // GLOBAL_CONFIG carries a `currentAuthorities` struct with several distinct
  // roles. Decoded from the live account (Rise SDK `decodeGlobalConfiguration`):
  //
  //   rootAuthority    GPgADQrh…   <- trader onboarding checks THIS one
  //   riskAuthority    8wTcJdg4…
  //   marketAuthority  8wTcJdg4…   (same pubkey as risk)
  //   oracleAuthority  8wTcJdg4…   (same pubkey as risk)
  //
  // Patching only the risk pubkey covers three slots and still leaves
  // `onboard_trader_delegated` failing with `IncorrectAuthority` at the
  // global-config account — which is exactly what happened on the first attempt.
  // Root has to be patched too, and it holds a DIFFERENT pubkey, so a single
  // search can't find it.
  const AUTHORITIES: Array<[string, string]> = [
    ["rootAuthority", process.env.PHOENIX_ROOT_AUTHORITY ?? "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm"],
    ["risk/market/oracle", process.env.PHOENIX_RISK_AUTHORITY ?? "8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR"],
  ];

  const patched = Buffer.from(gc.data);
  const allOffsets: number[] = [];
  for (const [role, pk] of AUTHORITIES) {
    const needle = new PublicKey(pk).toBuffer();
    const offsets = findAll(gc.data, needle);
    if (offsets.length === 0) {
      throw new Error(
        `${role} authority ${pk} not found in GLOBAL_CONFIG. Phoenix has rotated it ` +
          `or changed the layout — re-decode the live account before trusting this fixture.`,
      );
    }
    for (const off of offsets) localAuthority.publicKey.toBuffer().copy(patched, off);
    allOffsets.push(...offsets);
    console.log(`  ${role.padEnd(20)} ${offsets.length} slot(s) [${offsets.join(", ")}]`);
  }
  allOffsets.sort((a, b) => a - b);
  console.log(`patched ${allOffsets.length} authority slot(s) -> ${localAuthority.publicKey.toBase58()}`);

  // Re-verify the patch round-trips: the local key must now appear at exactly
  // the offsets we wrote, and every original authority must be gone.
  const check = findAll(patched, localAuthority.publicKey.toBuffer());
  if (check.join(",") !== allOffsets.join(",")) {
    throw new Error(`patch verification failed: wrote ${allOffsets} but read back ${check}`);
  }
  for (const [role, pk] of AUTHORITIES) {
    if (findAll(patched, new PublicKey(pk).toBuffer()).length !== 0) {
      throw new Error(`patch verification failed: ${role} authority is still present`);
    }
  }
  if (patched.length !== gc.data.length) {
    throw new Error("patch verification failed: account length changed");
  }

  // ── 4. Cluster-restart guard ────────────────────────────────────────────────
  // GLOBAL_CONFIG records the cluster's LastRestartSlot, and Phoenix compares it
  // with `sol_get_last_restart_slot` on every load: a mismatch reads as "the
  // cluster restarted since the exchange was configured" and fails with "Global
  // configuration must be active". A local validator has never restarted, so it
  // reports 0 and every fork fails the check — byte-identical config included.
  // Found by disassembly, 2026-10-10: the stored value sits at offset 1096 and
  // the guard is enabled by bit 2 of the byte at 508.
  //
  // Located by VALUE, like the authorities, so a layout change fails loudly.
  const restartSysvar = await fetchAccount("SysvarLastRestartS1ot1111111111111111111111");
  const mainnetRestart = restartSysvar.data.readBigUInt64LE(0);
  const needle = Buffer.alloc(8);
  needle.writeBigUInt64LE(mainnetRestart);
  const restartOffsets = findAll(patched, needle).filter((o) => o % 8 === 0);
  if (restartOffsets.length !== 1) {
    throw new Error(
      `expected LastRestartSlot ${mainnetRestart} exactly once in GLOBAL_CONFIG, found ` +
        `${restartOffsets.length} [${restartOffsets.join(", ")}] — re-check the restart guard before trusting this fixture`,
    );
  }
  patched.writeBigUInt64LE(0n, restartOffsets[0]);
  console.log(`  restart guard        slot ${mainnetRestart} @ ${restartOffsets[0]} -> 0 (local validator)`);

  const fixture: AccountFixture = {
    pubkey: cfg.globalConfig,
    account: {
      lamports: gc.lamports,
      data: [patched.toString("base64"), "base64"],
      owner: gc.owner,
      executable: gc.executable,
      rentEpoch: 0,
      space: patched.length,
    },
  };
  writeFileSync(path.join(__dirname, "global-config.json"), JSON.stringify(fixture, null, 2));

  // ── Emit the address set for start-fork.sh ──────────────────────────────────
  // GLOBAL_CONFIG is deliberately NOT in CLONE_ACCOUNTS — it is injected via
  // --account from the patched fixture instead. Cloning it would silently
  // restore the mainnet authority and undo the self-grant.
  const cloneAccounts = [
    cfg.emberState,
    cfg.emberVault,
    cfg.splineCollection,
    ...cfg.arenaAccounts.map((a) => a.toBase58()),
  ];

  const env = [
    "# Generated by scripts/fork/prepare-phoenix-fork.ts — do not edit by hand.",
    `PHOENIX_EMBER_STATE=${cfg.emberState}`,
    `PHOENIX_EMBER_VAULT=${cfg.emberVault}`,
    `PHOENIX_SPLINE=${cfg.splineCollection}`,
    `PHOENIX_ARENA_COUNT=${cfg.arenaAccounts.length}`,
    `PHOENIX_LOCAL_RISK_AUTHORITY=${localAuthority.publicKey.toBase58()}`,
    `PHOENIX_CLONE_ACCOUNTS="${cloneAccounts.join(" ")}"`,
    "",
  ].join("\n");
  writeFileSync(path.join(__dirname, "phoenix-fork.env"), env);

  console.log(`\nember state:  ${cfg.emberState}`);
  console.log(`ember vault:  ${cfg.emberVault}`);
  console.log(`spline:       ${cfg.splineCollection}`);
  console.log(`arenas:       ${cfg.arenaAccounts.length}`);
  console.log(`\nwrote global-config.json (patched), phoenix-fork.env, risk-authority.json`);
  console.log(`fork risk authority: ${localAuthority.publicKey.toBase58()}`);
  console.log(`\nNext: scripts/fork/start-fork.sh`);
}

main().catch((e) => {
  console.error(`prepare-phoenix-fork failed: ${e.message}`);
  process.exit(1);
});
