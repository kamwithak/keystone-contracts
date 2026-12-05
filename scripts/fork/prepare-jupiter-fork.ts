#!/usr/bin/env npx tsx
/**
 * Prepare the Jupiter half of the mainnet fork — the spot leg.
 *
 * `open_position` buys the jitoSOL spot leg through Jupiter V6, and that CPI has
 * never executed anywhere. The fork clones the Jupiter *program* but none of the
 * AMM pools it routes through, so any real route fails on missing accounts.
 *
 * Direction: USDC -> jitoSOL by default (the OPEN leg), or `--sell` for the
 * jitoSOL -> USDC route that `close_position` and `reduce_position` need. The
 * sell route lands in jupiter-route-sell.json so both can coexist on one fork.
 *
 * This fetches a live route with the VAULT PDA as the user (it
 * comes back marked `isSigner`, which is what `invoke_signed` needs), then emits
 * every account the route touches so the validator can clone them.
 *
 * Note the endpoint: `quote-api.jup.ag/v6` is DEAD (connection refused as of
 * 2026-08-13) even though `jupiter_swap.rs` still documents it. The live one is
 * `lite-api.jup.ag/swap/v1`.
 *
 * Writes:
 *   scripts/fork/jupiter-route.json   instruction data + account metas
 *   scripts/fork/jupiter-fork.env     JUPITER_CLONE_ACCOUNTS for start-fork.sh
 *
 * Usage:  npx tsx scripts/fork/prepare-jupiter-fork.ts [--amount 10000000]
 */
import { writeFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";
const JUP = process.env.JUPITER_API ?? "https://lite-api.jup.ag/swap/v1";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JITOSOL = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
const VAULT_PDA = "Ata7VpaQ448tUDLvwwPp3gxYwhcWCyGGokdwT45xZsNw";
const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

const SELL = process.argv.includes("--sell");
const IN_MINT = SELL ? JITOSOL : USDC;
const OUT_MINT = SELL ? USDC : JITOSOL;
const OUT_FILE = SELL ? "jupiter-route-sell.json" : "jupiter-route.json";
// Separate env files so the buy and sell clone sets can both reach the fork.
const ENV_FILE = SELL ? "jupiter-fork-sell.env" : "jupiter-fork.env";

const amountArg = process.argv.indexOf("--amount");
const AMOUNT = amountArg > -1 ? process.argv[amountArg + 1] : (process.env.JUPITER_FORK_AMOUNT ?? "10000000"); // 10 USDC
const SLIPPAGE_BPS = 100;

/** Accounts that live only on the fork — cloning them would clobber local state. */
const LOCAL_ONLY = new Set([VAULT_PDA]);

/** Programs the fork already has: SPL builtins plus what start-fork.sh clones. */
const ALREADY_PRESENT = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "11111111111111111111111111111111",
  JUPITER_V6,
]);

