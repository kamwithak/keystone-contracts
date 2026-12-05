#!/usr/bin/env bash
#
# ksUSD — one-command mainnet program deploy.
#
# Covers everything between "audited commit" and "program is live and verified":
# toolchain PATH fix, build, program-ID consistency, cluster/balance preflight,
# the deploy (or upgrade) itself, on-chain IDL, binary verification, and a
# deployment record on disk.
#
# It does NOT initialize the vault — that is `init-v1.ts`, run afterwards.
#
#   scripts/mainnet/deploy-mainnet.sh --check          # preflight only, sends nothing
#   scripts/mainnet/deploy-mainnet.sh                  # full deploy (interactive confirm)
#   scripts/mainnet/deploy-mainnet.sh --verify-only    # re-verify what's on-chain
#
# Run `--check` first. Always.

set -euo pipefail

# ── Toolchain PATH ──────────────────────────────────────────────────────────
# Two orderings matter here, and both bit us.
#
# 1. The rustup proxy (~/.cargo/bin/cargo) must beat /opt/homebrew/bin/cargo, or
#    anchor's `cargo +toolchain` invocations fail with "no such command: +stable".
# 2. ~/.avm/bin must beat ~/.cargo/bin for `anchor` itself. A stale standalone
#    anchor 0.31.1 binary sits at ~/.cargo/bin/anchor and SHADOWS the avm shim,
#    so `anchor --version` reported 0.31.1 while `avm list` said 0.32.1 was
#    current. Anchor.toml pins 0.32.1; building with 0.31.1 produces a binary
#    that will not reproduce from the audit-locked commit. avm first fixes it
#    without touching the stale binary.
export PATH="$HOME/.avm/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"

MAINNET_GENESIS="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
SO="$REPO/target/deploy/keystone_finance.so"
IDL="$REPO/target/idl/keystone_finance.json"
CANONICAL_IDL="$REPO/idl/keystone_finance.json"
LIB_RS="$REPO/programs/keystone-finance/src/lib.rs"

# ── Defaults (all overridable by flag or env) ───────────────────────────────
RPC="${SOLANA_RPC_URL:-https://api.mainnet-beta.solana.com}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-}"
AUTHORITY="${MAINNET_AUTHORITY_PATH:-$HOME/.config/solana/mainnet.json}"
PRIORITY_FEE="${PRIORITY_FEE:-50000}"   # micro-lamports per compute unit
HEADROOM="${HEADROOM:-65536}"           # spare bytes reserved for future upgrades
MAX_LEN=""
BUFFER=""
TRANSFER_AUTHORITY=""
CHECK_ONLY=0
VERIFY_ONLY=0
SKIP_BUILD=0
SKIP_IDL=0
ALLOW_DIRTY=0
ASSUME_YES=0
ROTATE_ID=0
REHEARSE=0

usage() {
  cat <<'EOF'
ksUSD mainnet deploy

Usage: scripts/mainnet/deploy-mainnet.sh [options]

Modes
  --check                 Run every preflight check, then stop. Sends no transaction.
  --verify-only           Skip build/deploy; just verify the on-chain program + IDL.
  --rehearse              Allow a non-mainnet cluster (devnet/localnet) so the exact
                          deploy path can be dress-rehearsed. Without it, a non-mainnet
                          RPC is a hard failure.
  --rotate-id             Generate a fresh mainnet program keypair and print the
                          declare_id!/Anchor.toml edits it requires. Deploys nothing.

Options
  --rpc URL               Mainnet RPC            (env SOLANA_RPC_URL)
  --authority PATH        Deployer / upgrade-authority keypair
                                                 (env MAINNET_AUTHORITY_PATH)
                          default ~/.config/solana/mainnet.json
  --program-keypair PATH  Program keypair        (env PROGRAM_KEYPAIR)
                          default target/deploy/keystone_finance-mainnet-keypair.json,
                          falling back to target/deploy/keystone_finance-keypair.json
  --priority-fee N        Compute-unit price in micro-lamports (default 50000)
  --headroom N            Spare bytes for future upgrades on first deploy (default 65536)
  --max-len N             Absolute programdata length; overrides --headroom
  --buffer PUBKEY|PATH    Resume a failed deploy from an existing buffer
  --transfer-authority PK Hand upgrade authority to PK (e.g. Squads multisig) after
                          a verified deploy. Prompts separately.
  --skip-build            Use the existing target/deploy/keystone_finance.so
  --skip-idl              Don't init/upgrade the on-chain IDL
  --allow-dirty           Permit deploying from a dirty git worktree
  --yes                   Skip interactive confirmations (CI / scripted use)
  -h, --help              This message

After a successful deploy, initialize the vault:
  npm run phoenix:asset-id      # PHOENIX_PERP_ASSET_ID — init refuses to guess it
  KEEPER_PUBKEY=<pk> WALLET_PATH=<admin> SOLANA_RPC_URL=<rpc> \
    PHOENIX_PERP_ASSET_ID=<id> npm run init
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    --rehearse) REHEARSE=1; shift ;;
    --rotate-id) ROTATE_ID=1; shift ;;
    --rpc) RPC="$2"; shift 2 ;;
    --authority) AUTHORITY="$2"; shift 2 ;;
    --program-keypair) PROGRAM_KEYPAIR="$2"; shift 2 ;;
    --priority-fee) PRIORITY_FEE="$2"; shift 2 ;;
    --headroom) HEADROOM="$2"; shift 2 ;;
    --max-len) MAX_LEN="$2"; shift 2 ;;
    --buffer) BUFFER="$2"; shift 2 ;;
    --transfer-authority) TRANSFER_AUTHORITY="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-idl) SKIP_IDL=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

