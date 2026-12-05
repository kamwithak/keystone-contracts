#!/usr/bin/env npx tsx
/**
 * Is this tree deployable to mainnet right now?
 *
 * Everything here is checkable without spending anything, and every check
 * exists because getting it wrong is expensive or silent:
 *
 *   build      — the .so must NOT carry the `devnet` feature. That feature
 *                stubs the Pyth readers at $100/$108 and accepts arbitrary
 *                token mints. Shipping it would price the book off a constant.
 *   idl        — `idl/keystone_finance.json` is what the keeper and frontend
 *                load. A stale copy mis-encodes instruction args, and Anchor
 *                does not error on it — it writes the wrong field (see
 *                `scripts/devnet/v1.0-bootstrap.ts` history).
 *   oracles    — the canonical accounts must be readable, in-confidence, and
 *                fresh enough to value the book. The sponsored jitoSOL feed is
 *                usually not, which is what the keeper's refresh duty is for.
 *   keeper     — a keeper that cannot pay fees cannot refresh the feeds, and
 *                without that Normal mode stops within the hour.
 *   rebalance  — `initialize` turns rebalancing ON (delta_band_bps = 25) but
 *                leaves the two things that BOUND a rebalance at 0: the clip
 *                and the position cap. `rebalance_hedge` sends an IOC market
 *                order with no price floor, so an unset clip means one order
 *                may take the whole correction through whatever the book holds.
 *                Admin has to set them; nothing else catches it if they don't.
 *
 * Usage:
 *   npm run freeze:check
 *   npm run freeze:check -- --keypair ~/.config/solana/id.json
 */
import { BorshAccountsCoder } from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import {
  JITOSOL_USD_ORACLE,
  MAX_ORACLE_AGE_DEPEG,
  MAX_ORACLE_AGE_VALUATION,
  readOracleHealth,
  SOL_USD_ORACLE,
} from "../lib/pyth.js";
import { auditSafetyBounds, type SafetyFinding } from "../lib/policy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
// `??` let an EMPTY SOLANA_RPC_URL through, so this talked to mainnet while the
// keeper — reading the same blank value — resolved to devnet. One resolver now.
const RPC = process.env.SOLANA_RPC_URL || process.env.MAINNET_RPC || "https://api.mainnet-beta.solana.com";
const SO = path.join(REPO, "target/deploy/keystone_finance.so");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

type Level = "pass" | "warn" | "fail";
const results: { level: Level; name: string; detail: string }[] = [];
const check = (level: Level, name: string, detail: string) => results.push({ level, name, detail });

/** The devnet stubs announce themselves in log strings; the real build has none. */
function buildIsMainnet(): { ok: boolean; detail: string } {
  if (!existsSync(SO)) return { ok: false, detail: "target/deploy/keystone_finance.so is missing — run `anchor build`" };
  let strings = "";
  try {
    strings = execFileSync("strings", [SO], { encoding: "utf8", maxBuffer: 64 << 20 });
  } catch {
    strings = readFileSync(SO, "latin1");
  }
  const stubs = ["Devnet mode: SOL/USD mocked", "Devnet mode: jitoSOL/USD mocked",
                 "Devnet mode: jitoSOL/SOL redemption rate mocked"];
  const found = stubs.filter((s) => strings.includes(s));
  if (found.length) {
    return { ok: false, detail: `built with --features devnet (${found.length} oracle stub(s) present) — REBUILD` };
  }
  // Freshness. An age in minutes reads as reassurance while asserting nothing —
  // a binary can be recent and still predate the source it is supposed to carry.
  // This is a staleness tripwire, not provenance: mtime is exactly the relation
  // that fails here. Real provenance is `deploy-mainnet.sh`'s sha256 plus
  // `solana-verify`; this exists so a stale .so never reaches either of them.
  //
  // A touched-but-unchanged file trips it too. That direction is deliberate —
  // the cost is one redundant `anchor build`, where the other direction ships a
  // binary nobody tested.
  const soMs = statSync(SO).mtimeMs;
  const newer = sourcesNewerThan(soMs);
  if (newer.length) {
    const shown = newer.slice(0, 5).map((f) => `        ${f}`).join("\n");
    const more = newer.length > 5 ? `\n        …and ${newer.length - 5} more` : "";
    return {
      ok: false,
      detail:
        `the binary is OLDER than ${newer.length} source file(s) — run \`anchor build\`\n` +
        shown + more,
    };
  }
  const age = Math.round((Date.now() - soMs) / 1000 / 60);
  return { ok: true, detail: `no devnet stubs; current with source (built ${age} min ago)` };
}

