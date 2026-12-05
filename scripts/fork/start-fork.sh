#!/usr/bin/env bash
# Mainnet-fork localnet for the ksUSD Phoenix e2e.
#
# Clones the real mainnet Phoenix/Ember/Hawkeye + Kamino + Jupiter programs and
# their accounts into a local `solana-test-validator`, then deploys the freshly
# built keystone-finance program. Lets us drive deposit -> hedge -> lend ->
# attest -> withdraw against real protocol state with ZERO real funds.
#
# Usage: scripts/fork/start-fork.sh
# Then in another shell: npx tsx scripts/fork/e2e.ts
#
# Accounts below were enumerated from Phoenix's /exchange/keys API + the Rise
# repo (2026-07). Runtime-derived accounts (Ember state/vault PDAs, the SOL-PERP
# spline PDA, and the variable-length arena slices) are discovered by e2e.ts at
# startup and cloned via a follow-up `--clone` pass or fetched live — see the
# NOTE block at the end.

set -euo pipefail

# macOS: BSD tar writes AppleDouble "._*" entries into the genesis archive, and
# solana-test-validator then refuses to unpack its own ledger with
#   Archive error: extra entry found: "._genesis.bin"
# COPYFILE_DISABLE stops tar emitting them. Harmless on Linux.
export COPYFILE_DISABLE=1

RPC="${MAINNET_RPC:-https://api.mainnet-beta.solana.com}"

# Phoenix ships SBPF v3 bytecode (since its redeploy at slot 454,907,814), which
# only Agave 4.x loads — an older validator clones the program and then reports
# "Program is not deployed". Match mainnet's major version; override with
# SOLANA_TEST_VALIDATOR=/path/to/solana-test-validator.
VALIDATOR="${SOLANA_TEST_VALIDATOR:-$HOME/.local/share/solana/install/releases/4.3.0/solana-release/bin/solana-test-validator}"
[ -x "$VALIDATOR" ] || VALIDATOR="$(command -v solana-test-validator)"
VALIDATOR_MAJOR="$("$VALIDATOR" --version | awk '{print $2}' | cut -d. -f1)"
if [ "${VALIDATOR_MAJOR:-0}" -lt 4 ]; then
  echo "solana-test-validator $("$VALIDATOR" --version | awk '{print $2}') cannot load Phoenix's SBPF v3 binary — need Agave 4.x."
  echo "Install one alongside the default (PATH is untouched):"
  echo "  mkdir -p ~/.local/share/solana/install/releases/4.3.0 && cd \$_ && \\"
  echo "  curl -sSfL https://github.com/anza-xyz/agave/releases/download/v4.3.0/solana-release-aarch64-apple-darwin.tar.bz2 | tar xj"
  exit 1
fi
# The CLI that deploys and airdrops below must match the validator it talks to.
export PATH="$(dirname "$VALIDATOR"):$PATH"

# A test validator activates EVERY feature it knows; mainnet does not. Mirror
# mainnet's rule set, read live, or the fork tests a chain nobody runs — e.g.
# SIMD-0500 (no new SBPF v0-v2 deployments) is pending on mainnet, and with it
# active the fork refuses to deploy our own v0 program.
MAINNET_INACTIVE_FEATURES=()
while read -r f; do
  [ -n "$f" ] && MAINNET_INACTIVE_FEATURES+=(--deactivate-feature "$f")
