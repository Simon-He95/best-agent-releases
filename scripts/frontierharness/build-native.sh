#!/bin/bash
set -euo pipefail

: "${FH_ROOT:?FH_ROOT is required}"
script_root=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$FH_ROOT/native"
cd source
python3 scripts/pack-cli-native.py "$FH_ROOT/native" --fetch-opentui "$FH_ROOT/opentui"
rustc --edition 2021 -O "$script_root/native-loopback-proxy.rs" -o "$FH_ROOT/native/loopback-proxy"
ls -l "$FH_ROOT/native"
