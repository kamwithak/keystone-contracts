#!/usr/bin/env npx tsx
/**
 * Discover the Phoenix trader account's position-map layout, empirically.
 *
 * WHY THIS EXISTS. `phoenix_cpi.rs` decodes only two of the ten words in a
 * posmap entry: `asset_id` at +0 and `base_lots` at +8. The stride is 40 bytes,
 * so 24 bytes per entry are unread — and somewhere in them is the entry
 * price / cumulative funding that a Normal-mode `attest_nav` needs to mark the
 * short to market. Guessing an offset here would be the same class of mistake
 * that made the mainnet Pyth reader fail silently for months, so this probe
 * measures instead: snapshot the account with no position, snapshot it with a
 * live fill, and diff word by word.
 *
 * Usage:
 *   npx tsx scripts/fork/trader-layout-probe.ts snap flat
 *   SKIP_CLOSE=1 npx tsx scripts/fork/perp-roundtrip.ts
 *   npx tsx scripts/fork/trader-layout-probe.ts snap open
 *   npx tsx scripts/fork/trader-layout-probe.ts diff flat open
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const KEYSTONE = new PublicKey("E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ");

// Mirrors phoenix_cpi.rs:493-495.
const QUOTE_COLLATERAL_OFFSET = 88;
const POSMAP_ENTRIES_OFFSET = 240;
const POSMAP_STRIDE = 40;
const CAPACITY_OFFSET = 232;

function traderPda(): PublicKey {
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], KEYSTONE);
  const [trader] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), vault.toBuffer(), Buffer.from([0, 0])], PHOENIX_PROGRAM);
  return trader;
}

const snapPath = (tag: string) => path.join(__dirname, `trader-snap-${tag}.bin`);

async function snap(tag: string) {
  const conn = new Connection(RPC, "confirmed");
  const trader = traderPda();
  const info = await conn.getAccountInfo(trader);
  if (!info) throw new Error(`trader ${trader.toBase58()} does not exist — run e2e.ts first`);
  writeFileSync(snapPath(tag), info.data);
  const cap = info.data.readBigUInt64LE(CAPACITY_OFFSET);
  console.log(`trader   ${trader.toBase58()}`);
  console.log(`bytes    ${info.data.length}  capacity ${cap}`);
  console.log(`collat   ${info.data.readBigInt64LE(QUOTE_COLLATERAL_OFFSET)} (offset ${QUOTE_COLLATERAL_OFFSET})`);
  // Show every occupied posmap entry, word by word.
  for (let i = 0n; i < cap; i++) {
    const base = POSMAP_ENTRIES_OFFSET + Number(i) * POSMAP_STRIDE;
    if (base + POSMAP_STRIDE > info.data.length) break;
    const words: bigint[] = [];
    for (let w = 0; w < POSMAP_STRIDE / 8; w++) words.push(info.data.readBigInt64LE(base + w * 8));
    if (words.every((x) => x === 0n)) continue;
    console.log(`entry[${i}] @${base}: ` + words.map((x, w) => `+${w * 8}=${x}`).join("  "));
  }
  console.log(`\nwrote ${snapPath(tag)}`);
}

function diff(a: string, b: string) {
  for (const t of [a, b]) {
    if (!existsSync(snapPath(t))) throw new Error(`no snapshot "${t}" — run: snap ${t}`);
  }
  const A = readFileSync(snapPath(a)), B = readFileSync(snapPath(b));
  if (A.length !== B.length) console.log(`⚠️  length changed ${A.length} -> ${B.length}`);
  const n = Math.min(A.length, B.length);

  console.log(`\nWords that changed between "${a}" and "${b}" (i64 LE):\n`);
  for (let off = 0; off + 8 <= n; off += 8) {
    const x = A.readBigInt64LE(off), y = B.readBigInt64LE(off);
    if (x === y) continue;
    let where = `offset ${off}`;
    if (off === QUOTE_COLLATERAL_OFFSET) where += "  <- QUOTE_COLLATERAL (known)";
    else if (off >= POSMAP_ENTRIES_OFFSET) {
      const idx = Math.floor((off - POSMAP_ENTRIES_OFFSET) / POSMAP_STRIDE);
      const within = (off - POSMAP_ENTRIES_OFFSET) % POSMAP_STRIDE;
      const known = within === 0 ? " <- asset_id (known)" : within === 8 ? " <- base_lots (known)" : " <- UNDECODED";
      where += `  entry[${idx}] +${within}${known}`;
    } else where += "  header";
    console.log(`  ${where}\n      ${x}  ->  ${y}   (delta ${y - x})`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "snap") await snap(rest[0] ?? "snap");
else if (cmd === "diff") diff(rest[0] ?? "flat", rest[1] ?? "open");
else { console.error("usage: trader-layout-probe.ts snap <tag> | diff <a> <b>"); process.exit(2); }
