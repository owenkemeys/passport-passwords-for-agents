#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Runs `browser` and `fill` as an agent would, against stand-ins: a login page and a bridge that
# answers like the Passwords app with a made-up login (test/standin-bridge.mjs). No Prime, no USB,
# nothing beyond 127.0.0.1; its own data folder and ports. Then the same with the Passwords app
# "closed", which must come back as a clear message. Needs node and Chromium.
# Usage: test/fill-flow.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
ppa="$here/skills/passport-passwords/scripts/ppa.mjs"
W=$(mktemp -d)
export PPA_DATA="$W/data" PPA_BRIDGE_WS=127.0.0.1:19877 PPA_DEVTOOLS_PORT=19222 PPA_BRIDGE_EXTERNAL=1
cleanup() { node "$ppa" stop > /dev/null 2>&1 || true; kill "$standin" 2>/dev/null || true; rm -rf "$W"; }
trap cleanup EXIT
mkdir -p "$PPA_DATA"
fail() { echo "FAIL: $*"; exit 1; }

node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" & standin=$!
node "$ppa" browser | tee "$W/browser.out"
grep -q "set up for the bridge at ws://127.0.0.1:19877" "$W/browser.out" || fail "browser"
node "$ppa" browser | grep -q "already running" || fail "browser is not reused"
echo "ok: browser started, extension set up for the bridge, and reused on a second run"

refused=$(node "$ppa" fill http://127.0.0.1:18089/ 2>&1 || true)
grep -q -- "--confirmed-at-prime" <<<"$refused" || fail "fill ran without --confirmed-at-prime"
node "$ppa" open http://127.0.0.1:18089/ | tee "$W/open.out"
grep -q "has the Fill with Passport button. No Prime prompt" "$W/open.out" || fail "open"
grep -q "sent to Passport" "$PPA_DATA/serve.log" && fail "open sent a request to the bridge"
node "$ppa" fill http://127.0.0.1:18089/ --confirmed-at-prime --submit | tee "$W/fill.out"
grep -q "page already open" "$W/fill.out" || fail "fill did not use the page open opened"
grep -q "^fill: filled" "$W/fill.out" || fail "not filled"
grep -q "username field: 17 characters; password field: 24 characters" "$W/fill.out" || fail "field lengths"
grep -q "click to the release request leaving the bridge" "$W/fill.out" || fail "no timing"
grep -q "submitted; the page is now http://127.0.0.1:18089/done" "$W/fill.out" || fail "submit"
grep -q "not-a-real-password" "$W/fill.out" && fail "the password value was printed"
echo "ok: fill clicked, filled both fields, reported lengths and timings only, and submitted"

kill "$standin"; wait "$standin" 2>/dev/null || true
node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" app-closed & standin=$!
sleep 0.5
node "$ppa" fill http://127.0.0.1:18089/ --confirmed-at-prime | tee "$W/fill2.out"
grep -q "^fill: not filled (Open Passwords on Prime)" "$W/fill2.out" || fail "app-closed label"
grep -q "the bridge says: Open the Passwords app on your Passport Prime, then try again" "$W/fill2.out" || fail "app-closed message"
echo "ok: with the Passwords app closed, fill says to open it"
