#!/bin/zsh
set -e
pid="$(launchctl list com.spectral.local 2>/dev/null | awk '/"PID"/ {gsub(";","",$3); print $3; exit}')"
if [[ "$pid" == <-> ]]; then kill -TERM "$pid"; fi
launchctl remove com.spectral.local 2>/dev/null || true
