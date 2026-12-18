#!/usr/bin/env bash
# Run the complete offline test suite.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node tests/test_logic.js extension/content.js
node tests/test_inject.js extension/inject-main.js
node tests/test_opt.js extension/content.js
node tests/test_suite.js extension/content.js
node tests/test_wasm.js extension/content.js extension/optimizer_core.wasm
