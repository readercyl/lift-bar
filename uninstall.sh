#!/bin/bash
set -euo pipefail

LABEL="com.qingcheng.qc-quota-capsule"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"

launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
node "${SCRIPT_DIR}/src/daemon.mjs" --remove || true
echo "已停止并卸载 ${LABEL}"
