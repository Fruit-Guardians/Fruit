#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

echo "[hygiene] 1/4 Checking for hardcoded secrets in tracked source/config..."
if grep -rnE "BENCHMARK_TOKEN\s*=\s*[0-9a-f-]{16,}|sk-[a-zA-Z0-9]{20,}|-----BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY-----" \
  src config docker scripts skills docs 2>/dev/null; then
  echo "ERROR: Potential hardcoded secret or private key detected!" >&2
  exit 1
fi

echo "[hygiene] 2/4 Checking SOP byte budgets (<= 1536 bytes each)..."
for f in skills/*.md; do
  size=$(wc -c < "$f")
  if (( size > 1536 )); then
    echo "ERROR: $f exceeds 1536 bytes (${size} bytes)" >&2
    exit 1
  fi
done

echo "[hygiene] 3/4 Validating shell scripts with bash -n..."
for f in docker/entrypoint.sh scripts/*.sh .githooks/*; do
  [[ -f "$f" ]] || continue
  bash -n "$f"
done

echo "[hygiene] 4/4 Compiling Python micro-sensor tools..."
python3 -m py_compile tools/*.py

echo "[hygiene] All checks passed."