/** Every source file that would change the binary, newer than `sinceMs`. */
function sourcesNewerThan(sinceMs: number): string[] {
  const roots = ["programs", "Cargo.toml", "Cargo.lock", "Anchor.toml"];
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(REPO, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (rel.includes("target") || rel.includes("node_modules")) return;
      for (const e of readdirSync(abs)) walk(path.join(rel, e));
      return;
    }
    if (st.mtimeMs > sinceMs) out.push(rel);
  };
  for (const r of roots) walk(r);
  return out;
}

function idlInSync(): { ok: boolean; detail: string } {
  const committed = path.join(REPO, "idl/keystone_finance.json");
  const built = path.join(REPO, "target/idl/keystone_finance.json");
  if (!existsSync(committed)) return { ok: false, detail: "idl/keystone_finance.json is missing" };
  if (!existsSync(built)) return { ok: false, detail: "target/idl is missing — run `anchor build`" };
  const a = JSON.parse(readFileSync(committed, "utf8"));
  const b = JSON.parse(readFileSync(built, "utf8"));
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    return { ok: false, detail: "idl/ differs from target/idl — run `cp target/idl/keystone_finance.json idl/`" };
  }
  return { ok: true, detail: `in sync with the build (${a.instructions.length} instructions)` };
}

/**
 * Every `.methods.<ix>(<object>)` call site must name every member of that
 * instruction's args struct. A missing one does not throw — it shifts the
 * encoding and writes a different field.
 */
function argStructsComplete(): { ok: boolean; detail: string } {
  const idl = JSON.parse(readFileSync(path.join(REPO, "idl/keystone_finance.json"), "utf8"));
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const structs = new Map<string, string[]>();
  for (const t of idl.types ?? []) {
    if (t.type?.kind === "struct" && /Params$|Args$/.test(t.name)) {
      structs.set(t.name, (t.type.fields ?? []).map((f: any) => camel(f.name)));
    }
  }
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(full); continue; }
      if (!e.name.endsWith(".ts")) continue;
      const src = readFileSync(full, "utf8");
      for (const ix of idl.instructions) {
        const argType = ix.args?.[0]?.type?.defined;
        const typeName = typeof argType === "string" ? argType : argType?.name;
        // Annotated rather than inferred: `argType` comes off the untyped IDL, so
        // without this `fields` widens to `any` and the `.filter` below silently
        // loses its element type (TS7006 under noImplicitAny).
        const fields: string[] | undefined = typeName ? structs.get(typeName) : undefined;
        if (!fields || ix.args.length !== 1) continue;
        const call = new RegExp(`\\.${camel(ix.name)}\\(\\s*\\{`, "g");
        let m: RegExpExecArray | null;
        while ((m = call.exec(src))) {
          // Take the object literal that follows, by brace balance.
          let i = src.indexOf("{", m.index), depth = 0, end = i;
          for (; end < src.length; end++) {
            if (src[end] === "{") depth++;
            else if (src[end] === "}" && --depth === 0) break;
          }
          const body = src.slice(i, end + 1);
          // `name:` or the ES6 shorthand `name,` / `name }` both count.
          const missing = fields.filter((f) => !new RegExp(`\\b${f}\\s*[:,}]`).test(body));
          if (missing.length) {
            bad.push(`${path.relative(REPO, full)} .${camel(ix.name)}() missing ${missing.join(", ")}`);
          }
        }
      }
    }
  };
  for (const d of ["scripts", "tests"]) walk(path.join(REPO, d));
  return bad.length
    ? { ok: false, detail: `${bad.length} incomplete args object(s):\n      ` + bad.join("\n      ") }
    : { ok: true, detail: "every args object names every member" };
}

/**
 * Are the rebalancer's bounds actually set on the deployed vault?
 *
 * Reads live state rather than the source, because these are runtime params an
 * admin sets after `initialize` — the tree can be perfect and the vault still
 * unclipped. Returns `null` when no vault exists yet, which is the ordinary
 * pre-deploy case and not a failure.
 */