# ── Output helpers ──────────────────────────────────────────────────────────
if [[ -t 1 ]]; then
  B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; RST=$'\033[0m'
else
  B=""; DIM=""; RED=""; GRN=""; YLW=""; RST=""
fi
STEP_N=0
step() { STEP_N=$((STEP_N + 1)); printf '\n%s[%d] %s%s\n' "$B" "$STEP_N" "$1" "$RST"; }
ok()   { printf '    %s✓%s %s\n' "$GRN" "$RST" "$1"; }
info() { printf '    %s·%s %s\n' "$DIM" "$RST" "$1"; }
warn() { printf '    %s!%s %s\n' "$YLW" "$RST" "$1"; }
die()  { printf '\n%sFAILED:%s %s\n' "$RED" "$RST" "$1" >&2; exit 1; }

confirm() { # confirm <phrase> <prompt>
  [[ $ASSUME_YES -eq 1 ]] && { info "auto-confirmed (--yes)"; return 0; }
  local phrase="$1" prompt="$2" reply=""
  printf '\n%s%s%s\n' "$B" "$prompt" "$RST"
  printf 'Type %s%s%s to proceed: ' "$B" "$phrase" "$RST"
  read -r reply </dev/tty || true
  [[ "$reply" == "$phrase" ]] || die "aborted (got \"$reply\")"
}

sol_of() { # lamports -> SOL, 4dp
  awk -v l="$1" 'BEGIN { printf "%.4f", l / 1000000000 }'
}

# ── --rotate-id: mint a fresh program ID and stop ───────────────────────────
if [[ $ROTATE_ID -eq 1 ]]; then
  NEW_KP="$REPO/target/deploy/keystone_finance-mainnet-keypair.json"
  [[ -f "$NEW_KP" ]] && die "$NEW_KP already exists — move it aside first (it may control a live program)"
  mkdir -p "$(dirname "$NEW_KP")"
  solana-keygen new --no-bip39-passphrase --silent --outfile "$NEW_KP"
  NEW_ID="$(solana-keygen pubkey "$NEW_KP")"
  chmod 600 "$NEW_KP"
  cat <<EOF

${B}New mainnet program ID: ${NEW_ID}${RST}
Keypair: $NEW_KP  ${DIM}(back this up — losing it before deploy loses the ID)${RST}

Apply these two edits, rebuild, then re-run this script:

  1. programs/keystone-finance/src/lib.rs
       declare_id!("${NEW_ID}");

  2. Anchor.toml   [programs.mainnet]
       keystone_finance = "${NEW_ID}"

EOF
  exit 0
fi

# ─────────────────────────────────────────────────────────────────────────────
step "Toolchain"
for bin in solana solana-keygen anchor cargo git shasum awk; do
  command -v "$bin" >/dev/null 2>&1 || die "$bin not found on PATH"
