#!/usr/bin/env bash
# 跨平台（macOS / Linux / WSL2）免 sudo、零 /opt 硬编码的 Tier 1 通用工具对齐脚本：
# - 清单严格以 `config/tools.yaml` 为单一事实源（绝不在此脚本中重复硬编码包名）；
# - 所有产物统一落盘在 `$HOME/.local/share/fruit-tools` 并软链至 `$HOME/.local/bin`；
# - `$HOME/.local` 默认位于 Fruit 原生 OS 沙箱（Linux bwrap / macOS Seatbelt）的只读白名单内，沙箱内外天然一致；
# - `--check`（默认）：只做离线状态体检；
# - `--install`：智能补缺（仅安装宿主机所有已探测 Python 中确实缺失的 `portable: true` 包，零重复占用）；
# - `--install --full`：在 `~/.local/share/fruit-tools/venv` 内安装完整自包含便携集合。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="${ROOT_DIR}/config/tools.yaml"

MODE="check"
FULL_INSTALL="false"
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --install) MODE="install" ;;
    --full) FULL_INSTALL="true" ;;
    -h|--help)
      cat <<'EOF'
Usage: bash scripts/setup_tools.sh [--check | --install [--full]]

Zero-sudo, zero-/opt setup driven directly by config/tools.yaml:
  - Target root : $HOME/.local/share/fruit-tools
  - CLI symlinks: $HOME/.local/bin
  - Managed set : portable: true entries in config/tools.yaml

Options:
  --check     Read-only audit of current tool readiness (default, offline)
  --install   Install only missing portable Tier 1 tools into ~/.local (smart minimal)
  --full      With --install, populate a full self-contained venv regardless of host Pythons
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --check, --install, or --install --full)" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "${MANIFEST}" ]]; then
  echo "[setup] ERROR: Manifest not found at ${MANIFEST}" >&2
  exit 1
fi

TOOLS_ROOT="${HOME}/.local/share/fruit-tools"
BIN_DIR="${HOME}/.local/bin"
VENV_DIR="${TOOLS_ROOT}/venv"

# 选择最适合 Tier 1 Python 科学/ONNX 轮子（如 ddddocr/onnxruntime/playwright）的宿主机 Python 解释器：
# 优先 3.12 -> 3.13 -> 3.11 -> 3.14 -> 默认 python3（避免过新版本缺少预编译 wheel）
pick_python() {
  for py in python3.12 python3.13 python3.11 python3.14 python3; do
    if command -v "$py" >/dev/null 2>&1; then
      command -v "$py"
      return 0
    fi
  done
  return 1
}

# 零外部依赖解析 config/tools.yaml（即使尚未 npm install 也能直接读取单一事实源）
read_manifest_field() {
  local query="$1"
  python3 - "${MANIFEST}" "${query}" <<'PY'
import sys

manifest_path, query = sys.argv[1], sys.argv[2]
section = None
items = {"cli": [], "python": []}
cur = None

with open(manifest_path, "r", encoding="utf-8") as fh:
    for raw in fh:
        line = raw.rstrip("\n")
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if not line.startswith(" "):
            section = stripped.rstrip(":")
            cur = None
            continue
        if section not in items:
            continue
        if line.startswith("  - "):
            cur = {}
            items[section].append(cur)
            k, _, v = stripped[2:].partition(":")
            cur[k.strip()] = v.strip().strip('"').strip("'")
        elif line.startswith("    ") and cur is not None and ":" in stripped:
            k, _, v = stripped.partition(":")
            cur[k.strip()] = v.strip().strip('"').strip("'")

if query == "portable_pairs":
    for x in items["python"]:
        if x.get("portable") == "true" and x.get("import") and x.get("pip"):
            print(f"{x['import']}={x['pip']}")
elif query == "portable_pip":
    print(" ".join(x["pip"] for x in items["python"] if x.get("portable") == "true" and x.get("pip")))
elif query == "portable_imports":
    print(" ".join(x["import"] for x in items["python"] if x.get("portable") == "true" and x.get("import")))
elif query == "portable_cli":
    print(" ".join(x["name"] for x in items["cli"] if x.get("portable") == "true" and x.get("name")))
elif query == "tier1_cli":
    print(" ".join(x["name"] for x in items["cli"] if x.get("tier") == "1" and x.get("hosted") == "true"))
PY
}

# 扫描宿主机所有已装 Python（python3 / fruit-venv / python3.14~3.11），筛选出真正缺失的 portable pip 包
resolve_missing_portable_pip() {
  local pairs
  pairs="$(read_manifest_field portable_pairs)"
  local candidates=()
  for py in python3 "${VENV_DIR}/bin/python3" python3.14 python3.13 python3.12 python3.11; do
    if command -v "$py" >/dev/null 2>&1; then
      candidates+=("$(command -v "$py")")
    elif [[ -x "$py" ]]; then
      candidates+=("$py")
    fi
  done

  python3 - "${pairs}" "${candidates[@]}" <<'PY'
import json, os, subprocess, sys

pairs = [line.split("=", 1) for line in sys.argv[1].splitlines() if "=" in line]
mods = [m for m, _ in pairs]
seen_real = set()
present = set()

probe_code = (
    "import importlib.util,json,sys;"
    "print(json.dumps([m for m in sys.argv[1:] if importlib.util.find_spec(m) is not None]))"
)

for py in sys.argv[2:]:
    try:
        real = os.path.realpath(py)
    except OSError:
        real = py
    if real in seen_real:
        continue
    seen_real.add(real)
    try:
        out = subprocess.check_output([py, "-c", probe_code, *mods], stderr=subprocess.DEVNULL, timeout=4).decode().strip()
        for m in json.loads(out):
            present.add(m)
    except Exception:
        pass

missing_pips = [pip for mod, pip in pairs if mod not in present]
print(" ".join(missing_pips))
PY
}

