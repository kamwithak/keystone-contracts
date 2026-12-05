/**
 * Configuration schema, connection resolution, profiles, and the severity
 * matrix.
 *
 * These exist because every bug they cover was a SILENT one: a keeper that
 * started, logged happily, and did nothing. A test that asserts an error is
 * thrown is the only way to keep "refuses to start" from decaying back into
 * "starts and shrugs".
 */
import { strict as assert } from "node:assert";
import { describe, it, beforeEach, afterEach } from "node:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ENV_DOCS,
  loadEnv,
  renderEnvExample,
  rejectRemovedNames,
  resolveConnection,
  type KeeperEnv,
} from "../../scripts/lib/env.js";
import { checkKeeperConfig, type Finding } from "../../scripts/lib/config-check.js";
import { PROFILES, SECRET_KEYS, applyProfile } from "../../scripts/lib/profiles.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Every case mutates process.env, so snapshot the whole thing and put it back.
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  // Start from a blank slate: the repo's own .env is loaded by dotenv at import
  // time, and a stray value there would make these pass or fail for the wrong
  // reason.
  for (const k of Object.keys(process.env)) {
    if (/^(KEEPER_|SOLANA_|ALERT_|PERP_|LEND_|STAKE_|HARVEST_|QUEUE_|MARGIN_|NAV_|FUNDING_|RESERVE_|IDLE_|UNLEND_|HYSTERESIS_|RUN_ONCE|DRY_RUN|WALLET_PATH|PHOENIX_|PYTH_|JUPITER_)/.test(k)) {
      delete process.env[k];
    }
  }
});
afterEach(() => {
  process.env = saved;
});

const env = (over: Partial<KeeperEnv> = {}): KeeperEnv => ({ ...loadEnv(true), ...over });
const has = (fs: Finding[], name: string, level: Finding["level"]) =>
  fs.some((f) => f.name === name && f.level === level);

describe("connection resolution", () => {
  it("refuses to guess when neither the RPC nor the network is set", () => {
    // The bug this replaces: an empty SOLANA_RPC_URL resolved to devnet, where
    // none of the integrations exist, and the warning that would have said so
    // sat behind a mainnet-only branch it could never reach.
    assert.throws(() => resolveConnection(env()), /cannot determine which network/);
  });

  it("names the fix for a local validator, which could be either cluster", () => {
    process.env.SOLANA_RPC_URL = "http://127.0.0.1:8899";
    assert.throws(() => resolveConnection(env()), /SOLANA_NETWORK=mainnet/);
  });

  it("requires a real RPC on mainnet rather than falling back to the public one", () => {
    process.env.SOLANA_NETWORK = "mainnet";
    assert.throws(() => resolveConnection(env()), /SOLANA_RPC_URL is required on mainnet/);
  });

  it("no longer reads a provider name as proof of mainnet", () => {
    // helius/quicknode/alchemy all serve devnet too, so treating the hostname as
    // evidence was a wrong-chain reading waiting to happen.
    process.env.SOLANA_RPC_URL = "https://rpc.helius.xyz/?api-key=x";
    assert.throws(() => resolveConnection(env()), /does not name a cluster/);
  });

  it("accepts an explicit network and a cluster-named url", () => {
    process.env.SOLANA_NETWORK = "mainnet";
    process.env.SOLANA_RPC_URL = "https://example.com/rpc";
    assert.equal(resolveConnection(env()).network, "mainnet");

    delete process.env.SOLANA_NETWORK;
    process.env.SOLANA_RPC_URL = "https://api.devnet.solana.com";
    const c = resolveConnection(env());
    assert.equal(c.network, "devnet");
    assert.equal(c.source, "SOLANA_RPC_URL");
  });

  it("rejects a network it does not know", () => {
    process.env.SOLANA_NETWORK = "testnet";
    assert.throws(() => resolveConnection(env()), /expected mainnet \| devnet/);
  });
});

