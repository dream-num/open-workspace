#!/bin/bash
set -euo pipefail
export GTK_MODULES=gail:atk-bridge
export NO_AT_BRIDGE=0
export ACCESSIBILITY_ENABLED=1
export XDG_CURRENT_DESKTOP=GNOME
export LC_ALL=C.UTF-8
mkdir -p "$RUNNER_TEMP/vat18"
export VAT18_LOG="$RUNNER_TEMP/vat18/orca.log"
dbus-update-activation-environment --all
gsettings set org.gnome.desktop.interface toolkit-accessibility true
openbox > "$RUNNER_TEMP/vat18/window-manager.log" 2>&1 &
pulseaudio --start --exit-idle-time=-1
orca --version
google-chrome --version
orca --replace --debug --debug-file="$VAT18_LOG" > "$RUNNER_TEMP/vat18/orca-process.log" 2>&1 &
orca_pid=$!
export VAT18_ORCA_PID="$orca_pid"
trap 'kill "$orca_pid" 2>/dev/null || true' EXIT
for i in {1..60}; do [ -s "$VAT18_LOG" ] && break; sleep .25; done
ls -l "$VAT18_LOG"
node --experimental-strip-types qualification/vat18.mjs
