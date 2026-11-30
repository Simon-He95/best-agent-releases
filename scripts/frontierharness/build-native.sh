#!/bin/bash
set -euo pipefail

: "${FH_ROOT:?FH_ROOT is required}"
mkdir -p "$FH_ROOT/native"
cd source
python3 scripts/pack-cli-native.py "$FH_ROOT/native" --fetch-opentui "$FH_ROOT/opentui"
ls -l "$FH_ROOT/native"