done
ok "solana-cli   $(solana --version | awk '{print $2}')"
ok "anchor-cli   $(anchor --version | awk '{print $2}')"
ANCHOR_WANT="$(awk -F'"' '/^anchor_version/ {print $2}' "$REPO/Anchor.toml")"
ANCHOR_HAVE="$(anchor --version | awk '{print $2}')"
# Hard fail, not a warning. Byte-reproducibility from the audit-locked commit is
# the one property this whole script exists to establish, and a wrong anchor minor
# silently destroys it. The PATH fix above should make this unreachable; if it
# fires, the compensation has failed and the build must not proceed.
[[ "$ANCHOR_WANT" == "$ANCHOR_HAVE" ]] || \
  die "Anchor.toml pins $ANCHOR_WANT, CLI is $ANCHOR_HAVE.
       Run: avm use $ANCHOR_WANT
       A wrong minor produces a binary that will not reproduce from the tagged commit."

# The Solana CLI was reported but never asserted, so it was the one toolchain
# input free to drift between the audited build and the deployed one. It is
# pinned here rather than in Anchor.toml on purpose: `[toolchain] solana_version`
# makes anchor fetch and switch toolchains during the build, which is a second
# moving part inside the step this script exists to make reproducible.
#
# The value is 3.0.13 because that is what the PATH above actually resolves —
# `~/.local/share/solana/install/active_release/bin` sits ahead of Homebrew,
# which carries a 1.18.20 that a bare shell picks up instead. The two differ by
# two majors, and the pin exists so that gap is a hard failure rather than a
# discovery. `start-fork.sh` takes the same PATH for the same reason: the fork
# is the verification standard, so it has to run the runtime the deploy runs.
#
# Moving this means re-running `npm run test:fork` and the bootstrap dry-run on
# the new CLI first, then bumping this line — not the other way round.
SOLANA_WANT="${SOLANA_WANT:-3.0.13}"
SOLANA_HAVE="$(solana --version | awk '{print $2}')"
[[ "$SOLANA_WANT" == "$SOLANA_HAVE" ]] || \
  die "This script pins solana-cli $SOLANA_WANT, PATH has $SOLANA_HAVE.
       Either install $SOLANA_WANT, or re-verify on $SOLANA_HAVE and set
       SOLANA_WANT=$SOLANA_HAVE here (and in the deploy record) deliberately."

# ─────────────────────────────────────────────────────────────────────────────
step "Source revision"
GIT_COMMIT="$(git rev-parse HEAD)"
GIT_SHORT="$(git rev-parse --short HEAD)"
ok "commit $GIT_SHORT  ($(git log -1 --format=%s | cut -c1-60))"
if [[ -n "$(git status --porcelain)" ]]; then
  git status --porcelain | sed 's/^/      /'
  if [[ $ALLOW_DIRTY -eq 1 || $VERIFY_ONLY -eq 1 ]]; then
    warn "dirty worktree — deployed binary will not match commit $GIT_SHORT"
    GIT_COMMIT="$GIT_COMMIT-dirty"
  else
    die "dirty worktree. Mainnet binaries must be traceable to a commit — commit, stash, or pass --allow-dirty."
  fi
else
  ok "worktree clean"
fi

# ─────────────────────────────────────────────────────────────────────────────
step "Cluster"
info "rpc  $RPC"
GENESIS="$(solana genesis-hash -u "$RPC" 2>/dev/null || true)"
[[ -n "$GENESIS" ]] || die "cannot reach RPC at $RPC"
if [[ "$GENESIS" == "$MAINNET_GENESIS" ]]; then
  NETWORK="mainnet-beta"
  CONFIRM_PHRASE="DEPLOY MAINNET"
  ok "mainnet-beta confirmed (genesis $MAINNET_GENESIS)"
else
  [[ $REHEARSE -eq 1 ]] || die "RPC is NOT mainnet-beta (genesis $GENESIS). Refusing.
       Pass --rehearse to deploy to this cluster deliberately."
  NETWORK="non-mainnet (genesis $GENESIS)"
  CONFIRM_PHRASE="DEPLOY REHEARSAL"
  warn "REHEARSAL — not mainnet (genesis $GENESIS)"
fi
SLOT="$(solana slot -u "$RPC" 2>/dev/null || echo '?')"
info "slot $SLOT"

# ─────────────────────────────────────────────────────────────────────────────
step "Program ID consistency"
if [[ -z "$PROGRAM_KEYPAIR" ]]; then
  if [[ -f "$REPO/target/deploy/keystone_finance-mainnet-keypair.json" ]]; then
    PROGRAM_KEYPAIR="$REPO/target/deploy/keystone_finance-mainnet-keypair.json"
  else
    PROGRAM_KEYPAIR="$REPO/target/deploy/keystone_finance-keypair.json"
  fi