check_status() {
  echo "Fruit Tool Manifest Check (source=${MANIFEST})"
  echo "────────────────────────────────────────────────────────"
  local py_venv="${VENV_DIR}/bin/python3"
  local tier1_bins
  tier1_bins="$(read_manifest_field tier1_cli)"
  for bin in ${tier1_bins}; do
    if command -v "$bin" >/dev/null 2>&1; then
      printf "  [OK]   %-14s -> %s\n" "$bin" "$(command -v "$bin")"
    else
      printf "  [MISS] %-14s\n" "$bin"
    fi
  done
  if [[ -x "${py_venv}" ]]; then
    local imports
    imports="$(read_manifest_field portable_imports)"
    echo "  [OK]   fruit-venv     -> ${py_venv}"
    "${py_venv}" -c 'import importlib.util,sys; mods=sys.argv[1:]; ok=[m for m in mods if importlib.util.find_spec(m)]; print("         venv libs      ->", ok)' ${imports}
  else
    echo "  [INFO] fruit-venv     -> not created yet (${VENV_DIR})"
  fi
  local missing_pip
  missing_pip="$(resolve_missing_portable_pip)"
  if [[ -n "${missing_pip}" ]]; then
    echo "  [MISS] portable py    -> ${missing_pip} (run: bash scripts/setup_tools.sh --install)"
  else
    echo "  [OK]   portable py    -> all manifest portable Python libs present across host Pythons"
  fi
  if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
    echo "  [WARN] ${BIN_DIR} is not in PATH — add: export PATH=\"\$HOME/.local/bin:\$PATH\""
  fi
}

install_tools() {
  mkdir -p "${TOOLS_ROOT}" "${BIN_DIR}"
  local portable_cli target_pip
  portable_cli="$(read_manifest_field portable_cli)"
  if [[ "${FULL_INSTALL}" == "true" ]]; then
    target_pip="$(read_manifest_field portable_pip)"
  else
    target_pip="$(resolve_missing_portable_pip)"
  fi

  # 1. 便携免编译 CLI（如 phpggc）
  if [[ " ${portable_cli} " == *" phpggc "* ]]; then
    if command -v php >/dev/null 2>&1; then
      if [[ ! -x "${TOOLS_ROOT}/phpggc/phpggc" ]]; then
        echo "[setup] Installing phpggc into ${TOOLS_ROOT}/phpggc..."
        local tmp_tgz="${TOOLS_ROOT}/phpggc.tar.gz"
        curl -fsSL --retry 3 https://github.com/ambionics/phpggc/archive/refs/heads/master.tar.gz -o "${tmp_tgz}"
        rm -rf "${TOOLS_ROOT}/phpggc"
        mkdir -p "${TOOLS_ROOT}/phpggc"
        tar -xzf "${tmp_tgz}" -C "${TOOLS_ROOT}/phpggc" --strip-components=1
        rm -f "${tmp_tgz}"
        chmod +x "${TOOLS_ROOT}/phpggc/phpggc"
      else
        echo "[setup] phpggc already present at ${TOOLS_ROOT}/phpggc/phpggc"
      fi
      ln -sf "${TOOLS_ROOT}/phpggc/phpggc" "${BIN_DIR}/phpggc"
    else
      echo "[setup] Skipping phpggc (php runtime not found in PATH; install php via brew/apt first)"
    fi
  fi

  # 2. 独立用户级 Python venv（按需仅装缺失包，或 --full 装齐整套；自动被 capabilities.ts 与 OS 沙箱发现）
  if [[ -n "${target_pip}" ]]; then
    local base_py
    if ! base_py="$(pick_python)"; then
      echo "[setup] ERROR: No python3 interpreter found in PATH" >&2
      exit 1
    fi
    if [[ ! -x "${VENV_DIR}/bin/python3" ]]; then
      echo "[setup] Creating isolated Python venv (${base_py}) at ${VENV_DIR}..."
      "${base_py}" -m venv "${VENV_DIR}"
    fi
    # macOS 避坑：badsecrets >= 1.1 引入的 blasthttp 仅发布 Linux 轮子，在 macOS 会触发 Rust 源码编译失败；
    # 锁定 badsecrets<1.1（纯 Python httpx 依赖）即可在 Apple Silicon / Intel 上零编译直接安装。
    if [[ "$(uname -s)" == "Darwin" ]]; then
      target_pip="$(echo " ${target_pip} " | sed 's/ badsecrets / badsecrets<1.1 /g' | xargs)"
    fi
    echo "[setup] Installing Python packages from config/tools.yaml (full=${FULL_INSTALL}): ${target_pip}"
    "${VENV_DIR}/bin/python3" -m pip install --upgrade pip >/dev/null
    # shellcheck disable=SC2086
    "${VENV_DIR}/bin/python3" -m pip install ${target_pip}
  else
    echo "[setup] All portable Python packages from config/tools.yaml are already present across host Pythons."
  fi

  if [[ -x "${VENV_DIR}/bin/badsecrets" ]]; then
    ln -sf "${VENV_DIR}/bin/badsecrets" "${BIN_DIR}/badsecrets"
  fi

  echo "[setup] Done. Verify with: npm run doctor"
  if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
    echo "[setup] NOTE: Add ${BIN_DIR} to your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\""
  fi
}

if [[ "${MODE}" == "install" ]]; then
  install_tools
else
  check_status
fi
