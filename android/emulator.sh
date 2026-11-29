#!/usr/bin/env bash
# Try the tablet app in the Android VM on this computer (see ~/Android-vm/README.md):
# starts the VM if it isn't running, installs the app, points it at this computer's Build Buddy
# (started with ./start.sh --tablets) and opens it. Its screen: https://localhost:8443
#   android/emulator.sh            # Build Buddy on the usual port (4321, tablets on 4322)
#   KIDBUILD_PORT=4399 android/emulator.sh
# Build Buddy itself must already be running with --tablets.
set -euo pipefail
cd "$(dirname "$0")"
ADB=${ADB:-$HOME/Android-vm/adb}
DEV=${DEV:-127.0.0.1:6520}
PORT=${KIDBUILD_PORT:-4321}
DOOR=$((PORT + 1))
ROOT=$(cd .. && pwd)
KEY_FILE=${KIDBUILD_DATA:-$ROOT/data}/tablet-key.txt
a() { "$ADB" -s "$DEV" "$@"; }

"$ADB" connect "$DEV" >/dev/null 2>&1 || true
if ! a get-state >/dev/null 2>&1; then
  echo "Starting the Android VM (1-2 minutes)..."
  "$HOME/Android-vm/start.sh"
  "$ADB" connect "$DEV" >/dev/null
fi
a wait-for-device
until [ "$(a shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 2; done
[ -f "$KEY_FILE" ] || { echo "No $KEY_FILE yet - start Build Buddy with ./start.sh --tablets first."; exit 1; }
KEY=$(tr -d '\n' < "$KEY_FILE")

# The VM has no network of its own; with it on, Android keeps retrying its fake mobile data and
# restarts every few minutes. Airplane mode stops that; the app reaches this computer via adb.
a shell cmd connectivity airplane-mode enable >/dev/null 2>&1 || true
a shell locksettings set-disabled true >/dev/null 2>&1 || true
a shell input keyevent KEYCODE_WAKEUP

[ -f build/BuildBuddy.apk ] || ./build.sh
a install -r build/BuildBuddy.apk >/dev/null
a shell pm grant app.buildbuddy android.permission.RECORD_AUDIO
# On the VM the computer is reached through adb: the tablet's port $DOOR leads to this one's.
a reverse tcp:4322 "tcp:$DOOR" >/dev/null
# Fill in the grown-up setup (the VM's Android allows this; a real tablet is typed into once).
a root >/dev/null 2>&1 && sleep 2 && "$ADB" connect "$DEV" >/dev/null 2>&1 || true
a wait-for-device
a shell am force-stop app.buildbuddy
TMP=$(mktemp)
printf '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\n<map>\n<string name="host">127.0.0.1</string>\n<int name="port" value="4322" />\n<string name="key">%s</string>\n</map>\n' "$KEY" > "$TMP"
P=/data/data/app.buildbuddy/shared_prefs
if a push "$TMP" /data/local/tmp/bb-prefs.xml >/dev/null && a shell "mkdir -p $P && cp /data/local/tmp/bb-prefs.xml $P/buildbuddy.xml && chown -R \$(stat -c %u:%g /data/data/app.buildbuddy) $P && chmod 660 $P/buildbuddy.xml && restorecon -R $P 2>/dev/null"; then :
else echo "(couldn't fill in the setup: type 127.0.0.1, port 4322 and the key $KEY in the app)"; fi
rm -f "$TMP"
a shell am start -n app.buildbuddy/.MainActivity >/dev/null
echo "Build Buddy is open in the Android VM - see it at https://localhost:8443 (screenshot: $ADB -s $DEV exec-out screencap -p > shot.png)"