fi
[[ -f "$PROGRAM_KEYPAIR" ]] || die "program keypair not found: $PROGRAM_KEYPAIR (see --rotate-id)"
PROGRAM_ID="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
DECLARED_ID="$(awk -F'"' '/declare_id!/ {print $2; exit}' "$LIB_RS")"
ANCHOR_MAINNET_ID="$(awk '/^\[programs.mainnet\]/{f=1;next} /^\[/{f=0} f && /keystone_finance/ {print; exit}' "$REPO/Anchor.toml" | awk -F'"' '{print $2}')"

info "keypair       $PROGRAM_KEYPAIR"
info "program id    $PROGRAM_ID"
[[ "$DECLARED_ID" == "$PROGRAM_ID" ]] || \
  die "declare_id! in lib.rs is $DECLARED_ID but the keypair is $PROGRAM_ID — fix lib.rs and rebuild"
ok "declare_id! matches"
[[ "$ANCHOR_MAINNET_ID" == "$PROGRAM_ID" ]] || \
  die "Anchor.toml [programs.mainnet] is $ANCHOR_MAINNET_ID but the keypair is $PROGRAM_ID"
ok "Anchor.toml [programs.mainnet] matches"
PERMS="$(stat -f '%Lp' "$PROGRAM_KEYPAIR" 2>/dev/null || stat -c '%a' "$PROGRAM_KEYPAIR")"
[[ "$PERMS" == "600" ]] || warn "program keypair mode is $PERMS (want 600)"

# ─────────────────────────────────────────────────────────────────────────────
step "Build"
if [[ $SKIP_BUILD -eq 1 || $VERIFY_ONLY -eq 1 ]]; then
  [[ -f "$SO" ]] || die "no binary at $SO and build was skipped"
  warn "using existing binary (built $(date -r "$SO" '+%Y-%m-%d %H:%M'))"
else
  info "anchor build  (mainnet = no feature flags; 'devnet' feature must stay off)"
  anchor build || die "anchor build failed"
  anchor idl build -o "$IDL" >/dev/null || die "anchor idl build failed"
  ok "built $(basename "$SO") + IDL"
fi
[[ -f "$SO" ]] || die "missing $SO"
# The `devnet` feature swaps the USDC pin for a test mint. Check the bytes, not
# the build flags, so --skip-build and a stale artifact are caught too.
pin_present() {
  python3 - "$SO" "$1" <<'PY'
import sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
n = 0
for c in sys.argv[2]: n = n * 58 + A.index(c)
sys.exit(0 if n.to_bytes(32, "big") in open(sys.argv[1], "rb").read() else 1)
PY
}
pin_present 3wtMD9NVz4QvmtGw3ZvYva1BvWQzRAavC1r1tBYJJXvc \
  && die "binary pins the DEVNET test USDC mint — built with --features devnet; rebuild without it"
pin_present EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v \
  || die "binary does not pin mainnet USDC — refusing to deploy it"
ok "USDC pin is mainnet"
SO_LEN="$(wc -c < "$SO" | tr -d ' ')"
SO_HASH="$(shasum -a 256 "$SO" | awk '{print $1}')"
ok "binary  ${SO_LEN} bytes"
ok "sha256  $SO_HASH"
if [[ $SKIP_BUILD -eq 0 && $VERIFY_ONLY -eq 0 ]]; then
  cp "$IDL" "$CANONICAL_IDL"
  ok "synced idl/keystone_finance.json"
fi

# ─────────────────────────────────────────────────────────────────────────────
step "On-chain state"
SHOW="$(solana program show --output json "$PROGRAM_ID" -u "$RPC" 2>/dev/null || true)"
json_field() { awk -v k="\"$1\"" '$0 ~ k { gsub(/[",]/,""); print $2; exit }' <<<"$SHOW"; }
if [[ -n "$SHOW" ]]; then
  IS_UPGRADE=1
  ON_CHAIN_AUTH="$(json_field authority)"
  [[ "$ON_CHAIN_AUTH" == "null" ]] && ON_CHAIN_AUTH=""   # --final program
  ON_CHAIN_LEN="$(json_field dataLen)"
  ON_CHAIN_SLOT="$(json_field lastDeploySlot)"
  ok "program EXISTS — this is an UPGRADE"
  info "upgrade authority  ${ON_CHAIN_AUTH:-<none — program is FINAL>}"
  info "programdata len    ${ON_CHAIN_LEN:-?} bytes"
  info "last deploy slot   ${ON_CHAIN_SLOT:-?}"
  [[ -n "$ON_CHAIN_AUTH" ]] || die "program is immutable (no upgrade authority) — cannot upgrade"
