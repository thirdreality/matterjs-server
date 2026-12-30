#!/bin/sh
# Stage into a deb or Buildroot target tree, without running target binaries.
set -eu
cd "$(dirname "$0")"
root=${DESTDIR:?Set DESTDIR to a staging directory}
units=$root/${UNITDIR:-lib/systemd/system}
dir=$root/opt/matter2mqtt/camera-test
install -d "$dir" "$root/usr/bin" "$units"
install -m 644 server.cjs index.html app.js style.css "$dir/"
install -m 755 matter-camera-test "$root/usr/bin/"
install -m 644 matter-camera-test.service "$units/"
# Mirror the packaged bridge settings, never the build host's live credentials.
if [ -n "${BRIDGE_ENV:-}" ]; then
    install -m 600 "$BRIDGE_ENV" "$dir/bridge.env"
else
    umask 077
    awk '/^ExecStart=/ {for (i=1; i<NF; i++) {
        if ($i=="--mqtt-url") url=$(i+1)
        if ($i=="--mqtt-prefix") prefix=$(i+1)
    }} END {
        if (!url) exit 1
        print "MQTT_URL="url
        if (prefix) print "MQTT_PREFIX="prefix
    }' "$units/matter2mqtt.service" > "$dir/bridge.env"
fi
