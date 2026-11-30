#!/bin/bash
set -euo pipefail

: "${FH_ROOT:?FH_ROOT is required}"
mkdir -p "$FH_ROOT/native" "$FH_ROOT/runtime/bin"
npm install --global --prefix "$FH_ROOT/runtime" --no-fund --no-audit pnpm@10.34.9
export PATH="$FH_ROOT/runtime/bin:$PATH"
pnpm --version

cd source
pnpm install --frozen-lockfile
# The benchmark relay imports the provider transport helpers from the source tree.
pnpm build
python3 scripts/pack-cli-native.py "$FH_ROOT/native" --fetch-opentui "$FH_ROOT/opentui"
ls -l "$FH_ROOT/native"