describe("removed variable names", () => {
  it("fails when a stale name still says something", () => {
    // The dangerous case: the operator believes the perp leg is armed.
    process.env.KEEPER_STRATEGY = "1";
    assert.throws(() => rejectRemovedNames(), /KEEPER_STRATEGY.*replaced by KEEPER_PERP/s);
  });

  it("ignores a stale name that is inert", () => {
    // KEEPER_STRATEGY=0 in an old .env changes nothing, so refusing to start
    // over it would be noise rather than safety.
    process.env.KEEPER_STRATEGY = "0";
    process.env.KEEPER_ALLOW_PERP = "0";
    assert.doesNotThrow(() => rejectRemovedNames());
  });

  it("refuses WALLET_PATH as a keeper key, since it is the admin key everywhere else", () => {
    process.env.WALLET_PATH = "/keys/admin.json";
    assert.throws(() => rejectRemovedNames(), /ADMIN key/);
  });

  it("allows WALLET_PATH when a keeper key is configured properly", () => {
    process.env.WALLET_PATH = "/keys/admin.json";
    process.env.KEEPER_WALLET_PATH = "/keys/keeper.json";
    assert.doesNotThrow(() => rejectRemovedNames());
  });

  it("is keeper-local — loadEnv must not enforce it", () => {
    // scripts/config.ts reaches loadEnv from every admin script, and DRY_RUN and
    // WALLET_PATH belong to those scripts. Enforcing there broke
    // `DRY_RUN=1 npm run params:set` and the runbook's Stage 4.
    process.env.DRY_RUN = "1";
    process.env.WALLET_PATH = "/keys/admin.json";
    assert.doesNotThrow(() => loadEnv(true), "loadEnv must stay usable by the admin scripts");
  });
});

describe("execution mode", () => {
  it("is one variable with three values", () => {
    process.env.KEEPER_MODE = "dry-run";
    assert.equal(loadEnv(true).mode, "dry-run");
  });

  it("rejects a value that is not one of the three", () => {
    process.env.KEEPER_MODE = "dryrun";
    assert.throws(() => loadEnv(true), /expected live \| dry-run \| simulate/);
  });
});

describe("loadEnv caching", () => {
  it("never memoizes a config that failed a cross-field check", () => {
    // The object used to be assigned to the cache BEFORE the min<=max check ran.
    // The throw propagated once, and every later non-forced call then handed
    // back the invalid config in silence. The invariant is that whatever the
    // cache holds has passed every check — so after a failed load, a non-forced
    // call must not return the rejected values.
    process.env.KEEPER_CU_PRICE_MIN = "1";
    process.env.KEEPER_CU_PRICE_MAX = "1000";
    const good = loadEnv(true);
    assert.equal(good.cuPriceMax, 1000);

    process.env.KEEPER_CU_PRICE_MIN = "10";
    process.env.KEEPER_CU_PRICE_MAX = "1";
    assert.throws(() => loadEnv(true), /CU_PRICE_MIN must be <=/);

    const after = loadEnv();
    assert.ok(after.cuPriceMin <= after.cuPriceMax, "the cache holds a config that was rejected");
    assert.equal(after.cuPriceMax, 1000, "the rejected values leaked into the cache");
  });
});

describe("profiles", () => {
  it("fills only what is unset or blank, and never overrides", () => {
    process.env.KEEPER_PROFILE = "mainnet";
    process.env.KEEPER_INTERVAL = "60"; // an explicit choice
    process.env.PERP_MIN_DEPLOY_USDC = ""; // present but blank counts as unset
    applyProfile();
    assert.equal(process.env.KEEPER_INTERVAL, "60", "profile overrode an explicit value");
    assert.equal(
      process.env.PERP_MIN_DEPLOY_USDC,
      PROFILES["mainnet"].PERP_MIN_DEPLOY_USDC,
      "profile did not fill a blank",
    );
    assert.equal(process.env.SOLANA_NETWORK, "mainnet");
  });

  it("throws on a name that does not exist, listing the ones that do", () => {
    process.env.KEEPER_PROFILE = "mainnet-launch";
    assert.throws(() => applyProfile(), /not a known profile.*mainnet/s);
  });

  it("offers exactly one mainnet posture, and it runs the hedge", () => {
    // Phoenix is what v1 is, so there is no parked variant to deploy into by
    // mistake. Parked is a MODE the vault enters on-chain when funding stops
    // paying — not a deployment choice.
    const mainnetProfiles = Object.keys(PROFILES).filter((n) => n.startsWith("mainnet"));
    assert.deepEqual(mainnetProfiles, ["mainnet"]);
    assert.equal(PROFILES["mainnet"].KEEPER_PERP, "1");
  });

  it("keeps the BARE default off, so a run without a profile cannot trade", () => {
    // The interlock's safety property is not "off everywhere" — it is "off
    // unless someone named a posture". A fork, a devnet box or a laptop running
    // `npm run keeper` with no profile must never reach a trading venue.
    for (const k of ["KEEPER_PROFILE", "KEEPER_PERP"]) delete process.env[k];
    assert.equal(applyProfile(), undefined);
    assert.equal(loadEnv().perp, false);
  });

  it("ties the deploy floor to a deposit size someone has actually thought about", () => {
    // The floor and the first deposit are one decision, not two. Spendable is
    // 0.9x NAV — the 10% liquidity buffer, of which 2% stays raw — so the floor
    // sets the smallest vault that can ever open a hedge. If someone changes the
    // floor without changing the deposit plan, this is where it surfaces.
    const floor = Number(PROFILES["mainnet"].PERP_MIN_DEPLOY_USDC);
    const minNav = floor / 0.9;
    assert.equal(floor, 1000, "the launch floor moved — re-check the first-deposit size with it");
    assert.ok(
      minNav > 1100 && minNav < 1120,
      `a $${floor} floor needs $${minNav.toFixed(0)} of NAV to open at all`,
    );
  });

  it("never carries a secret in a committed file", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      for (const key of Object.keys(profile)) {
        assert.ok(!SECRET_KEYS.includes(key), `profile ${name} sets the secret ${key}`);
      }
    }
  });
});

