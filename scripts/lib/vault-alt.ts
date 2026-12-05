/**
 * The vault's own address lookup table.
 *
 * `open_position` carries the Jupiter route, the Ember margin leg and the
 * Phoenix short in ONE transaction. Jupiter's lookup tables compress the route,
 * but the vault's fixed accounts — vault, ATAs, Phoenix market and config,
 * Ember, arenas, oracles — went inline, ~25 × 32 bytes. Measured on the fork on
 * 2026-10-10: an Orca Whirlpool route made the open 1656 bytes base64 against a
 * 1644 limit, so whether the hedge could open at all depended on which route
 * Jupiter happened to return. Moving the fixed accounts into a table takes that
 * off the table.
 *
 * The keeper loads it once at startup (`VAULT_LOOKUP_TABLE`) and every action
 * compiles against it, alongside whatever tables its own route brings.
 * `scripts/mainnet/create-vault-alt.ts` creates and extends it from the same
 * account list below, so the two cannot drift.
 */

import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

import type { KaminoConfig } from "./kamino.js";
import type { PhoenixConfig } from "./phoenix.js";
import type { VaultView } from "./vault.js";

const JUPITER_V6 = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");

/**
 * Every account the vault's transactions use that does not change between
 * them. Signers are excluded — a signer can never be resolved through a table —
 * and so is the vault program itself, which is invoked at the top level and
 * must stay static.
 */
export function vaultStaticAccounts(a: {
  vault: VaultView;
  vaultUsdcAta: PublicKey;
  vaultJitosolAta: PublicKey;
  phoenix?: PhoenixConfig;
  kamino?: KaminoConfig;
}): PublicKey[] {
  const v = a.vault;
  const raw = v.raw as Record<string, unknown>;
  const keys: Array<PublicKey | string | undefined> = [
    v.address,
    a.vaultUsdcAta,
    a.vaultJitosolAta,
    v.usdcMint,
    v.jitosolMint,
    v.solOracle,
    v.jitosolOracle,
    v.jitoStakePool,
    raw.ksusdMint as PublicKey,
    raw.phoenixTrader as PublicKey,
    raw.phoenixMarket as PublicKey,
    raw.phoenixGlobalConfig as PublicKey,
    raw.phoenixCanonicalAta as PublicKey,
    raw.canonicalMint as PublicKey,
    raw.phoenixPerpAssetMap as PublicKey,
    raw.vaultLendCollateralAta as PublicKey,
    TOKEN_PROGRAM_ID,
    SystemProgram.programId,
    SYSVAR_INSTRUCTIONS_PUBKEY,
    JUPITER_V6,
  ];
  if (a.phoenix) {
    const p = a.phoenix;
    keys.push(
      p.program, p.emberProgram, p.logAuthority, p.globalConfig, p.canonicalMint,
      p.globalVault, p.perpAssetMap, p.withdrawQueue, p.emberState, p.emberVault,
      p.splineCollection, p.market, ...p.arenaAccounts,
    );
  }
  if (a.kamino) {
    const k = a.kamino;
    keys.push(k.program, k.reserve, k.market, k.marketAuthority, k.liquiditySupply, k.collateralMint, k.scopePrices);
  }

  // The default key marks an unset vault field (Phoenix or Kamino not yet
  // enabled); it is never a real account to look up.
  const seen = new Set<string>();
  const out: PublicKey[] = [];
  for (const k of keys) {
    if (!k) continue;
    const pk = typeof k === "string" ? new PublicKey(k) : k;
    const s = pk.toBase58();
    if (pk.equals(PublicKey.default) || seen.has(s)) continue;
    seen.add(s);
    out.push(pk);
  }
  return out;
}

/** Load the table, or explain why it cannot be used. */
export async function loadVaultLookupTable(
  conn: Connection,
  address: string,
): Promise<AddressLookupTableAccount> {
  const res = await conn.getAddressLookupTable(new PublicKey(address));
  if (!res.value) throw new Error(`VAULT_LOOKUP_TABLE ${address} does not exist on this cluster`);
  if (!res.value.isActive()) throw new Error(`VAULT_LOOKUP_TABLE ${address} is deactivated`);
  return res.value;
}

/** Fixed accounts the table does not hold — each one costs 32 bytes inline. */
export function missingFromTable(table: AddressLookupTableAccount, wanted: PublicKey[]): PublicKey[] {
  const have = new Set(table.state.addresses.map((a) => a.toBase58()));
  return wanted.filter((k) => !have.has(k.toBase58()));
}
