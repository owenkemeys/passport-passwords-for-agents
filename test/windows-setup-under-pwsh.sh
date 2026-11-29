#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Runs the one line `helper-command windows` prints, under pwsh on Linux, with LOCALAPPDATA under a
# path with spaces and an apostrophe: it checks and runs the released setup-helper.ps1, which
# downloads, checks, installs and starts the helper and adds its sign-in entry. Then the agent's
# check, a second run (an update), and -Uninstall.
# Stand-ins: the released Linux ql-usb-relay served as the Windows download (with its own checksum),
# a fake `tailscale`, and pwsh for powershell. No USB, no Prime. Only 127.0.0.1.
# Needs pwsh, node, python3 and Linux x86_64. Usage: test/windows-setup-under-pwsh.sh
# PPA_TEST_RELEASE_DIR=<folder> takes the release files from a folder instead of GitHub (before publishing).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
ppa="$here/skills/passport-passwords/scripts/ppa.mjs"
W=$(mktemp -d); trap 'pkill -f "$W" 2>/dev/null || true; rm -rf "$W"' EXIT
export LOCALAPPDATA="$W/O'Brien User/App Data/Local" TEMP="$W/tmp" PPA_DATA="$W/data" PATH="$W/bin:$PATH"
H="$LOCALAPPDATA/Foundation/PrimeHelper"; S="$W/srv"; mkdir -p "$W/bin" "$W/tmp" "$PPA_DATA" "$S"
fail() { echo "FAIL: $*"; cat "$W/setup.out" "$H/ql-usb-relay.log" 2>/dev/null; exit 1; }

fetch() { # release file, verified against releases.json
  node -e '
    const r = require(process.argv[1] + "/releases.json"), n = process.argv[2], d = process.env.PPA_TEST_RELEASE_DIR;
    (d ? Promise.resolve(require("fs").readFileSync(d + "/" + n)) : fetch(`https://github.com/${r.repo}/releases/download/${r.tag}/${n}`).then(async (res) => Buffer.from(await res.arrayBuffer()))).then((b) => {
      if (require("crypto").createHash("sha256").update(b).digest("hex") !== r.assets[n]) throw new Error(`checksum mismatch: ${n}`);
      require("fs").writeFileSync(process.argv[3], b, { mode: 0o755 });
    });' "$here" "$1" "$2"
}
fetch setup-helper.ps1 "$S/setup-helper.ps1"
fetch ql-usb-relay-linux-x86_64 "$S/ql-usb-relay-windows-x86_64.exe"
cat > "$W/bin/tailscale" <<T
#!/bin/sh
echo "\$*" >> "$W/ts.log"
case "\$1" in
  status) echo '{"BackendState":"Running","Self":{"DNSName":"laptop.example.ts.net.","TailscaleIPs":["100.64.0.9"]}}';;
  ip) echo 127.0.0.1;;
esac
T
chmod +x "$W/bin/tailscale"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
(cd "$S" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
sleep 1

# The user's paste: the release URL becomes the local server, the Windows helper's checksum the
# stand-in's, powershell becomes pwsh. Everything else is the line as printed.
real=$(node -e 'const r=require(process.argv[1]+"/releases.json");console.log(r.assets["ql-usb-relay-windows-x86_64.exe"].toUpperCase())' "$here")
mine=$(sha256sum "$S/ql-usb-relay-windows-x86_64.exe" | cut -d' ' -f1 | tr a-f A-F)
line=$(node "$ppa" helper-command windows | tail -n 1)
[ "$(node "$ppa" helper-command windows | wc -l)" = 2 ] || fail "the Windows setup is not one line"
echo "$line" | sed -e "s#https://github.com/[^']*/releases/download/[^/']*#http://127.0.0.1:$port#g" -e "s/$real/$mine/" -e 's/powershell -NoProfile/pwsh -NoProfile/' > "$W/paste.ps1"
paste() { pwsh -NoProfile -File "$W/paste.ps1" > "$W/setup.out" 2>&1 || fail "setup failed"; }

paste
grep -q "set up for this Windows account and running in the background" "$W/setup.out" || fail "setup did not report success"
grep -q "starts by itself whenever you sign in" "$W/setup.out" || fail "setup did not say it starts at sign-in"
entry=$(find "$W" -name 'Passport Prime helper.lnk' | head -1)
[ -n "$entry" ] && grep -q -- "--tailnet-serve" "$entry" || fail "no sign-in entry"
pgrep -f "$H/ql-usb-relay.exe" >/dev/null || fail "helper not running"
grep -q "serve --bg --tcp 19876 tcp://127.0.0.1:19876" "$W/ts.log" || fail "helper did not ask Tailscale to forward the port"
echo "ok: one pasted line: setup checked, helper checked, installed, started in the background, sign-in entry added, tailnet forward asked for"

# The agent's check reaches it and gets the helper's own reason (this computer has no USB).
out=$(node "$ppa" check laptop 2>&1 || true)
echo "$out" | grep -q "The helper on laptop can't reach the Prime: USB is not available here" || fail "check: $out"
echo "ok: check reaches the helper, and the helper says why it can't reach the Prime"

paste # a second run updates in place: one helper, not two
[ "$(pgrep -fc "$H/ql-usb-relay.exe")" = 1 ] || fail "a second setup left $(pgrep -fc "$H/ql-usb-relay.exe") helpers"
echo "ok: running it again replaces the helper (one running)"

pwsh -NoProfile -File "$H/setup-helper.ps1" -Uninstall > "$W/uninstall.out" 2>&1 || fail "uninstall"
pgrep -f "$H/ql-usb-relay.exe" >/dev/null && fail "helper still running after uninstall"
[ -e "$entry" ] && fail "sign-in entry left after uninstall"
[ -d "$H" ] && fail "install folder left after uninstall"
grep -q "serve --tcp=19876 off" "$W/ts.log" || fail "forward not removed on uninstall"
echo "ok: -Uninstall stops the helper and removes it, its sign-in entry and the tailnet forward"
