#!/bin/zsh
set -e
cd -- "$(dirname -- "$0")"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if curl -fsS http://127.0.0.1:4317/api/config >/dev/null 2>&1; then
  open http://127.0.0.1:4317
  exit 0
fi
( for i in {1..20}; do if curl -fsS http://127.0.0.1:4317/api/config >/dev/null 2>&1; then open http://127.0.0.1:4317; exit; fi; sleep .25; done ) &
exec node server.mjs