else
  IS_UPGRADE=0
  ok "program does NOT exist — this is a FIRST DEPLOY"
fi

# ─────────────────────────────────────────────────────────────────────────────
# Dump what's on-chain and hash it against the local build. The dump is
# zero-padded out to the programdata length, so compare the leading SO_LEN bytes.
verify_onchain() {
  step "Verify on-chain binary"
  local dump="$REPO/target/deploy/.onchain-dump.so"
  solana program dump "$PROGRAM_ID" "$dump" -u "$RPC" >/dev/null || die "dump failed"
  local trimmed="$dump.trimmed"
  head -c "$SO_LEN" "$dump" > "$trimmed"
  local on_hash; on_hash="$(shasum -a 256 "$trimmed" | awk '{print $1}')"
  rm -f "$dump" "$trimmed"
  info "local     $SO_HASH"
  info "on-chain  $on_hash"
  if [[ "$on_hash" == "$SO_HASH" ]]; then
    ok "on-chain binary matches the local build byte-for-byte"
  else
    die "on-chain binary does NOT match the local build — do not proceed to bootstrap"
  fi
  solana program show "$PROGRAM_ID" -u "$RPC" | sed 's/^/      /'
}

if [[ $VERIFY_ONLY -eq 1 ]]; then
  # Verification signs nothing — don't demand the deploy key or a funded balance.
  [[ $IS_UPGRADE -eq 1 ]] || die "nothing deployed at $PROGRAM_ID to verify"
  verify_onchain
  step "IDL"
  anchor idl fetch "$PROGRAM_ID" --provider.cluster "$RPC" >/dev/null 2>&1 \
    && ok "on-chain IDL present" || warn "no on-chain IDL"
  printf '\n%sVerification complete.%s\n' "$GRN" "$RST"
  exit 0
fi

step "Deployer + cost"
[[ -f "$AUTHORITY" ]] || die "authority keypair not found: $AUTHORITY (--authority PATH)"
AUTH_PUBKEY="$(solana-keygen pubkey "$AUTHORITY")"
BAL_LAMPORTS="$(solana balance --lamports -u "$RPC" "$AUTH_PUBKEY" | awk '{print $1}')"
info "authority  $AUTH_PUBKEY"
info "balance    $(sol_of "$BAL_LAMPORTS") SOL"

if [[ $IS_UPGRADE -eq 1 && -n "${ON_CHAIN_AUTH:-}" && "$ON_CHAIN_AUTH" != "$AUTH_PUBKEY" ]]; then
  die "on-chain upgrade authority is $ON_CHAIN_AUTH but you're signing with $AUTH_PUBKEY.
       If the authority now lives in a multisig, propose the upgrade there instead:
       deploy to a buffer, then have the multisig execute the upgrade against it."
fi

if [[ -z "$MAX_LEN" ]]; then
  if [[ $IS_UPGRADE -eq 1 ]]; then MAX_LEN=""              # auto-extend handles growth
  else MAX_LEN=$((SO_LEN + HEADROOM)); fi
fi

RENT_LEN="${MAX_LEN:-$SO_LEN}"
PROGRAMDATA_RENT="$(solana rent --lamports "$((RENT_LEN + 45))" -u "$RPC" | awk '{print $3}')"
BUFFER_RENT="$(solana rent --lamports "$((SO_LEN + 37))" -u "$RPC" | awk '{print $3}')"
if [[ $IS_UPGRADE -eq 1 ]]; then
  # Buffer rent is refunded into the authority when the upgrade lands.
  NEED=$((BUFFER_RENT + 200000000))
  info "programdata rent (already paid)  $(sol_of "$PROGRAMDATA_RENT") SOL"
  info "buffer rent (refunded on land)   $(sol_of "$BUFFER_RENT") SOL"