done < <(solana feature status -u "$RPC" --display-all --output json 2>/dev/null | python3 -c '
import json, sys
for f in json.load(sys.stdin)["features"]:
    if f.get("status") != "active" and not f["id"].startswith("TestFeature"):
        print(f["id"])')
echo "mirroring mainnet: ${#MAINNET_INACTIVE_FEATURES[@]} feature flags deactivated"
SO="target/deploy/keystone_finance.so"
# Pre-funded real-USDC token account for the depositor (admin's ATA), injected
# below via --account so e2e can deposit without USDC mint authority. Generated
# by scripts/fork/make-usdc-account.ts; pubkey read straight from the fixture.
USER_USDC_ATA="$(python3 -c "import json;print(json.load(open('scripts/fork/user-usdc.json'))['pubkey'])")"
PROGRAM_ID="E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ" # keystone official id (matches declare_id! + program keypair + built IDL)

# ── Phoenix stack (Ellipsis "Rise") ───────────────────────────────────────────
PHOENIX_PROGRAM=EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih
EMBER_PROGRAM=EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy
HAWKEYE_PROGRAM=RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj
PHOENIX_LOG_AUTH=GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS
# from /exchange/keys:
GLOBAL_CONFIG=2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ
CANONICAL_MINT=PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A
GLOBAL_VAULT=csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu
PERP_ASSET_MAP=2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC
WITHDRAW_QUEUE=3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K
SOL_PERP_MARKET=71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2
# risk_authority currently on-chain. We override it in the fork (see NOTE) so we
# can self-grant the vault trader's CAN_PLACE_MARKET|DEPOSIT|WITHDRAW caps.
RISK_AUTHORITY=8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR

# ── Other protocols ───────────────────────────────────────────────────────────
USDC_MINT=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
JITOSOL_MINT=J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn
KAMINO_PROGRAM=KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD
KAMINO_MARKET=7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF
KAMINO_USDC_RESERVE=D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59
# Ancillary Kamino accounts the parked leg (enable_lending + lend_idle_usdc)
# touches: cToken (collateral) mint, liquidity supply vault, market authority,
# scope prices. From scripts/.mainnet-config.json.
KAMINO_CTOKEN=B8V6WVjPxW1UGwVDfxH2d2r8SyT4cqn7dQRK6XneVa7D
KAMINO_LIQ_SUPPLY=Bgq7trRgVMeq33yt235zM2onQ4bRDBsY5EWiTetF4qw6
KAMINO_MARKET_AUTH=9DrvZvyWh1HuAoZxvYWMvkf2XCzryCpGgHqrMjyDWpmo
KAMINO_SCOPE_PRICES=3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH
JUPITER_V6=JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4

# ── Pyth pull-oracle stack ────────────────────────────────────────────────────
# Enumerated by building a real `update_price_feed` against mainnet and reading
# the account list off the two transactions it produces. Cloning these is what
# lets the KEEPER's feed refresh run here, rather than only the vault's read of
# an account we stamped by hand.
PYTH_RECEIVER_PROGRAM=rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
PYTH_PUSH_ORACLE_PROGRAM=pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT
WORMHOLE_RECEIVER_PROGRAM=HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ
PYTH_RECEIVER_CONFIG=DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b
# Guardian set 0 under Pyth's Wormhole RECEIVER. Pyth's receiver is a fork of
# the core bridge and carries a single set at index 0; the core bridge's own
# rotation history (sets 3-7) lives under a different program and is not what
# the receiver reads. This was pinned to index 7 derived under the receiver --
# an address that has never existed on mainnet -- so cloning always failed and
# the fork could not boot at all.
WORMHOLE_GUARDIAN_SET=C7RmcKdjeFscYSyekkmCjvHcnBQd7qJDkeB9RmRtuB3L
PYTH_TREASURY=8hgQr8N8DgrZRCbYUQYFV89npPp8gnF5EZJYxxZpfHbv

# The fork must deploy THIS tree, built by THIS toolchain. Two ways that fails:
#
#   - Reusing whatever .so happens to exist. A fork that boots a stale binary
#     "verifies" code that is not under test, and it is the verification standard
#     for everything else — so it rebuilds whenever any program source is newer.
#   - `~/.cargo/bin` alone resolves `anchor` to 0.31.1 while Anchor.toml pins
#     0.32.1, and a wrong-minor build does not reproduce from the audit-locked
#     commit. `~/.avm/bin` goes first; `~/.cargo/bin` stays for cargo-build-sbf.
#   - `solana-test-validator` has the same problem one layer down: an inherited
#     PATH resolves it to Homebrew's 1.18.20 while `deploy-mainnet.sh` runs the
#     3.0.13 in `active_release`. A proof gathered on a validator two majors off
#     the deploy runtime is not the standard it claims to be, so active_release
#     goes ahead of the inherited PATH here exactly as it does there.
export PATH="$HOME/.avm/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
if [ ! -f "$SO" ] || [ -n "$(find programs Cargo.toml Cargo.lock Anchor.toml -newer "$SO" -print -quit 2>/dev/null)" ]; then
  echo "Building .so with $(anchor --version)…"
  anchor build
else
  echo "Reusing .so — nothing in programs/ is newer than it."
fi

# ── Phoenix prep: derived PDAs, arena slices, and the capability self-grant ────
# Resolves the Ember/spline PDAs and the arena set from Phoenix's REST snapshot,
# and writes a GLOBAL_CONFIG fixture whose risk authority is repointed at a local
# keypair. That last part is what makes the perp leg testable here at all: on
# mainnet the CAN_DEPOSIT/CAN_WITHDRAW bits come from Ellipsis's server-side
# grant (still `gated: true`), whereas on the fork we hold the authority and can
# call `set_trader_capabilities_delegated` ourselves.
echo "Preparing Phoenix fork state (arenas, Ember PDAs, capability self-grant)…"
npx tsx scripts/fork/prepare-phoenix-fork.ts
# Kamino: rewind the cloned reserve's last_update.slot so KLend's slots_elapsed
# does not underflow against a near-genesis validator (MathOverflow in
# last_update.rs:87), which blocked the parked leg entirely.
npx tsx scripts/fork/prepare-kamino-fork.ts
# Jupiter: fetch a live USDC->jitoSOL route for the vault PDA and clone the AMM
# accounts it touches. The fork clones the Jupiter program but no pools, so the
# spot leg has no route without this.
npx tsx scripts/fork/prepare-jupiter-fork.ts || echo "  (jupiter route unavailable — spot leg will be skippable)"
# And the jitoSOL->USDC leg that close_position sells through. A sell crosses
# ticks the other way, so it needs its own pool accounts cloned.
rm -f scripts/fork/jupiter-fork-sell.env
npx tsx scripts/fork/prepare-jupiter-fork.ts --sell --amount "${JUPITER_FORK_SELL_AMOUNT:-30000000000}" \
  || echo "  (jupiter sell route unavailable — close will skip the swap)"
# Pyth: clone the two PriceUpdateV2 accounts + the Jito stake pool, restamping
# publish_time to boot so the REAL reader (no `devnet` feature) sees them as
# fresh, plus a matrix of deliberately-broken variants for the negative tests.
# Without this the fork can only run the stubbed reader, which is how a total
# failure of the mainnet reader went unnoticed — see pyth_layout_tests.
npx tsx scripts/fork/prepare-pyth-fork.ts
# shellcheck source=/dev/null
source scripts/fork/phoenix-fork.env
# shellcheck source=/dev/null
source scripts/fork/pyth-fork.env
JUPITER_CLONE_ACCOUNTS=""
JUPITER_CLONE_PROGRAMS=""
JUPITER_ALT_FIXTURES=""
# shellcheck source=/dev/null
[ -f scripts/fork/jupiter-fork.env ] && source scripts/fork/jupiter-fork.env
if [ -f scripts/fork/jupiter-fork-sell.env ]; then
  BUY_CLONE="$JUPITER_CLONE_ACCOUNTS"; BUY_PROGS="$JUPITER_CLONE_PROGRAMS"; BUY_ALTS="$JUPITER_ALT_FIXTURES"
  # shellcheck source=/dev/null
  source scripts/fork/jupiter-fork-sell.env
  # Both routes often share a pool; the validator rejects a doubled --clone.
  dedupe() { tr ' ' '\n' | awk 'NF && !seen[$0]++' | tr '\n' ' '; }
  JUPITER_CLONE_ACCOUNTS="$(echo "$BUY_CLONE $JUPITER_CLONE_ACCOUNTS" | dedupe)"
  JUPITER_CLONE_PROGRAMS="$(echo "$BUY_PROGS $JUPITER_CLONE_PROGRAMS" | dedupe)"
  JUPITER_ALT_FIXTURES="$(echo "$BUY_ALTS $JUPITER_ALT_FIXTURES" | dedupe)"
fi
echo "  arenas: $PHOENIX_ARENA_COUNT · fork risk authority: $PHOENIX_LOCAL_RISK_AUTHORITY"

# Build the --clone flags for the runtime-derived set (Ember state/vault, spline,
# and every arena slice). Word-splitting is intended here.
PHOENIX_CLONE_FLAGS=()
for acct in $PHOENIX_CLONE_ACCOUNTS; do
  PHOENIX_CLONE_FLAGS+=(--clone "$acct")
done
# Jupiter route accounts (AMM pool, tick arrays, vaults). The route's uninitialised
# Whirlpool oracle is absent on mainnet too, so it is simply not in this list and
# gets passed as an empty account — same as it would on mainnet.
for acct in $JUPITER_CLONE_ACCOUNTS; do
  PHOENIX_CLONE_FLAGS+=(--clone "$acct")
done
# The route's AMM program (Whirlpool) must come in as an upgradeable program.
# Plain --clone copies the program account without its programdata, and every
# call then fails "Program is not deployed" — which is exactly what happened
# when Tokenkeg was cloned that way and took every SPL transfer down with it.
for prog in $JUPITER_CLONE_PROGRAMS; do
  PHOENIX_CLONE_FLAGS+=(--clone-upgradeable-program "$prog")
done
# Pyth price accounts and the Jito stake pool go in as fixtures for the same
# reason as the Kamino reserve: --clone would restore the mainnet publish_time,
# which a genesis-fresh validator reads as either wildly future or wildly stale.
for pair in $PYTH_ACCOUNT_FIXTURES; do
  PHOENIX_CLONE_FLAGS+=(--account "${pair%%:*}" "scripts/fork/${pair##*:}")
done
# Lookup tables go in as PATCHED fixtures, not clones: their last_extended_slot
# is a mainnet slot and every entry would read as added in the future.
for pair in $JUPITER_ALT_FIXTURES; do
  PHOENIX_CLONE_FLAGS+=(--account "${pair%%:*}" "scripts/fork/${pair##*:}")
done

# NOTE (Kamino parked leg): FIXED. The cloned reserve used to carry a mainnet
# `last_update.slot` (~4.39e8) against a near-genesis validator, so KLend's
# `slots_elapsed` underflowed and every `lend_idle_usdc` died with MathOverflow
# (klend last_update.rs:87). `prepare-kamino-fork.ts` now rewinds that field to 0
# and the reserve is injected via --account above. `--warp-slot` was the other
# option but test-validator will not bind RPC warped that far.

echo "Starting solana-test-validator, cloning mainnet state from $RPC …"
"$VALIDATOR" --reset --quiet "${MAINNET_INACTIVE_FEATURES[@]}" \
  --url "$RPC" \
  --clone-upgradeable-program "$PHOENIX_PROGRAM" \
  --clone-upgradeable-program "$EMBER_PROGRAM" \
  --clone-upgradeable-program "$HAWKEYE_PROGRAM" \
  --clone-upgradeable-program "$KAMINO_PROGRAM" \
  --clone-upgradeable-program "$JUPITER_V6" \
  --clone-upgradeable-program "$PYTH_RECEIVER_PROGRAM" \
  --clone-upgradeable-program "$PYTH_PUSH_ORACLE_PROGRAM" \
  --clone-upgradeable-program "$WORMHOLE_RECEIVER_PROGRAM" \
  --clone "$PYTH_RECEIVER_CONFIG" \
  --clone "$WORMHOLE_GUARDIAN_SET" \
  --clone "$PYTH_TREASURY" \
  --account "$GLOBAL_CONFIG" scripts/fork/global-config.json \
  "${PHOENIX_CLONE_FLAGS[@]}" \
  --clone "$CANONICAL_MINT" \
  --clone "$GLOBAL_VAULT" \
  --clone "$PERP_ASSET_MAP" \
  --clone "$WITHDRAW_QUEUE" \
  --clone "$SOL_PERP_MARKET" \
  --clone "$USDC_MINT" \
  --clone "$JITOSOL_MINT" \
  --clone "$KAMINO_MARKET" \
  --account "$KAMINO_USDC_RESERVE" scripts/fork/kamino-reserve.patched.json \
  --account "$KAMINO_CTOKEN" scripts/fork/kamino-ctoken-mint.json \
  --account "$KAMINO_LIQ_SUPPLY" scripts/fork/kamino-liquidity-supply.json \
  --clone "$KAMINO_MARKET_AUTH" \
  --clone "$KAMINO_SCOPE_PRICES" \
  --account "$USER_USDC_ATA" scripts/fork/user-usdc.json \
  &

echo "validator PID $!  — waiting for RPC…"
# Cloning two dozen accounts from mainnet takes far longer than a fixed sleep
# allowed; the deploy below used to run before RPC was up and fail.
for _ in $(seq 1 90); do
  curl -s -m 2 http://127.0.0.1:8899 -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"' && break
  sleep 2
done
solana -u localhost cluster-version && echo "fork up." || { echo "validator did not come up"; exit 1; }

# ── Deploy keystone-finance UPGRADEABLY ──────────────────────────────────────
# It used to load at genesis via --bpf-program, which installs a program with NO
# ProgramData account: non-upgradeable, and unlike anything mainnet will run.
# `initialize` now requires its caller to be the program's upgrade authority --
# the fix for the deploy-window race where any observer could seize the empty
# vault -- and that check cannot pass against a program which has no authority
# at all. So the fork deploys the way mainnet does, with the fork admin holding
# the authority. This closes a fidelity gap that existed independently: until
# now the suite proved a non-upgradeable build.
FORK_ADMIN="scripts/fork/admin.json"
[ -f "$FORK_ADMIN" ] || { echo "missing $FORK_ADMIN — the fork admin must exist to hold upgrade authority"; exit 1; }
solana -u localhost airdrop 100 "$(solana-keygen pubkey "$FORK_ADMIN")" >/dev/null 2>&1 || true
solana -u localhost program deploy "$SO" \
  --program-id target/deploy/keystone_finance-keypair.json \
  --upgrade-authority "$FORK_ADMIN" \
  --keypair "$FORK_ADMIN" \
  || { echo "upgradeable deploy failed"; exit 1; }
echo "keystone-finance deployed upgradeably; authority = fork admin."

# ── Phoenix fork state: what is wired, and what is left ───────────────────────
# All three items that used to sit here as TODOs are now handled by
# `prepare-phoenix-fork.ts`, which runs above:
#
#   1. Ember state / Ember vault / SOL-PERP spline PDAs — derived by
#      scripts/lib/phoenix.ts and passed as --clone. (These were always
#      derivable; they simply were never fed to the validator.)
#   2. Arena slices (global_trader_index[] ++ active_trader_buffer[]) — read
#      from Phoenix's REST snapshot, no on-chain GLOBAL_CONFIG decoding needed.
#   3. Capability self-grant — GLOBAL_CONFIG is injected via --account from a
#      fixture whose risk-authority slots point at scripts/fork/risk-authority.json.
#      NOTE it is deliberately NOT in the --clone list: cloning would restore the
#      mainnet authority and silently undo the grant.
#
# What remains for e2e.ts, now that the accounts exist:
#   - call `set_trader_capabilities_delegated` signed by risk-authority.json to
#     lift the vault trader's flags 6 -> 63, then assert the readback is 63
#   - open_position -> assert `read_trader_base_lots` returns the fill (this is
#     what verifies the trader-account offsets in phoenix_cpi.rs, which no unit
#     test can reach), then close_position
#
# On real mainnet step 3 is Ellipsis's builder grant instead — see
# scripts/onboard/onboard.ts.
