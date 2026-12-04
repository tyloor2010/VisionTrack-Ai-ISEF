#!/usr/bin/env bash
set -euo pipefail

if command -v gcc >/dev/null 2>&1; then
  stdcxx="$(gcc -print-file-name=libstdc++.so.6)"
  if [[ -f "$stdcxx" ]]; then
    export LD_LIBRARY_PATH="$(dirname "$stdcxx")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
fi

exec "$@"