else
  NEED=$((PROGRAMDATA_RENT + BUFFER_RENT + 500000000))
  info "programdata rent (${RENT_LEN} bytes) $(sol_of "$PROGRAMDATA_RENT") SOL  ${DIM}(locked, recoverable only by closing the program)${RST}"
  info "buffer rent (refunded on land)   $(sol_of "$BUFFER_RENT") SOL"
fi
info "priority fee                     ${PRIORITY_FEE} µlamports/CU"
info "recommended balance              $(sol_of "$NEED") SOL"
if [[ "$BAL_LAMPORTS" -lt "$NEED" ]]; then
  die "insufficient balance: have $(sol_of "$BAL_LAMPORTS") SOL, want ~$(sol_of "$NEED") SOL"
fi
ok "balance sufficient"

# ─────────────────────────────────────────────────────────────────────────────
step "Summary"
cat <<EOF
      network        $NETWORK
      program id     $PROGRAM_ID
      action         $([[ $IS_UPGRADE -eq 1 ]] && echo "UPGRADE existing program" || echo "FIRST DEPLOY (program keypair signs)")
      binary         $SO_LEN bytes · sha256 ${SO_HASH:0:16}…
      commit         $GIT_COMMIT
      authority      $AUTH_PUBKEY
      max-len        ${MAX_LEN:-<auto-extend>}
      priority fee   $PRIORITY_FEE µlamports/CU
      idl            $([[ $SKIP_IDL -eq 1 ]] && echo "skipped" || echo "init/upgrade after deploy")
EOF

if [[ $CHECK_ONLY -eq 1 ]]; then
  printf '\n%sPreflight passed. No transaction sent (--check).%s\n' "$GRN" "$RST"
  printf 'Re-run without --check to deploy.\n'
  exit 0
fi

confirm "$CONFIRM_PHRASE" "This spends real SOL and puts code on $NETWORK."

# ─────────────────────────────────────────────────────────────────────────────
step "Deploy"
mkdir -p "$REPO/deployments/logs" "$REPO/deployments/buffers"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$REPO/deployments/logs/deploy-$STAMP.log"

# Use a buffer keypair we control rather than the CLI's random ephemeral one.
# If the deploy dies mid-upload, resuming is `--buffer <this file>` instead of
# recovering a 12-word seed phrase out of the scrollback.
if [[ -z "$BUFFER" ]]; then
  BUFFER="$REPO/deployments/buffers/buffer-$STAMP.json"
  solana-keygen new --no-bip39-passphrase --silent --outfile "$BUFFER"
  chmod 600 "$BUFFER"
  info "buffer keypair $(solana-keygen pubkey "$BUFFER")"
  info "               ${BUFFER#$REPO/}"
else
  info "resuming into buffer $BUFFER"
fi

DEPLOY_ARGS=(
  program deploy "$SO"
  --url "$RPC"
  --keypair "$AUTHORITY"
  --upgrade-authority "$AUTHORITY"
  --program-id "$PROGRAM_KEYPAIR"
  --with-compute-unit-price "$PRIORITY_FEE"
  --max-sign-attempts 60
  --use-rpc
  --commitment confirmed
)
[[ -n "$MAX_LEN" ]] && DEPLOY_ARGS+=(--max-len "$MAX_LEN")
DEPLOY_ARGS+=(--buffer "$BUFFER")

info "solana ${DEPLOY_ARGS[*]}"
info "log → $LOG"
set +e
solana "${DEPLOY_ARGS[@]}" 2>&1 | tee "$LOG"
DEPLOY_RC=${PIPESTATUS[0]}
set -e

if [[ $DEPLOY_RC -ne 0 ]]; then
  cat >&2 <<EOF

