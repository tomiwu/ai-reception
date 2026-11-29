#!/usr/bin/env bash
# Quick checks for the Stop hook. Keep this short. The full gate is .sandcastle/checks.json.
set -euo pipefail
# Before the scaffold issue lands, there is no package.json. Then there is nothing to check.
[ -f package.json ] || exit 0
[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null
npm run --silent format:check
npm run --silent typecheck
npm run --silent lint
