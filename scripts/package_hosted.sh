#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_TAG="${1:-fruit-hosted:v0.3.0}"
OUT_TAR="${2:-${ROOT_DIR}/fruit-hosted.tar.gz}"
MAX_BYTES=$((3 * 1024 * 1024 * 1024)) # 3.0 GiB hard limit on gzip-9 .tar.gz

echo "[1/4] Checking for forbidden secrets or artifacts in repository..."
for forbidden in ".env" ".env.local" "*.ovpn"; do
  if find "${ROOT_DIR}" -maxdepth 2 -name "${forbidden}" -print -quit | grep -q .; then
    echo "ERROR: Found sensitive file matching '${forbidden}' in ${ROOT_DIR}. Remove before packaging!" >&2
    exit 1
  fi
done

if grep -rnE "BENCHMARK_TOKEN\s*=\s*[0-9a-f-]{16,}|sk-[a-zA-Z0-9]{20,}" "${ROOT_DIR}/config" "${ROOT_DIR}/src" "${ROOT_DIR}/docker" 2>/dev/null; then
  echo "ERROR: Potential hardcoded token or API key detected in source/config!" >&2
  exit 1
fi

echo "[2/4] Building linux/amd64 Docker image (${IMAGE_TAG})..."
docker build --platform linux/amd64 -f "${ROOT_DIR}/docker/Dockerfile.hosted" -t "${IMAGE_TAG}" "${ROOT_DIR}"

echo "[3/4] Exporting gzip-9 tarball to ${OUT_TAR}..."
docker save "${IMAGE_TAG}" | gzip -9 > "${OUT_TAR}"

echo "[4/4] Verifying tarball size <= 3.0 GiB..."
ACTUAL_BYTES=$(wc -c < "${OUT_TAR}")
ACTUAL_MB=$((ACTUAL_BYTES / 1024 / 1024))
echo "Tarball size: ${ACTUAL_MB} MiB (${ACTUAL_BYTES} bytes)"

if (( ACTUAL_BYTES > MAX_BYTES )); then
  echo "ERROR: ${OUT_TAR} exceeds 3.0 GiB limit (${ACTUAL_MB} MiB > 3072 MiB)!" >&2
  exit 1
fi

echo "OK: Hosted image package verified and ready at ${OUT_TAR}"