${RED}Deploy failed (exit $DEPLOY_RC).${RST}
A partial deploy leaves the buffer on-chain holding ~$(sol_of "$BUFFER_RENT") SOL of rent.
Resume — don't retry blind, and don't abandon it:

  scripts/mainnet/deploy-mainnet.sh --skip-build --allow-dirty \\
    --buffer ${BUFFER#$REPO/}

Already-uploaded chunks are kept, so a resume is cheap. To inspect or abandon:

  solana program show --buffers --keypair "$AUTHORITY" -u "$RPC"
  solana program close $(solana-keygen pubkey "$BUFFER" 2>/dev/null) --keypair "$AUTHORITY" -u "$RPC"   # refunds rent

Full log: $LOG
EOF
  exit $DEPLOY_RC
fi
DEPLOY_SIG="$(awk '/^Signature:/ {print $2; exit}' "$LOG")"
ok "deploy landed${DEPLOY_SIG:+  sig $DEPLOY_SIG}"

# ─────────────────────────────────────────────────────────────────────────────
verify_onchain

# ─────────────────────────────────────────────────────────────────────────────
step "Deployment record"
RECORD="$REPO/deployments/mainnet-$STAMP.json"
cat > "$RECORD" <<EOF
{
  "network": "$NETWORK",
  "programId": "$PROGRAM_ID",
  "action": "$([[ $IS_UPGRADE -eq 1 ]] && echo upgrade || echo initial-deploy)",
  "deployedAt": "$STAMP",
  "gitCommit": "$GIT_COMMIT",
  "binary": { "path": "target/deploy/keystone_finance.so", "bytes": $SO_LEN, "sha256": "$SO_HASH" },
  "maxLen": "${MAX_LEN:-auto}",
  "upgradeAuthority": "$AUTH_PUBKEY",
  "deploySignature": "${DEPLOY_SIG:-}",
  "rpc": "$RPC",
  "anchorCli": "$ANCHOR_HAVE",
  "solanaCli": "$(solana --version | awk '{print $2}')",
  "log": "deployments/logs/deploy-$STAMP.log"
}
EOF
ok "wrote ${RECORD#$REPO/}"

# ─────────────────────────────────────────────────────────────────────────────
step "On-chain IDL"
IDL_FAILED=0
if [[ $SKIP_IDL -eq 1 ]]; then
  warn "skipped (--skip-idl)"
else
  # A freshly deployed program isn't invocable until the next slot, and the RPC
  # can lag past that. `anchor idl init` invokes the program, so it fails with
  # "Program is not deployed" if we go straight at it. Wait, then retry.
  DEPLOY_SLOT="$(solana program show --output json "$PROGRAM_ID" -u "$RPC" 2>/dev/null \
    | awk '/"lastDeploySlot"/ { gsub(/[",]/,""); print $2; exit }')"
  for _ in $(seq 1 30); do
    CUR_SLOT="$(solana slot -u "$RPC" 2>/dev/null || echo 0)"
    [[ -n "${DEPLOY_SLOT:-}" && "$CUR_SLOT" -gt $((DEPLOY_SLOT + 1)) ]] && break
    sleep 2
  done
  if [[ -n "${DEPLOY_SLOT:-}" && "${CUR_SLOT:-0}" -gt "$DEPLOY_SLOT" ]]; then
    info "program visible (deploy slot $DEPLOY_SLOT, now $CUR_SLOT)"
  else
    warn "could not confirm program visibility (deploy slot ${DEPLOY_SLOT:-?}, now ${CUR_SLOT:-?}) — RPC may be lagging"
  fi

  if anchor idl fetch "$PROGRAM_ID" --provider.cluster "$RPC" >/dev/null 2>&1; then
    IDL_CMD=(anchor idl upgrade "$PROGRAM_ID")
    info "IDL account exists → upgrade"
  else
    IDL_CMD=(anchor idl init "$PROGRAM_ID")
    info "no IDL account → init"
  fi
  IDL_OK=0
  for attempt in 1 2 3; do
    if "${IDL_CMD[@]}" -f "$IDL" \
         --provider.cluster "$RPC" --provider.wallet "$AUTHORITY" 2>&1 | tail -3; then
      IDL_OK=1; break
    fi
    warn "IDL attempt $attempt failed — retrying in 15s"
    sleep 15
  done
  if [[ $IDL_OK -eq 1 ]]; then
    ok "on-chain IDL current"
  else
    IDL_FAILED=1
    warn "IDL not written. The PROGRAM IS LIVE and the record is saved — only the"
    warn "on-chain IDL is missing. Retry it standalone (safe to repeat):"
    warn "  ${IDL_CMD[*]} -f $IDL --provider.cluster $RPC --provider.wallet $AUTHORITY"
  fi
fi