describe("severity matrix", () => {
  const conn = (network: "mainnet" | "devnet") =>
    ({ network, rpcUrl: "https://example.com/rpc", source: "SOLANA_NETWORK" }) as const;

  it("blocks a mainnet keeper with nowhere to send alerts", () => {
    const fs = checkKeeperConfig(env({ perp: true }), conn("mainnet"));
    assert.ok(has(fs, "alerting", "fail"), "an unmonitored mainnet keeper should not start");
    assert.ok(has(checkKeeperConfig(env(), conn("devnet")), "alerting", "warn"));
  });

  it("blocks half-configured Telegram, which reports healthy and delivers nothing", () => {
    const fs = checkKeeperConfig(env({ telegramBotToken: "t" }), conn("devnet"));
    assert.ok(has(fs, "alerting", "fail"));
  });

  it("warns — never blocks — when the perp leg is off, because off is a real posture", () => {
    const fs = checkKeeperConfig(env({ perp: false }), conn("mainnet"));
    assert.ok(has(fs, "KEEPER_PERP", "warn"));
    assert.equal(fs.filter((f) => f.level === "fail" && f.name === "KEEPER_PERP").length, 0);
  });

  it("blocks the public RPC on mainnet", () => {
    const fs = checkKeeperConfig(env(), {
      network: "mainnet",
      rpcUrl: "https://api.mainnet-beta.solana.com",
      source: "SOLANA_RPC_URL",
    });
    assert.ok(has(fs, "rpc endpoint", "fail"));
  });

  it("blocks a rate override that would silently rewrite the regime decision", () => {
    const fs = checkKeeperConfig(env({ stakeApyOverride: 0.07 }), conn("mainnet"));
    assert.ok(has(fs, "STAKE_APY", "fail"));
  });

  it("blocks a mainnet keeper with the oracle refresh turned off", () => {
    const fs = checkKeeperConfig(env({ pythRefresh: false }), conn("mainnet"));
    assert.ok(has(fs, "KEEPER_PYTH_REFRESH", "fail"));
  });
});

describe("documentation drift", () => {
  it(".env.example is exactly what the schema renders", () => {
    // env.ts claims the docs cannot drift from the code. Nothing enforced that
    // until this test — and KEEPER_PYTH_REFRESH had already gone missing from
    // both env files as a result.
    const onDisk = readFileSync(path.join(REPO, ".env.example"), "utf8");
    assert.equal(onDisk, renderEnvExample(), "run `npm run env:docs`");
  });

  it("never ships an uncommented value for a key a profile sets", () => {
    // `applyProfile` fills only blank keys, so an uncommented
    // stale `PERP_MIN_DEPLOY_USDC` in a copied .env silently beats the
    // profile's, and the hedge never opens on the first deposit. The drift test below checks profile keys are DOCUMENTED; this
    // checks their shipped value cannot override the profile that owns them.
    const lines = readFileSync(path.join(REPO, ".env.example"), "utf8").split("\n");
    const owned = new Set(Object.values(PROFILES).flatMap((p) => Object.keys(p)));
    for (const line of lines) {
      const m = /^([A-Z_]+)=/.exec(line);
      if (m && owned.has(m[1])) {
        assert.fail(`.env.example ships ${m[1]} uncommented, which would beat the profile that sets it`);
      }
    }
  });

  it("documents every profile key, so a profile cannot set something undocumented", () => {
    const documented = new Set(ENV_DOCS.flatMap((s) => s.vars.map(([n]) => n)));
    for (const [name, profile] of Object.entries(PROFILES)) {
      for (const key of Object.keys(profile)) {
        assert.ok(documented.has(key), `profile ${name} sets ${key}, which ENV_DOCS never mentions`);
      }
    }
  });
});
