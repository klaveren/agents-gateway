#!/bin/zsh
# Testes da política da ponte do app (funções puras, sem WebKit).
set -e
cd "$(dirname "$0")"
OUT="$(mktemp -d)"
cp BridgePolicy.swift "$OUT/BridgePolicy.swift"
cp BridgePolicyTests.swift "$OUT/main.swift"
swiftc "$OUT/BridgePolicy.swift" "$OUT/main.swift" -o "$OUT/test"
"$OUT/test"
rm -rf "$OUT"
