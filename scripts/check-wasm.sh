#!/usr/bin/env bash
set -euo pipefail

CONTRACTS_DIR="$(cd "$(dirname "$0")/../contracts" && pwd)"
MAX_SIZE_BYTES="${WASM_MAX_SIZE_BYTES:-65536}"
TARGET_DIR="${WASM_TARGET_DIR:-$CONTRACTS_DIR/target/wasm32v1-none/release}"
SKIP_BUILD="${SKIP_WASM_BUILD:-0}"
FAILED=0

if [ "$SKIP_BUILD" != "1" ]; then
  # Build all contracts in the workspace
  echo "Building Soroban contracts..."
  cargo build --manifest-path "$CONTRACTS_DIR/Cargo.toml" \
    --target wasm32v1-none --release 2>&1
fi

shopt -s nullglob
WASM_FILES=("$TARGET_DIR"/*.wasm)
shopt -u nullglob

if [ "${#WASM_FILES[@]}" -eq 0 ]; then
  echo "No WASM files found in $TARGET_DIR"
  exit 1
fi

echo ""
echo "WASM Binary Size Summary (budget: ${MAX_SIZE_BYTES} bytes / 64 KB)"
printf '%-40s %14s %10s   %s\n' "Contract" "Size (bytes)" "Budget %" "Status"
printf '%s\n' "--------------------------------------------------------------------------------"

for WASM in "${WASM_FILES[@]}"; do
  NAME=$(basename "$WASM")
  SIZE_BYTES=$(wc -c < "$WASM" | tr -d '[:space:]')
  PCT=$(awk -v s="$SIZE_BYTES" -v m="$MAX_SIZE_BYTES" 'BEGIN { printf "%.1f%%", (m > 0 ? (s * 100.0 / m) : 0) }')

  # Validate WASM magic bytes (\0asm -> 0061736d)
  MAGIC=$(od -An -tx1 -N4 "$WASM" | tr -d '[:space:]')
  if [ "$MAGIC" != "0061736d" ]; then
    printf '%-40s %14s %10s   %s\n' "$NAME" "$SIZE_BYTES" "$PCT" "FAIL (invalid WASM magic bytes)"
    FAILED=1
    continue
  fi

  # Exact byte size check against Soroban 64 KB (65,536 bytes) ledger upload budget
  if [ "$SIZE_BYTES" -gt "$MAX_SIZE_BYTES" ]; then
    printf '%-40s %14s %10s   %s\n' "$NAME" "$SIZE_BYTES" "$PCT" "FAIL (exceeds ${MAX_SIZE_BYTES} bytes)"
    FAILED=1
  else
    printf '%-40s %14s %10s   %s\n' "$NAME" "$SIZE_BYTES" "$PCT" "PASS"
  fi
done

printf '%s\n' "--------------------------------------------------------------------------------"
echo ""

if [ "$FAILED" -ne 0 ]; then
  echo "One or more WASM checks failed."
  exit 1
fi

echo "All WASM checks passed."
