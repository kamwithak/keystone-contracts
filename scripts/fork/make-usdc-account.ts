#!/usr/bin/env npx tsx
/**
 * Build a pre-funded REAL-USDC token account for the fork, injected via
 * `solana-test-validator --account <ata> <file>`. Ember wraps real USDC into
 * PhUsd, so the hedge path needs the vault/user to hold the real USDC mint
 * (which has no local mint authority — hence this injection).
 *
 * Writes:
 *   scripts/fork/admin.json      (fixed keypair, reused across runs)
 *   scripts/fork/user-usdc.json  (admin's real-USDC ATA, 5,000 USDC)
 * Prints the ATA address for the --account flag.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { AccountLayout, ACCOUNT_SIZE, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const AMOUNT = 1_000_000_000_000n; // 1,000,000 USDC (6dp)
// Sized to the harness's deposit cap, not to one test. Every user the
// integration suite creates is funded by transfer OUT of this account
// (real USDC has no local mint authority), so a small balance silently
// drains partway through a run and later tests fail on "insufficient
// funds" rather than on anything they were written to check.

const adminPath = path.join(__dirname, "admin.json");
let admin: Keypair;
if (existsSync(adminPath)) {
  admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath, "utf8"))));
} else {
  admin = Keypair.generate();
  writeFileSync(adminPath, JSON.stringify(Array.from(admin.secretKey)));
}

const ata = getAssociatedTokenAddressSync(REAL_USDC, admin.publicKey);
const data = Buffer.alloc(ACCOUNT_SIZE);
AccountLayout.encode(
  {
    mint: REAL_USDC,
    owner: admin.publicKey,
    amount: AMOUNT,
    delegateOption: 0,
    delegate: PublicKey.default,
    state: 1, // Initialized
    isNativeOption: 0,
    isNative: 0n,
    delegatedAmount: 0n,
    closeAuthorityOption: 0,
    closeAuthority: PublicKey.default,
  },
  data,
);

const acct = {
  pubkey: ata.toBase58(),
  account: {
    lamports: 2_039_280,
    data: [data.toString("base64"), "base64"],
    owner: TOKEN_PROGRAM_ID.toBase58(),
    executable: false,
    rentEpoch: 0,
    space: ACCOUNT_SIZE,
  },
};
writeFileSync(path.join(__dirname, "user-usdc.json"), JSON.stringify(acct, null, 2));

console.log("admin:     ", admin.publicKey.toBase58());
console.log("USDC ATA:  ", ata.toBase58(), `(${AMOUNT / 1_000_000n} USDC)`);
console.log("wrote:      scripts/fork/admin.json, scripts/fork/user-usdc.json");