# ─────────────────────────────────────────────────────────────────────────────
if [[ -n "$TRANSFER_AUTHORITY" ]]; then
  step "Transfer upgrade authority"
  warn "after this, only $TRANSFER_AUTHORITY can upgrade the program"

  # `initialize` is gated on the upgrade authority, so handing it over before the
  # vault exists means initialize -- and every parameter after it -- has to be
  # driven as multisig transactions over an empty vault. That is a lot of
  # ceremony on a one-shot instruction, and easy to walk into by passing
  # --transfer-authority on the deploy run itself.
  VAULT_EXISTS=$(npx tsx -e '
    import { Connection, PublicKey } from "@solana/web3.js";
    const pid = new PublicKey(process.argv[1]);
    const [v] = PublicKey.findProgramAddressSync([Buffer.from("vault")], pid);
    new Connection(process.argv[2], "confirmed").getAccountInfo(v)
      .then(a => console.log(a ? "yes" : "no")).catch(() => console.log("unknown"));
  ' "$PROGRAM_ID" "$RPC" 2>/dev/null || echo unknown)

  if [[ "$VAULT_EXISTS" == "no" ]]; then
    warn "the vault is NOT initialized yet."
    warn "  initialize requires the upgrade authority, so after this transfer only"
    warn "  $TRANSFER_AUTHORITY can create the vault and set its parameters."
    warn "  The usual order is: deploy -> initialize + arm -> THEN hand over."
    warn "  There is no race to initialize; the authority gate already prevents it."
    confirm "TRANSFER BEFORE INIT" "Transfer anyway, and drive initialize from the multisig?"
  fi

  confirm "TRANSFER AUTHORITY" "Hand upgrade authority to $TRANSFER_AUTHORITY?"
  # A Squads/multisig PDA can't sign a raw CLI transaction, so the new-authority
  # signer check has to be waived. Typo the pubkey here and the program is
  # unupgradeable forever — it was echoed above for exactly that reason.
  solana program set-upgrade-authority "$PROGRAM_ID" \
    --new-upgrade-authority "$TRANSFER_AUTHORITY" \
    --skip-new-upgrade-authority-signer-check \
    --keypair "$AUTHORITY" -u "$RPC" || die "set-upgrade-authority failed"
  NEW_AUTH="$(solana program show --output json "$PROGRAM_ID" -u "$RPC" \
    | awk '/"authority"/ { gsub(/[",]/,""); print $2; exit }')"
  [[ "$NEW_AUTH" == "$TRANSFER_AUTHORITY" ]] \
    || die "authority is $NEW_AUTH, expected $TRANSFER_AUTHORITY"
  ok "upgrade authority → $TRANSFER_AUTHORITY (confirmed on-chain)"
  warn "the IDL authority is separate — move it too:"
  warn "  anchor idl set-authority --program-id $PROGRAM_ID --new-authority $TRANSFER_AUTHORITY --provider.cluster $RPC"
fi

# ─────────────────────────────────────────────────────────────────────────────
if [[ $IDL_FAILED -eq 1 ]]; then
  BANNER="${YLW}${B}Program deployed and verified — ON-CHAIN IDL PENDING (see above).${RST}"
else
  BANNER="${GRN}${B}Deploy complete: program live, binary verified, IDL current.${RST}"
fi

cat <<EOF

$BANNER

  program   $PROGRAM_ID
  explorer  https://solscan.io/account/$PROGRAM_ID
  record    ${RECORD#$REPO/}

Next:
  1. Confirm the oracles are readable right now
       SOLANA_RPC_URL=$RPC npm run oracle:doctor
  2. Read SOL-PERP's asset id off the live PerpAssetMap — init refuses to guess it
       npm run phoenix:asset-id            # prints the export line
  3. Dry-run the vault bootstrap, read every planned tx
       DRY_RUN=1 SOLANA_RPC_URL=$RPC WALLET_PATH=<admin> KEEPER_PUBKEY=<keeper> \\
         PHOENIX_PERP_ASSET_ID=<id> npm run init
  4. Run it for real (initialize → phoenix → oracles → lending → keeper)
  5. Bound the rebalancer — initialize leaves the clip and the position cap at
     0, which means UNCLIPPED and UNCAPPED. Do it BEFORE the handover below:
     afterwards each one costs a multisig transaction.
       npm run phoenix:capacity
       DRY_RUN=1 npm run params:set -- --clip=auto --max-position-lots=<lots>
       CONFIRM=1 npm run params:set -- --clip=auto --max-position-lots=<lots>
       npm run freeze:check
  6. Hand upgrade authority + admin to the multisig
       scripts/mainnet/deploy-mainnet.sh --verify-only     # re-verify anytime
       ... then transfer_admin → accept_admin (two-step)

EOF

exit $IDL_FAILED
