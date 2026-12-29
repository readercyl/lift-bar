#!/bin/bash
set -euo pipefail

# Build /Applications/Antigravity-LiftBar.app with the original Antigravity icon
# without modifying /Applications/Antigravity.app.
APP_TARGET="${LIFTBAR_LAUNCHER_APP:-/Applications/Antigravity-LiftBar.app}"
AGY_APP="/Applications/Antigravity.app"
AGY_ICON="${AGY_APP}/Contents/Resources/icon.icns"

if [ ! -d "$AGY_APP" ]; then
  echo "未找到 ${AGY_APP}，跳过启动器创建" >&2
  exit 0
fi

TMP_SCRIPT="$(mktemp -t liftbar-launcher.XXXXXX.applescript)"
trap 'rm -f "$TMP_SCRIPT"' EXIT

cat > "$TMP_SCRIPT" <<'APPLESCRIPT'
on run
	set hasAgy to false
	set hasCdp to false
	try
		set procArgs to do shell script "ps -axo command | grep -F '/Applications/Antigravity.app/Contents/MacOS/Antigravity' | grep -v grep || true"
		if procArgs is not "" then
			set hasAgy to true
			if procArgs contains "--remote-debugging-port" then
				set hasCdp to true
			end if
		end if
	end try

	if not hasAgy then
		do shell script "open -a Antigravity --args --remote-debugging-port=0"
		return
	end if

	if hasCdp then
		do shell script "open -a Antigravity"
		return
	end if

	set choice to button returned of (display dialog "Antigravity 当前未开启调试端口，LiftBar 暂时无法挂载。" & return & "是否重启 Antigravity 并启用 LiftBar？" buttons {"仅切到窗口", "重启并启用"} default button "重启并启用" with title "LiftBar 启动器")
	if choice is "仅切到窗口" then
		do shell script "open -a Antigravity"
		return
	end if

	try
		tell application "Antigravity" to quit
	end try
	repeat 20 times
		try
			set stillRunning to do shell script "ps -axo command | grep -F '/Applications/Antigravity.app/Contents/MacOS/Antigravity' | grep -v grep || true"
			if stillRunning is "" then exit repeat
		on error
			exit repeat
		end try
		delay 0.25
	end repeat
	do shell script "open -a Antigravity --args --remote-debugging-port=0"
end run
APPLESCRIPT

rm -rf "$APP_TARGET"
osacompile -o "$APP_TARGET" "$TMP_SCRIPT"

# Copy original Antigravity icon onto the launcher bundle (never modifies Antigravity.app)
if [ -f "$AGY_ICON" ]; then
  rm -f "${APP_TARGET}/Contents/Resources/Assets.car"
  cp "$AGY_ICON" "${APP_TARGET}/Contents/Resources/applet.icns"
fi

# Give launcher a distinct bundle identifier so LaunchServices never confuses it with Antigravity
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.qingcheng.lift-bar.launcher" "${APP_TARGET}/Contents/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string com.qingcheng.lift-bar.launcher" "${APP_TARGET}/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleName Antigravity-LiftBar" "${APP_TARGET}/Contents/Info.plist" 2>/dev/null || true

codesign --force --deep --sign - "$APP_TARGET" >/dev/null 2>&1 || true
touch "$APP_TARGET"
echo "已生成启动器：${APP_TARGET}"
