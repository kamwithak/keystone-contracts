#!/bin/bash
set -e

# Prefer rustup's cargo (in ~/.cargo/bin) so `cargo +toolchain` works for Anchor/SBF.
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

REPO="$(cd "$(dirname "$0")" && pwd)"
FEATURES="${1:-}"  # Optional: pass "devnet" as first arg for devnet builds

if [ -n "$FEATURES" ]; then
  echo "=== Building with features: $FEATURES ==="
  FEATURE_FLAGS="--features $FEATURES"
else
  echo "=== Building (no extra features) ==="
  FEATURE_FLAGS=""
fi

echo ""
echo "=== Building keystone-finance (ksUSD vault) ==="
cargo-build-sbf --manifest-path "$REPO/programs/keystone-finance/Cargo.toml" $FEATURE_FLAGS

echo ""
echo "=== Build complete ==="
ls -lh "$REPO/target/deploy/keystone_"*.so 2>/dev/null || echo "(no .so artifacts yet)"
