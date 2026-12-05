/**
 * Read SOL-PERP's live parameters straight off Phoenix's PerpAssetMap.
 *
 * This is where `PHOENIX_PERP_ASSET_ID` comes from, and `init-v1.ts` refuses to
 * guess it on mainnet — it is frozen into vault state and drives every position
 * read, so a wrong value silently prices the wrong market.
 *
 *   npm run phoenix:asset-id            # from the repo root
 *   node read-funding.mjs               # from scripts/onboard/
 *
 * Must run from `scripts/onboard/`: `@ellipsis-labs/rise` is installed in this
 * workspace's node_modules, not the repo root's. The npm alias handles that.
 *
 * Env: SOLANA_RPC_URL, read from `.env` like every other entry point.
 */
// Without this the script cannot see `.env` — `node` does not read it, and the
// npm alias does not either, so the one launch value that MUST come off a live
// account was being fetched over the rate-limited public endpoint while a paid
// one sat configured two directories up.
import "dotenv/config";
import { decodePerpAssetMap } from "@ellipsis-labs/rise";

// `||`, not `??`: the shipped `.env` carries `SOLANA_RPC_URL=` blank, and a
// blank has to fall through to the default the same way an unset one does.
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
if (!process.env.SOLANA_RPC_URL) {
  console.error("⚠️  SOLANA_RPC_URL is not set — using the public endpoint, which rate-limits.");
}
const PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
const SOL_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";

const res = await fetch(RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "getAccountInfo",
    params: [PERP_ASSET_MAP, { encoding: "base64", commitment: "confirmed" }],
  }),
});
if (!res.ok) throw new Error(`RPC ${res.status} ${res.statusText} — set SOLANA_RPC_URL to a paid endpoint`);
const { result, error } = await res.json();
if (error) throw new Error(`RPC error: ${error.message}`);
if (!result?.value) throw new Error(`PerpAssetMap ${PERP_ASSET_MAP} not found on ${RPC}`);

const map = decodePerpAssetMap(new Uint8Array(Buffer.from(result.value.data[0], "base64")));
const big = (x) => (typeof x === "bigint" ? x.toString() : x);

let sol = null;
for (const { value } of map.metadata.entries) {
  if (String(value.staticMarketParams.marketAccount) === SOL_MARKET) { sol = value; break; }
}
if (!sol) {
  console.log("no SOL match; markets:", map.metadata.entries.map((e) => String(e.value.staticMarketParams.marketAccount).slice(0, 6)).join(","));
  process.exit(1);
}

const { staticMarketParams: smp, fundingAccumulator: fa, openInterestParams: oi } = sol;
console.log("=== SOL-PERP funding (live mainnet PerpAssetMap) ===");
console.log("marketAccount     :", String(smp.marketAccount));
console.log("assetId           :", big(smp.assetId));
console.log("tickSize          :", big(smp.tickSize));
console.log("baseLotDecimals   :", big(smp.baseLotDecimals));
console.log("");
console.log("-- fundingAccumulator --");
console.log("cumulativeFundingRate   :", big(fa.cumulativeFundingRate));
console.log("maxFundingRate          :", big(fa.maxFundingRate));
console.log("fundingIntervalSeconds  :", big(fa.fundingIntervalSeconds));
console.log("fundingPeriodSeconds    :", big(fa.fundingPeriodSeconds));
console.log("startIntervalTimestamp  :", big(fa.startIntervalTimestamp));
console.log("lastFundingUpdateTs     :", big(fa.lastFundingUpdateTimestamp), "(", new Date(Number(fa.lastFundingUpdateTimestamp) * 1000).toISOString(), ")");
console.log("acc                     :", big(fa.acc));
console.log("lastDiff                :", big(fa.lastDiff));
console.log("");
console.log("-- open interest --");
console.log("openInterest      :", big(oi.openInterest));
console.log("openInterestCap   :", big(oi.openInterestCap));
console.log("");
console.log("-- prices --");
console.log("oraclePrice       :", JSON.stringify(sol.oraclePrice, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
console.log("lastKnownIndexPrice:", big(sol.lastKnownIndexPrice));
console.log("");
console.log(`export PHOENIX_PERP_ASSET_ID=${big(smp.assetId)}   # init-v1.ts requires this on mainnet`);
