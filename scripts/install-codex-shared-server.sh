#!/bin/sh
set -eu

# Installs a separate local service; does not stop Webot or the desktop app.
REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=${WEBOT_NODE_BIN:-$(command -v node)}
APP_DIR=${WEBOT_DATA_DIR:-"$HOME/Library/Application Support/Webot"}
PORT=${WEBOT_CODEX_SERVER_PORT:-18121}
LABEL=com.webot.codex-shared
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SERVICE="gui/$(id -u)/$LABEL"
if launchctl print "$SERVICE" >/dev/null 2>&1; then
  printf '%s\n' 'Shared Codex service is already loaded; leave active turns running.'
  exit 0
fi
mkdir -p "$HOME/Library/LaunchAgents" "$APP_DIR/logs"
# Use plistlib to retain spaces and XML-sensitive characters in local paths.
python3 - "$PLIST" "$LABEL" "$NODE_BIN" "$REPO_DIR" "$APP_DIR" "$PORT" <<'PY'
import os, plistlib, sys
plist, label, node, repo, data, port = sys.argv[1:]
with open(plist, 'wb') as f:
    plistlib.dump({'Label':label, 'ProgramArguments':[node,repo+'/bin/webot-codex-server.js'],
      'EnvironmentVariables':{'HOME':os.path.expanduser('~'),'PATH':os.environ['PATH'],
        'WEBOT_DATA_DIR':data,'WEBOT_CODEX_SERVER_PORT':port,
        **({'WEBOT_CODEX_SERVER_BIN':os.environ['WEBOT_CODEX_SERVER_BIN']} if os.environ.get('WEBOT_CODEX_SERVER_BIN') else {}),
        **({'WEBOT_SETTINGS_FILE':os.environ['WEBOT_SETTINGS_FILE']} if os.environ.get('WEBOT_SETTINGS_FILE') else {})},
      'RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':5,'AbandonProcessGroup':False,
      'StandardOutPath':data+'/logs/codex-shared.stdout.log',
      'StandardErrorPath':data+'/logs/codex-shared.stderr.log'},f)
os.chmod(plist,0o600)
PY
launchctl bootstrap "gui/$(id -u)" "$PLIST"
printf 'Shared Codex service installed at ws://127.0.0.1:%s\n' "$PORT"
