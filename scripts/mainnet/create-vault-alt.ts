#!/usr/bin/env npx tsx
/**
 * Create — or top up — the vault's address lookup table.
 *
 * Why it exists is in `scripts/lib/vault-alt.ts`. In short: without it the
 * one-transaction hedge open does not fit on every Jupiter route.
 *
 * Idempotent. With VAULT_LOOKUP_TABLE set it only appends what the table is
 * missing, which is the job to re-run whenever Phoenix adds an arena account —
 * the keeper names any missing account at startup.
 *
 *   npx tsx scripts/mainnet/create-vault-alt.ts                      # create
 *   VAULT_LOOKUP_TABLE=<addr> npx tsx scripts/mainnet/create-vault-alt.ts   # top up
 *
 * Env:
 *   SOLANA_RPC_URL / SOLANA_NETWORK   cluster
 *   WALLET_PATH                      payer AND table authority (the admin key)
 *   DRY_RUN=1                        list the accounts, send nothing
 *   CONFIRM=1                        required on mainnet
 *
 * The table holds addresses only; it grants nothing. Its authority can append
 * to it or close it, so it belongs to the admin, not the hot keeper key.
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  AddressLookupTableProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { getNetworkConfig, loadWallet } from "../config";
import { fetchVaultView } from "../lib/vault.js";
import { loadPhoenixConfig } from "../lib/phoenix.js";
import { kaminoConfigFrom, loadRawNetworkConfig } from "../lib/kamino.js";
import { loadVaultLookupTable, missingFromTable, vaultStaticAccounts } from "../lib/vault-alt.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const idl = JSON.parse(readFileSync(path.join(__dirname, "../../target/idl/keystone_finance.json"), "utf8"));
const DRY_RUN = process.env.DRY_RUN === "1";
/** Addresses per extend instruction — keeps each transaction well under the size limit. */
const CHUNK = 20;

async function main(): Promise<void> {
  const cfg = getNetworkConfig();
  const conn = cfg.connection;
  const authority = loadWallet(cfg.network);
  const programId = new PublicKey(idl.address);
  const program = new Program(idl as anchor.Idl, new anchor.AnchorProvider(conn, new anchor.Wallet(authority), {
    commitment: "confirmed",
  }));

  const vault = await fetchVaultView(program, programId);
  const phoenix = await loadPhoenixConfig().catch((e) => {
    console.warn(`Phoenix config unavailable (${e.message}) — table will lack the venue accounts`);
    return undefined;
  });
  const wanted = vaultStaticAccounts({
    vault,
    vaultUsdcAta: getAssociatedTokenAddressSync(vault.usdcMint, vault.address, true),
    vaultJitosolAta: getAssociatedTokenAddressSync(vault.jitosolMint, vault.address, true),
    phoenix,
    kamino: kaminoConfigFrom(loadRawNetworkConfig(cfg.network)),
  });

  let table: PublicKey;
  let toAdd: PublicKey[];
  const existing = process.env.VAULT_LOOKUP_TABLE;
  if (existing) {
    const t = await loadVaultLookupTable(conn, existing);
    table = t.key;
    toAdd = missingFromTable(t, wanted);
    console.log(`table ${table.toBase58()}: holds ${t.state.addresses.length}, missing ${toAdd.length}`);
  } else {
    table = PublicKey.default;
    toAdd = wanted;
    console.log(`no VAULT_LOOKUP_TABLE — will create one holding ${wanted.length} accounts`);
  }
  for (const k of toAdd) console.log(`  + ${k.toBase58()}`);

  if (DRY_RUN || toAdd.length === 0) {
    console.log(DRY_RUN ? "\nDRY_RUN — nothing sent." : "\nNothing to add.");
    return;
  }
  if (cfg.network === "mainnet" && process.env.CONFIRM !== "1") {
    throw new Error("refusing to write on mainnet without CONFIRM=1 — re-read the list above first");
  }

  const send = async (ixs: anchor.web3.TransactionInstruction[]) => {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(
      new TransactionMessage({ payerKey: authority.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(),
    );
    tx.sign([authority]);
    const sig = await conn.sendTransaction(tx);
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    return sig;
  };

  if (!existing) {
    const [ix, address] = AddressLookupTableProgram.createLookupTable({
      authority: authority.publicKey,
      payer: authority.publicKey,
      recentSlot: await conn.getSlot("finalized"),
    });
    console.log(`\ncreate ${address.toBase58()}  ${await send([ix])}`);
    table = address;
  }
  for (let i = 0; i < toAdd.length; i += CHUNK) {
    const ix = AddressLookupTableProgram.extendLookupTable({
      lookupTable: table,
      authority: authority.publicKey,
      payer: authority.publicKey,
      addresses: toAdd.slice(i, i + CHUNK),
    });
    console.log(`extend +${Math.min(CHUNK, toAdd.length - i)}  ${await send([ix])}`);
  }

  console.log(`\nVAULT_LOOKUP_TABLE=${table.toBase58()}`);
  console.log("Set that on the keeper. New entries are usable from the next slot.");
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
