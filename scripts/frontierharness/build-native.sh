#!/bin/bash
set -euo pipefail

: "${FH_ROOT:?FH_ROOT is required}"
mkdir -p "$FH_ROOT/native"

cd source
corepack install
pnpm install --frozen-lockfile
# The benchmark relay imports the provider transport helpers from the source tree.
pnpm build
python3 scripts/pack-cli-native.py "$FH_ROOT/native" --fetch-opentui "$FH_ROOT/opentui"
ls -l "$FH_ROOT/native"
