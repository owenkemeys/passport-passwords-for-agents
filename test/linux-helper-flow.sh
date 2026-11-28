#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Runs the commands `helper-command linux-<arch> --test` prints, as a user would paste them on a
# Linux laptop: download from the release, check, install, start the test-mode helper. Then the
# agent side's dial-test goes through it. Stand-ins: a temporary HOME and a fake `tailscale` that
# points the device at 127.0.0.1. No USB, no Prime, nothing listens beyond 127.0.0.1.
# Needs node, curl, python3 and Linux x86_64 or aarch64. Usage: test/linux-helper-flow.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
ppa="$here/skills/passport-passwords/scripts/ppa.mjs"
arch=$(uname -m)
W=$(mktemp -d); trap 'pkill -f "$W" 2>/dev/null || true; rm -rf "$W"' EXIT
mkdir -p "$W/bin" "$W/home" "$W/data"
cat > "$W/bin/tailscale" <<T
#!/bin/sh
echo "\$*" >> "$W/ts.log"
case "\$1" in
  status) echo '{"BackendState":"Running","Self":{"DNSName":"laptop.example.ts.net.","TailscaleIPs":["100.64.0.9"]}}';;
  ip) echo 127.0.0.1;;
esac
T
chmod +x "$W/bin/tailscale"
export PATH="$W/bin:$PATH" PPA_DATA="$W/data"
fail() { echo "FAIL: $*"; cat "$W/helper.out"; exit 1; }

node "$ppa" helper-command "linux-$arch" --test > "$W/paste.sh"
(cd "$W" && HOME="$W/home" bash "$W/paste.sh" > "$W/helper.out" 2>&1) &
for _ in $(seq 120); do grep -q "listening on 127.0.0.1:19876" "$W/helper.out" 2>/dev/null && break; sleep 0.5; done
grep -q "listening on 127.0.0.1:19876" "$W/helper.out" || fail "helper did not start"
echo "ok: downloaded, checked and installed to $W/home/.local/share/foundation-prime-helper; test helper listening"

node "$ppa" install > /dev/null # the agent side's bridge, from the same release
node "$ppa" dial-test laptop | grep -q "dial-test ok" || fail "dial-test"
wait
grep -q "Removed the tailnet forward" "$W/helper.out" || fail "forward not removed"
echo "ok: dial-test went through; the test helper stopped by itself and removed its forward"