async function safetyBounds(conn: Connection): Promise<SafetyFinding[] | null> {
  const idlJson = JSON.parse(readFileSync(path.join(REPO, "idl/keystone_finance.json"), "utf8"));
  const [vaultPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault")],
    new PublicKey(idlJson.address),
  );
  const acc = await conn.getAccountInfo(vaultPda, "confirmed");
  if (!acc) return null;

  const v: any = new BorshAccountsCoder(idlJson).decode("Vault", acc.data);

  // `BorshAccountsCoder` hands back the IDL's own snake_case names, while
  // `Program.account.vault.fetch()` camelCases them. Read either, and throw
  // rather than return `undefined` — a safety gate that silently reads nothing
  // is worse than one that errors, because it reports "pass".
  const field = (snake: string): bigint => {
    const camel = snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    const raw = v[snake] ?? v[camel];
    if (raw === undefined || raw === null) {
      throw new Error(`vault field ${snake} missing from the decoded account`);
    }
    return BigInt(raw.toString());
  };

  const pk = (snake: string): string => {
    const camel = snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    const raw = v[snake] ?? v[camel];
    if (!raw) throw new Error(`vault field ${snake} missing from the decoded account`);
    return raw.toString();
  };

  return auditSafetyBounds({
    admin: pk("admin"),
    authorizedKeeper: pk("authorized_keeper"),
    minMarginBps: Number(field("min_margin_bps")),
    hardMarginFloorBps: Number(field("hard_margin_floor_bps")),
    deltaBandBps: Number(field("delta_band_bps")),
    perpBaseLotLamports: field("perp_base_lot_lamports"),
    maxRebalanceClipLots: field("max_rebalance_clip_lots"),
    maxPositionBaseLots: field("max_position_base_lots"),
    mintWindowSeconds: Number(field("mint_window_seconds")),
    mintLimitPerWindowUsdc: field("mint_limit_per_window_usdc"),
    depositCapUsdc: field("deposit_cap_usdc"),
  });
}

async function main() {
  console.log(`\nfreeze check — ${RPC}\n`);

  const build = buildIsMainnet();
  check(build.ok ? "pass" : "fail", "build", build.detail);

  const idl = idlInSync();
  check(idl.ok ? "pass" : "fail", "idl", idl.detail);

  const args = argStructsComplete();
  check(args.ok ? "pass" : "fail", "instruction args", args.detail);

  const conn = new Connection(RPC, "confirmed");
  try {
    const h = await readOracleHealth(conn, SOL_USD_ORACLE, JITOSOL_USD_ORACLE);
    check(
      h.valuationOk ? "pass" : "warn",
      "oracles",
      `SOL ${h.sol.ageSeconds}s ±${h.sol.confBps}bp · jitoSOL ${h.jitosol.ageSeconds}s ±${h.jitosol.confBps}bp · ` +
      `skew ${h.skewSeconds}s\n      valuation ${h.valuationOk ? "ok" : "BROKEN"} ` +
      `(bound ${MAX_ORACLE_AGE_VALUATION}s) · depeg guard ${h.depegGuardOk ? "armed" : "disarmed"} ` +
      `(bound ${MAX_ORACLE_AGE_DEPEG}s)` +
      (h.valuationOk ? "" : "\n      the keeper's oracle-refresh duty fixes this on its first tick"),
    );
  } catch (e: any) {
    check("fail", "oracles", e.message);
  }

  try {
    const findings = await safetyBounds(conn);
    if (findings) for (const f of findings) check(f.level, f.guard, f.detail);
    else check("warn", "safety bounds", "no vault deployed yet — re-run after init-v1.ts");
  } catch (e: any) {
    // A vault that EXISTS but will not decode is a blocker, not a warning: the
    // guards cannot be verified at all, and the usual cause is a real layout
    // mismatch between the deployed program and this IDL. "No vault yet" is the
    // benign case and is handled above, as a warn.
    check("fail", "safety bounds", `vault exists but will not decode: ${e.message}\n      the deployed layout and idl/ disagree — rebuild and redeploy, or re-initialize`);
  }

  const kpPath = arg("--keypair") ?? process.env.KEEPER_KEYPAIR ?? process.env.KEEPER_WALLET_PATH;
  if (!kpPath || !existsSync(kpPath)) {
    check("warn", "keeper", "no keypair given (--keypair / KEEPER_KEYPAIR) — cannot check the fee balance");
  } else {
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, "utf8"))));
    const sol = (await conn.getBalance(kp.publicKey, "confirmed")) / LAMPORTS_PER_SOL;
    // Two versioned transactions per refresh, at most every 300s, plus the
    // normal crank. A tenth of a SOL is days of headroom; zero is an outage.
    check(
      sol >= 0.5 ? "pass" : sol > 0 ? "warn" : "fail",
      "keeper",
      `${kp.publicKey.toBase58()} holds ${sol.toFixed(4)} SOL` +
      (sol < 0.5 ? " — the oracle refresh needs fees; Normal mode stops without it" : ""),
    );
  }

  const icon = { pass: "✅", warn: "⚠️ ", fail: "❌" };
  for (const r of results) console.log(`  ${icon[r.level]} ${r.name.padEnd(17)} ${r.detail}`);

  const failed = results.filter((r) => r.level === "fail");
  const warned = results.filter((r) => r.level === "warn");
  console.log(
    failed.length
      ? `\n${failed.length} blocker(s). Not deployable.\n`
      : warned.length
        ? `\nNo blockers. ${warned.length} thing(s) to see to first — read them above.\n`
        : `\nClear to deploy.\n`,
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(`freeze-check failed: ${e.message}`);
  process.exit(1);
});