async function rpcCall(method: string, params: any[]) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method} -> HTTP ${res.status}`);
  return ((await res.json()) as any)?.result;
}

async function main() {
  console.log(`Jupiter API ${JUP}`);
  const quoteUrl =
    `${JUP}/quote?inputMint=${IN_MINT}&outputMint=${OUT_MINT}` +
    `&amount=${AMOUNT}&slippageBps=${SLIPPAGE_BPS}&onlyDirectRoutes=true` +
    (process.env.JUPITER_DEXES ? `&dexes=${encodeURIComponent(process.env.JUPITER_DEXES)}` : "");
  const quoteRes = await fetch(quoteUrl);
  if (!quoteRes.ok) throw new Error(`quote -> HTTP ${quoteRes.status}`);
  const quote = (await quoteRes.json()) as any;
  if (quote.error) throw new Error(`quote: ${quote.error}`);

  const hops = quote.routePlan ?? [];
  console.log(`quote: ${AMOUNT} ${SELL ? "jitoSOL" : "USDC"} -> ${quote.outAmount} ${SELL ? "USDC" : "jitoSOL"} via ${hops.length} hop(s)`);
  for (const h of hops) console.log(`  ${h.swapInfo?.label}`);
  // onlyDirectRoutes keeps the account set small enough to clone comfortably and
  // keeps the fork's execution close to what was quoted.

  const ixRes = await fetch(`${JUP}/swap-instructions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userPublicKey: VAULT_PDA,
      wrapAndUnwrapSol: false,
      // Shared accounts add a Jupiter-owned intermediate token account that
      // exists on neither mainnet nor the fork, and would need its setup
      // instructions run first. A direct route does not need the indirection.
      useSharedAccounts: false,
      skipUserAccountsRpcCalls: true,
      quoteResponse: quote,
    }),
  });
  if (!ixRes.ok) throw new Error(`swap-instructions -> HTTP ${ixRes.status}`);
  const built = (await ixRes.json()) as any;
  if (built.error) throw new Error(`swap-instructions: ${built.error}`);

  const swapIx = built.swapInstruction;
  if (!swapIx) throw new Error("no swapInstruction in response");
  if (swapIx.programId !== JUPITER_V6) {
    throw new Error(`route targets ${swapIx.programId}, not Jupiter V6`);
  }

  const accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }> =
    swapIx.accounts;
  console.log(`\nswap instruction: ${accounts.length} accounts, ${swapIx.data.length} b64 chars`);

  const signers = accounts.filter((a) => a.isSigner).map((a) => a.pubkey);
  if (!signers.includes(VAULT_PDA)) {
    throw new Error(
      `the vault PDA is not a signer on this route (signers: ${signers.join(", ")}). ` +
        `The program signs via invoke_signed, so the route must expect it to.`,
    );
  }
  if (signers.length !== 1) {
    throw new Error(
      `route expects ${signers.length} signers (${signers.join(", ")}) — the program can ` +
        `only sign for the vault PDA, so anything else would fail the CPI.`,
    );
  }
  console.log(`  ✓ single signer, and it is the vault PDA`);

  // Which of these actually exist on mainnet? Anything that does gets cloned;
  // anything that doesn't is created locally (our ATAs) or is a fork-only PDA.
  const unique = [...new Set(accounts.map((a) => a.pubkey))].filter((p) => !LOCAL_ONLY.has(p));
  // getMultipleAccounts returns { context, value: [...] } — index `value`, not
  // the wrapper, or every account reads as missing (including the Token program).
  // Chunked because the RPC caps the batch at 100.
  const toClone: string[] = [];
  const programs: string[] = [];
  const missing: string[] = [];
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const res = await rpcCall("getMultipleAccounts", [batch, { encoding: "base64" }]);
    const value = res?.value ?? [];
    batch.forEach((pk, j) => {
      const info = value[j];
      if (!info) missing.push(pk);
      // Executables must NOT go in --clone: that copies the program account
      // without its programdata, and every call then dies "Program is not
      // deployed". Worse, it clobbers builtins — cloning Tokenkeg this way broke
      // every SPL transfer on the fork. They need --clone-upgradeable-program,
      // and the builtins are present already.
      else if (info.executable) {
        // Builtins and programs start-fork.sh already clones need nothing.
        if (!ALREADY_PRESENT.has(pk)) programs.push(pk);
      }
      else toClone.push(pk);
    });
  }

  console.log(`  ${toClone.length} data accounts to clone, ${programs.length} programs, ${missing.length} absent`);
  if (programs.length) console.log(`  programs (NOT --clone): ${programs.join(", ")}`);
  if (missing.length) {
    console.log(`  not on mainnet — must exist locally before the swap:`);
    for (const m of missing) console.log(`    ${m}`);
  }

  // Address lookup tables. The full open_position transaction carries ~50
  // accounts and does NOT fit a legacy transaction (measured: 1382 > 1232), so
  // the spot leg REQUIRES a v0 transaction with these ALTs. That is a real
  // constraint on the keeper, not a quirk of this harness.
  const alts: string[] = built.addressLookupTableAddresses ?? [];
  console.log(`  address lookup tables: ${alts.length}`);

  // An ALT's entries are only usable once `last_extended_slot < current_slot`.
  // Cloned from mainnet that field reads ~3.05e8 against a fork at ~1e2, so the
  // runtime treats every entry as added in the future and the transaction dies
  // with "address table lookup uses an invalid index". Same shape as the Kamino
  // reserve's last_update.slot. Rewind it to 0 and inject via --account.
  // Layout: [0..4) discriminator, [4..12) deactivation_slot,
  //         [12..20) last_extended_slot, [20] last_extended_slot_start_index.
  const OFF_LAST_EXTENDED_SLOT = 12;
  const altFixtures: string[] = [];
  for (const alt of alts) {
    const info = (await rpcCall("getAccountInfo", [alt, { encoding: "base64" }]))?.value;
    if (!info) { console.log(`  ⚠️  ALT ${alt} not found on mainnet`); continue; }
    const data = Buffer.from(info.data[0], "base64");
    const slot = data.readBigUInt64LE(OFF_LAST_EXTENDED_SLOT);
    if (slot < 1_000_000n || slot > 2_000_000_000n) {
      throw new Error(`ALT ${alt} last_extended_slot reads ${slot} — layout changed?`);
    }
    data.writeBigUInt64LE(0n, OFF_LAST_EXTENDED_SLOT);
    const file = `alt-${alt}.json`;
    writeFileSync(path.join(__dirname, file), JSON.stringify({
      pubkey: alt,
      account: {
        lamports: info.lamports, data: [data.toString("base64"), "base64"],
        owner: info.owner, executable: false, rentEpoch: 0, space: data.length,
      },
    }, null, 2));
    altFixtures.push(`${alt}:${file}`);
    console.log(`    ${alt} last_extended_slot ${slot} -> 0 (${(data.length - 56) / 32} entries)`);
  }

  writeFileSync(
    path.join(__dirname, OUT_FILE),
    JSON.stringify(
      {
        generatedFor: { inputMint: IN_MINT, outputMint: OUT_MINT, amount: AMOUNT, user: VAULT_PDA },
        quotedOutAmount: quote.outAmount,
        otherAmountThreshold: quote.otherAmountThreshold,
        data: swapIx.data,
        accounts,
        addressLookupTableAddresses: alts,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(__dirname, ENV_FILE),
    [
      "# Generated by scripts/fork/prepare-jupiter-fork.ts — do not edit by hand.",
      `JUPITER_ROUTE_HOPS=${hops.length}`,
      `JUPITER_OUT_AMOUNT=${quote.outAmount}`,
      `JUPITER_MIN_OUT=${quote.otherAmountThreshold}`,
      `JUPITER_CLONE_ACCOUNTS="${toClone.join(" ")}"`,
      `JUPITER_ALT_FIXTURES="${altFixtures.join(" ")}"`,
      `JUPITER_CLONE_PROGRAMS="${programs.join(" ")}"`,
      `JUPITER_ALTS="${alts.join(" ")}"`,
      "",
    ].join("\n"),
  );

  console.log(`\nwrote ${OUT_FILE} + ${ENV_FILE}`);
  console.log(`quoted out: ${quote.outAmount} · min out: ${quote.otherAmountThreshold}`);
  console.log(`\nThe route is priced against mainnet state at fetch time, and the AMM`);
  console.log(`accounts are cloned at that same state, so the fork should fill at the`);
  console.log(`quote. Re-run this if the fork is rebooted much later.`);
}

main().catch((e) => {
  console.error(`prepare-jupiter-fork failed: ${e.message}`);
  process.exit(1);
});
