#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Runs the Windows launch lines that `helper-command windows` prints, under pwsh on Linux, against
# the released run-helper.ps1, with LOCALAPPDATA under a path with spaces and an apostrophe.
# Stand-ins: the Linux ql-usb-relay (named ql-usb-relay.exe) and a fake `tailscale`. No USB, no
# Prime, nothing listens beyond 127.0.0.1. -WindowStyle is dropped: pwsh supports it only on Windows.
# Needs pwsh, node and Linux x86_64. Usage: test/windows-launch-under-pwsh.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
ppa="$here/skills/passport-passwords/scripts/ppa.mjs"
W=$(mktemp -d); trap 'pkill -f "$W" 2>/dev/null || true; rm -rf "$W"' EXIT
export LOCALAPPDATA="$W/O'Brien User/App Data/Local" PPA_DATA="$W/data" PATH="$W/bin:$PATH"
H="$LOCALAPPDATA/Foundation/PrimeHelper"; mkdir -p "$H" "$W/bin" "$PPA_DATA"

fetch() { # release file, verified against releases.json
  node -e '
    const r = require(process.argv[1] + "/releases.json"), n = process.argv[2];
    fetch(`https://github.com/${r.repo}/releases/download/${r.tag}/${n}`).then(async (res) => {
      const b = Buffer.from(await res.arrayBuffer());
      if (require("crypto").createHash("sha256").update(b).digest("hex") !== r.assets[n]) throw new Error(`checksum mismatch: ${n}`);
      require("fs").writeFileSync(process.argv[3], b, { mode: 0o755 });
    });' "$here" "$1" "$2"
}
fetch ql-usb-relay-linux-x86_64 "$H/ql-usb-relay.exe"
fetch run-helper.ps1 "$H/run-helper.ps1"
fetch passwords-ql-bridge-linux-x86_64 "$PPA_DATA/passwords-ql-bridge"
cat > "$W/bin/tailscale" <<T
#!/bin/sh
echo "\$*" >> "$W/ts.log"
case "\$1" in
  status) echo '{"BackendState":"Running","Self":{"DNSName":"laptop.example.ts.net.","TailscaleIPs":["100.64.0.9"]}}';;
  ip) echo 127.0.0.1;;
esac
T
chmod +x "$W/bin/tailscale"

launch() { # the plugin's launch lines, powershell -> pwsh
  node "$ppa" helper-command windows "$@" | sed -n '/^\$h = /,$p' | sed 's/Start-Process powershell -WindowStyle Hidden/Start-Process pwsh/' > "$W/launch.ps1"
  pwsh -NoProfile -File "$W/launch.ps1" > "$W/launch.out" 2>&1
  for _ in $(seq 40); do (: > /dev/tcp/127.0.0.1/19876) 2>/dev/null && return; sleep 0.25; done
  echo "FAIL: helper did not start"; cat "$W/launch.out"; exit 1
}
fail() { echo "FAIL: $*"; cat "$H/helper.log" "$H/ql-usb-relay.log" 2>/dev/null; exit 1; }

launch --test
node "$ppa" dial-test laptop | grep -q "dial-test ok" || fail "dial-test"
for _ in $(seq 40); do pgrep -f "$H/ql-usb-relay" >/dev/null || break; sleep 0.25; done
pgrep -f "$H/ql-usb-relay" >/dev/null && fail "test helper did not stop by itself"
grep -q "dial-test ok" "$H/ql-usb-relay.log" || fail "helper log has no dial-test"
grep -q "Removed the tailnet forward" "$H/helper.log" || fail "forward not removed after the test"
echo "ok: test mode under a path with spaces: started, echoed, stopped by itself, logged, forward removed"

launch
pkill -f "$H/ql-usb-relay" # Windows: Stop-Process -Name ql-usb-relay (Linux names the stand-in ql-usb-relay.exe)
for _ in $(seq 40); do grep -q "Removed the tailnet forward" "$H/helper.log" && break; sleep 0.25; done
grep -q "Removed the tailnet forward" "$H/helper.log" || fail "forward not removed after stop"
[ "$(grep -c 'serve --bg' "$W/ts.log")" = 2 ] || fail "expected two tailscale serve starts"
echo "ok: serve mode: started, stopped by killing the helper, forward removed"
