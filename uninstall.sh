#!/bin/bash
set -euo pipefail

LABEL="com.qingcheng.lift-bar"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"

launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
rm -rf "${LIFTBAR_LAUNCHER_APP:-/Applications/Antigravity-LiftBar.app}"
node "${SCRIPT_DIR}/src/daemon.mjs" --remove || true
echo "已停止并卸载 ${LABEL}（已移除启动器）"
