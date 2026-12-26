#!/usr/bin/env bash
set -euo pipefail

export NODE_ENV="${NODE_ENV:-production}"
export FRUIT_PLAYWRIGHT_NO_SANDBOX="true"

if [[ "${TSECBENCH_HOSTED:-false}" == "true" ]]; then
  if [[ -n "${NO_PROXY:-}" ]]; then
    export NO_PROXY="${NO_PROXY},.tsecbench.gw,127.0.0.1,localhost"
  else
    export NO_PROXY=".tsecbench.gw,127.0.0.1,localhost"
  fi
fi

exec node /app/dist/runners/cli.js "$@"
