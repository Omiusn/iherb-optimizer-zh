#!/usr/bin/env bash
# Rebuild the Rust optimizer core to WebAssembly and copy it into extension/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/optimizer-core"

if [ -d "${CARGO_HOME:-$HOME/.cargo}/bin" ]; then
  export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
fi

rustup target add wasm32-unknown-unknown
cargo build --target wasm32-unknown-unknown --release
cp target/wasm32-unknown-unknown/release/iherb_optimizer_core.wasm "$ROOT/extension/optimizer_core.wasm"
echo "updated $ROOT/extension/optimizer_core.wasm"
