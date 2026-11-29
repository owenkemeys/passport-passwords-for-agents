#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Two Windows accounts on one computer, each with the helper set up, played by two copies of the
# released Linux ql-usb-relay. QL_USB_RELAY_TEST_INACTIVE_IF=<file> stands in for Windows saying
# "another account is in use" (the file exists). Shows: only the helper of the account in use holds
# the port, the port passes over when the user switches account, a helper that can't reach the Prime
# says so, and the agent's check names what the user does in each case. No USB, no Prime. Only 127.0.0.1.
# Usage: test/helper-sessions.sh   (PPA_TEST_RELEASE_DIR=<folder> takes the release from a folder)
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
ppa="$here/skills/passport-passwords/scripts/ppa.mjs"
W=$(mktemp -d); trap 'pkill -f "$W/" 2>/dev/null || true; rm -rf "$W"' EXIT
export PPA_DATA="$W/data" PATH="$W/bin:$PATH"; mkdir -p "$W/bin" "$PPA_DATA"
fail() { echo "FAIL: $*"; for f in "$W"/*.log; do echo "== $f"; cat "$f"; done; exit 1; }
node -e '
  const r = require(process.argv[1] + "/releases.json"), n = "ql-usb-relay-linux-x86_64", d = process.env.PPA_TEST_RELEASE_DIR;
  (d ? Promise.resolve(require("fs").readFileSync(d + "/" + n)) : fetch(`https://github.com/${r.repo}/releases/download/${r.tag}/${n}`).then(async (res) => Buffer.from(await res.arrayBuffer()))).then((b) => {
    if (require("crypto").createHash("sha256").update(b).digest("hex") !== r.assets[n]) throw new Error(`checksum mismatch: ${n}`);
    require("fs").writeFileSync(process.argv[2], b, { mode: 0o755 });
  });' "$here" "$W/relay"
printf '#!/bin/sh\ncase "$1" in ip) echo 127.0.0.1;; esac\n' > "$W/bin/tailscale"; chmod +x "$W/bin/tailscale"
port=19876
holder() { ss -ltnpH "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2; }
wait_for() { for _ in $(seq 1 40); do eval "$1" && return 0; sleep 0.25; done; return 1; }
check() { node "$ppa" check laptop 2>&1 || true; }
[ -z "$(holder)" ] || fail "something already listens on $port"

# account A is in use, account B is signed in but switched away from
touch "$W/b.off"
QL_USB_RELAY_TEST_INACTIVE_IF="$W/a.off" "$W/relay" --listen "127.0.0.1:$port" 2> "$W/a.log" & a=$!
QL_USB_RELAY_TEST_INACTIVE_IF="$W/b.off" "$W/relay" --listen "127.0.0.1:$port" 2> "$W/b.log" & b=$!
wait_for '[ "$(holder)" = "$a" ]' || fail "A's helper does not hold the port"
wait_for 'grep -q "leaves the port" "$W/b.log"' || fail "B's helper did not say it leaves the port"
out=$(check)
echo "$out" | grep -q "The helper on laptop can't reach the Prime: .*Ask the user to .*Nothing was started" || fail "check without the Prime: $out"
grep -q "answered a check" "$W/a.log" || fail "A did not answer the check"
echo "ok: only the account in use holds the port; its helper answers why it cannot reach the Prime, and check says what the user does"

# the user switches to B
touch "$W/a.off"; rm "$W/b.off"
wait_for '[ "$(holder)" = "$b" ]' || fail "the port did not pass to B"
grep -q "another Windows account is in use now: let go" "$W/a.log" || fail "A did not say it let go"
out=$(check)
echo "$out" | grep -q "can't reach the Prime" && grep -q "answered a check" "$W/b.log" || fail "B did not answer: $out"
echo "ok: switching account passes the port to that account's helper within seconds, and check reaches it"

# B signs out (its helper ends); A is still switched away: nobody holds the port
kill "$b"; wait "$b" 2>/dev/null || true
sleep 3; [ -z "$(holder)" ] || fail "a switched-away helper holds the port"
out=$(check)
echo "$out" | grep -q "did not answer.*not running in the account signed in on laptop.*setup line from helper-command for laptop again" || fail "check with no helper: $out"
echo "ok: a helper whose account is not in use never holds the port; check says nothing answered and points at the setup line"

# Tailscale's forward stays up with nothing behind it (an account where the helper was never set up)
python3 -c '
import socket; s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", '$port')); s.listen()
while True: c, _ = s.accept(); c.close()' & f=$!
wait_for '[ -n "$(holder)" ]' || fail "stand-in forward did not start"
out=$(check)
kill "$f"; wait "$f" 2>/dev/null || true
echo "$out" | grep -q "not running in the account signed in on laptop now.*setup line from helper-command for laptop again" || fail "check through a forward with no helper: $out"
echo "ok: a forward with no helper behind it is named: set the helper up in the account signed in now"

# A's account comes back
rm "$W/a.off"
wait_for '[ "$(holder)" = "$a" ]' || fail "A did not take the port back"
echo "ok: back in A's account, A's helper takes the port again"
