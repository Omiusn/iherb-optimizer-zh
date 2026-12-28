#!/usr/bin/env bash
# Run the complete offline test suite.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node tests/test_logic.js extension/content.js
node tests/test_inject.js extension/inject-main.js
node tests/test_opt.js extension/content.js
node --max-old-space-size=3072 tests/test_suite.js extension/content.js
node tests/test_wasm.js extension/content.js extension/optimizer_core.wasm
node --max-old-space-size=3072 tests/test_manual_exact.js extension/content.js
node --max-old-space-size=3072 tests/test_oracle_v28.js extension/content.js extension/optimizer_core.wasm
node --max-old-space-size=3072 tests/test_v281_regression.js extension/content.js extension/inject-main.js extension/optimizer_core.wasm
node --max-old-space-size=3072 tests/test_v282_coupon_eligibility.js extension/content.js
node --max-old-space-size=3072 tests/test_v283_audit_fixes.js extension/content.js extension/inject-main.js extension/optimizer_core.wasm
node --max-old-space-size=3072 tests/test_v284_scope_region.js extension/content.js
