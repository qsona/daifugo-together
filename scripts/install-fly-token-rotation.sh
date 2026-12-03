#!/usr/bin/env bash
#
# Fly のデプロイ用トークンの入れ替え(scripts/rotate-fly-deploy-token.mjs)を、
# この Mac の launchd に週 1 回(月曜 10:00)の定期実行として登録する。
# 寝ていて時刻を逃した回は、次に起きたときに実行される。
#
# 使い方:
#   scripts/install-fly-token-rotation.sh             登録する(登録済みなら置き換える)
#   scripts/install-fly-token-rotation.sh --uninstall 登録を外す
#
set -euo pipefail

LABEL=com.qsona.daifugo-fly-token-rotation
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG="$HOME/Library/Logs/daifugo-fly-token-rotation.log"
DOMAIN="gui/$(id -u)"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/rotate-fly-deploy-token.mjs"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$PLIST"
  echo "✓ ${LABEL} の登録を外しました"
  exit 0
fi

# fnm のシェルごとの node は消えるので、固定のパスを使う。
NODE_BIN="${NODE_BIN:-$HOME/.local/share/fnm/aliases/default/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
fi
if [ ! -x "$NODE_BIN" ]; then
  echo "✗ node が見つかりません。NODE_BIN=<絶対パス> を指定してください" >&2
  exit 1
fi

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${NODE_BIN}</string>
		<string>${SCRIPT}</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
	</dict>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Weekday</key>
		<integer>1</integer>
		<key>Hour</key>
		<integer>10</integer>
		<key>Minute</key>
		<integer>0</integer>
	</dict>
	<key>StandardOutPath</key>
	<string>${LOG}</string>
	<key>StandardErrorPath</key>
	<string>${LOG}</string>
	<key>RunAtLoad</key>
	<false/>
</dict>
</plist>
EOF

launchctl bootstrap "$DOMAIN" "$PLIST"
echo "✓ ${LABEL} を登録しました(毎週月曜 10:00)"
echo "  すぐに 1 回動かす: launchctl kickstart ${DOMAIN}/${LABEL}"
echo "  ログ: ${LOG}"
