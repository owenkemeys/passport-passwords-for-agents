#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Runs the one line `helper-command windows` prints, under pwsh on Linux, with LOCALAPPDATA under a
# path with spaces and an apostrophe: it checks and runs the released setup-helper.ps1, which
# downloads, checks, installs and starts Passport Prime Helper (the tray app), adds its Start menu
# entry and removes the hidden sign-in helper of earlier versions. Then the agent's check, a second
# run (an update), and -Uninstall.
# Stand-ins: the released Linux ql-usb-relay served as the Windows download (with its own checksum),
# a shell script that runs it the way the tray app does as the tray download, a fake `tailscale`,
# and pwsh for powershell. No USB, no Prime, no tray icon. Only 127.0.0.1.
# Needs pwsh, node, python3 and Linux (x86_64 or aarch64). Usage: test/windows-setup-under-pwsh.sh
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
fetch "ql-usb-relay-linux-$(uname -m)" "$S/ql-usb-relay-windows-x86_64.exe"
# The tray app runs the helper next to it with these arguments and its output in the log.
cat > "$S/passport-prime-helper-windows-x86_64.exe" <<'T'
#!/bin/sh
d=$(dirname "$0"); exec "$d/ql-usb-relay.exe" --listen 127.0.0.1:19876 --tailnet-serve 2>>"$d/ql-usb-relay.log"
T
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
sha() { node -e 'const r=require(process.argv[1]+"/releases.json");console.log(r.assets[process.argv[2]].toUpperCase())' "$here" "$1"; }
mine() { sha256sum "$S/$1" | cut -d' ' -f1 | tr a-f A-F; }
line=$(node "$ppa" helper-command windows | tail -n 1)
[ "$(node "$ppa" helper-command windows | wc -l)" = 2 ] || fail "the Windows setup is not one line"
echo "$line" | sed -e "s#https://github.com/[^']*/releases/download/[^/']*#http://127.0.0.1:$port#g" -e "s/$(sha ql-usb-relay-windows-x86_64.exe)/$(mine ql-usb-relay-windows-x86_64.exe)/" -e "s/$(sha passport-prime-helper-windows-x86_64.exe)/$(mine passport-prime-helper-windows-x86_64.exe)/" -e 's/powershell -NoProfile/pwsh -NoProfile/' > "$W/paste.ps1"
paste() { pwsh -NoProfile -File "$W/paste.ps1" > "$W/setup.out" 2>&1 || fail "setup failed"; }

# An earlier version's hidden sign-in helper, which this version replaces.
old="$LOCALAPPDATA/Startup/Passport Prime helper.lnk"; mkdir -p "$(dirname "$old")"; echo old > "$old"
paste
grep -q "Passport Prime Helper is set up for this Windows account and running" "$W/setup.out" || fail "setup did not report success"
grep -q "Start with Windows" "$W/setup.out" || fail "setup did not mention Start with Windows"
grep -q "starts by itself" "$W/setup.out" && fail "setup still says it starts by itself"
[ -e "$old" ] && fail "the earlier hidden sign-in entry is still there"
entry=$(find "$W" -name 'Passport Prime Helper.lnk' | head -1)
[ -n "$entry" ] && grep -q "passport-prime-helper.exe" "$entry" || fail "no Start menu entry for the tray app"
pgrep -f "$H/ql-usb-relay.exe" >/dev/null || fail "helper not running"
grep -q "serve --bg --tcp 19876 tcp://127.0.0.1:19876" "$W/ts.log" || fail "helper did not ask Tailscale to forward the port"
echo "ok: one pasted line: setup checked, tray app and helper checked, installed and started, Start menu entry added, old sign-in entry removed, tailnet forward asked for"

# The agent's check reaches it and gets the helper's own reason (this computer has no USB).
out=$(node "$ppa" check laptop 2>&1 || true)
# No Prime here: the helper says so (where this computer has no USB at all, it says that instead).
echo "$out" | grep -Eq "The helper on laptop (can't reach the Prime: USB is not available here|is running but doesn't see the Passport Prime on USB)" || fail "check: $out"
echo "ok: check reaches the helper, and the helper says why it can't reach the Prime"

paste # a second run updates in place: one helper, not two
[ "$(pgrep -fc "$H/ql-usb-relay.exe")" = 1 ] || fail "a second setup left $(pgrep -fc "$H/ql-usb-relay.exe") helpers"
echo "ok: running it again replaces the helper (one running)"

pwsh -NoProfile -File "$H/setup-helper.ps1" -Uninstall > "$W/uninstall.out" 2>&1 || fail "uninstall"
pgrep -f "$H/ql-usb-relay.exe" >/dev/null && fail "helper still running after uninstall"
[ -e "$entry" ] && fail "Start menu entry left after uninstall"
[ -d "$H" ] && fail "install folder left after uninstall"
grep -q "serve --tcp=19876 off" "$W/ts.log" || fail "forward not removed on uninstall"
echo "ok: -Uninstall stops the helper and removes it, its Start menu entry and the tailnet forward"
