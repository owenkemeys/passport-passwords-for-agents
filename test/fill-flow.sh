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
node --input-type=module - "$PPA_DATA/chrome-profile/Default/Preferences" <<'JS'
import assert from "node:assert/strict";
import fs from "node:fs";
const prefs = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
assert.equal(prefs.credentials_enable_service, false);
assert.equal(prefs.credentials_enable_autosignin, false);
assert.equal(prefs.profile.password_manager_enabled, false);
assert.equal(prefs.profile.password_manager_leak_detection, false);
console.log("ok: Chrome kept password manager off in the fill profile");
JS

refused=$(node "$ppa" fill http://127.0.0.1:18089/ 2>&1 || true)
grep -q -- "--confirmed-at-prime" <<<"$refused" || fail "fill ran without --confirmed-at-prime"
node "$ppa" open http://127.0.0.1:18089/ | tee "$W/open.out"
grep -q "has the Fill with Passport button. No Prime prompt" "$W/open.out" || fail "open"
grep -q "^title: Stand-in login" "$W/open.out" || fail "open did not report the page title"
grep -q "^heading: Sign in" "$W/open.out" || fail "open did not report the page heading"
grep -q "sent to Passport" "$PPA_DATA/serve.log" && fail "open sent a request to the bridge"
node "$ppa" fill http://127.0.0.1:18089/ --confirmed-at-prime --submit | tee "$W/fill.out"
grep -q "page already open" "$W/fill.out" || fail "fill did not use the page open opened"
grep -q "^fill: filled" "$W/fill.out" || fail "not filled"
grep -q "username field: 17 characters; password field: 24 characters" "$W/fill.out" || fail "field lengths"
grep -q "click to the release request leaving the bridge" "$W/fill.out" || fail "no timing"
grep -q "^submitted the login form\.$" "$W/fill.out" || fail "submit"
grep -q "^page: http://127.0.0.1:18089/done$" "$W/fill.out" || fail "the page after submit was not reported (without its query)"
grep -q "^title: Stand-in account" "$W/fill.out" || fail "title after submit"
grep -q "^heading: Welcome back, Alex" "$W/fill.out" || fail "heading after submit"
grep -q "^visible text: Welcome back, Alex You are signed in\.$" "$W/fill.out" || fail "visible text after submit"
grep -q "^password field still showing: no" "$W/fill.out" || fail "password-field flag after submit"
grep -q "not-a-real-password\|alex@example.test\|textarea-content-must-not-appear\|script-text-must-not-appear\|DevTools target" "$W/fill.out" && fail "the fill result carries a value or something it must not"
echo "ok: fill clicked, filled both fields, reported lengths and timings only, and submitted"

kill "$standin"; wait "$standin" 2>/dev/null || true
node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" app-closed & standin=$!
sleep 0.5
node "$ppa" fill http://127.0.0.1:18089/ --confirmed-at-prime | tee "$W/fill2.out"
grep -q "^fill: not filled (Open Passwords on Prime)" "$W/fill2.out" || fail "app-closed label"
grep -q "the bridge says: Open the Passwords app on your Passport Prime, then try again" "$W/fill2.out" || fail "app-closed message"
echo "ok: with the Passwords app closed, fill says to open it"

# The same through the MCP server, as a Grok Bot agent drives it: refused without the confirmation,
# then open and fill with it.
kill "$standin"; wait "$standin" 2>/dev/null || true
node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" & standin=$!
sleep 0.5
node --input-type=module - "$ppa" > "$W/mcp.out" <<'JS'
import { spawn } from "node:child_process";
import readline from "node:readline";
const p = spawn("node", [process.argv[2], "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
const rl = readline.createInterface({ input: p.stdout });
const waiting = new Map();
rl.on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
let n = 0;
const rpc = (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const tool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
await rpc("initialize", { protocolVersion: "2025-06-18" });
const url = "http://127.0.0.1:18089/";
const refused = await tool("foundation_prime_fill", { url });
console.log("refused:", refused.isError, refused.content[0].text.slice(0, 40));
console.log("open:", (await tool("foundation_prime_open", { url })).content[0].text.slice(0, 60));
const filled = await tool("foundation_prime_fill", { url, submit: true, user_confirmed_at_prime: true });
console.log(filled.content[0].text);
console.log("stop:", (await tool("foundation_prime_stop", {})).content[0].text.split("\n")[0]);
p.kill();
JS
cat "$W/mcp.out"
grep -q "^refused: true refused: this step makes the Prime" "$W/mcp.out" || fail "MCP fill ran without the confirmation"
grep -q "^fill: filled" "$W/mcp.out" || fail "MCP fill"
grep -q "username field: 17 characters; password field: 24 characters" "$W/mcp.out" || fail "MCP field lengths"
grep -q "not-a-real-password" "$W/mcp.out" && fail "the password value was printed"
echo "ok: over MCP, fill refused without user_confirmed_at_prime, then opened, filled and submitted with it"

# A slow tap: the host gives a tool call about 60 s, so fill must return while the user is still deciding
# and pick the same request up on the next call, without clicking (and prompting the Prime) twice.
kill "$standin"; wait "$standin" 2>/dev/null || true
rm -f "$PPA_DATA/serve.log"
node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" slow:5000 & standin=$!
sleep 0.5
PPA_MCP_WAIT_MS=3000 node --input-type=module - "$ppa" > "$W/mcp2.out" <<'JS'
import { spawn } from "node:child_process";
import readline from "node:readline";
const p = spawn("node", [process.argv[2], "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
const rl = readline.createInterface({ input: p.stdout });
const waiting = new Map();
rl.on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
let n = 0;
const rpc = (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const tool = async (name, args) => { const t = Date.now(); const r = (await rpc("tools/call", { name, arguments: args })).result; return [r.content[0].text, ((Date.now() - t) / 1000).toFixed(1)]; };
await rpc("initialize", { protocolVersion: "2025-06-18" });
const url = "http://127.0.0.1:18089/";
await tool("foundation_prime_open", { url });
const ask = { url, submit: true, user_confirmed_at_prime: true };
const [first, t1] = await tool("foundation_prime_fill", ask);
console.log(`first call returned after ${t1} s:\n${first}`);
const [second, t2] = await tool("foundation_prime_fill", ask);
console.log(`second call returned after ${t2} s:\n${second}`);
p.kill();
JS
cat "$W/mcp2.out"
grep -q "^first call returned after [0-5]\.[0-9] s" "$W/mcp2.out" || fail "slow fill did not return early"
grep -q "fill: still waiting .* tap Release on the Prime" "$W/mcp2.out" || fail "no still-waiting message"
grep -q "picked up the fill already waiting for the Release tap" "$W/mcp2.out" || fail "second call did not pick the request up"
grep -q "^fill: filled" "$W/mcp2.out" || fail "second call not filled"
grep -q "^heading: Welcome back, Alex" "$W/mcp2.out" || fail "second call did not submit and report the page"
[ "$(grep -c "(release_credential) sent to Passport" "$PPA_DATA/serve.log")" = 1 ] || fail "the Prime was asked more than once"
echo "ok: a slow tap returns early, the next call picks the same request up, and the Prime was asked once"

# Submit on pages where the form's own submit doesn't sign in: a script Log In button, and no form at
# all. Today's form submit (or Enter) leaves them as they were; fill must then click the visible login
# button, not a decoy (Sign in with Google, Forgot password). And an ordinary form that answers
# "Incorrect password" must be submitted once, never clicked again.
kill "$standin"; wait "$standin" 2>/dev/null || true
rm -f "$PPA_DATA/serve.log"
node "$here/test/standin-bridge.mjs" 18089 19877 "$PPA_DATA/serve.log" & standin=$!
sleep 0.5
for p in script-button no-form; do
  node "$ppa" open "http://127.0.0.1:18089/$p" > /dev/null
  node "$ppa" fill "http://127.0.0.1:18089/$p" --confirmed-at-prime --submit | tee "$W/submit-$p.out"
  grep -q "^fill: filled" "$W/submit-$p.out" || fail "$p: not filled"
  grep -q "^password field still showing: no" "$W/submit-$p.out" || fail "$p: still on the login page"
  grep -q "^heading: Welcome back, Alex" "$W/submit-$p.out" || fail "$p: not signed in"
  grep -q "page signed in via $p" "$PPA_DATA/serve.log" || fail "$p: the login button was not what signed in"
  grep -q "not-a-real-password" "$W/submit-$p.out" && fail "$p: the password value was printed"
done
grep -q '^submitted the login form, but the page did not change, so clicked its visible "Log In" button\.$' "$W/submit-script-button.out" || fail "script-button: did not say it clicked Log In"
grep -q '^pressed Enter in the password field (the page has no form), but the page did not change, so clicked its visible "Sign in" button\.$' "$W/submit-no-form.out" || fail "no-form: did not say it clicked Sign in"
grep -q "page decoy" "$PPA_DATA/serve.log" && fail "a decoy button was clicked"
echo "ok: where the form submit or Enter left the login page as it was, fill clicked the visible login button (not a decoy) and signed in"

node "$ppa" open http://127.0.0.1:18089/wrong-password > /dev/null
node "$ppa" fill http://127.0.0.1:18089/wrong-password --confirmed-at-prime --submit | tee "$W/submit-wrong.out"
grep -q "^submitted the login form\.$" "$W/submit-wrong.out" || fail "wrong-password: not submitted once, plainly"
grep -q "^visible text: .*Incorrect password" "$W/submit-wrong.out" || fail "wrong-password: the page's answer was not reported"
grep -q "^password field still showing: yes" "$W/submit-wrong.out" || fail "wrong-password: password-field flag"
[ "$(grep -c "page attempt wrong-password" "$PPA_DATA/serve.log")" = 1 ] || fail "wrong-password: the login was tried $(grep -c "page attempt wrong-password" "$PPA_DATA/serve.log") times"
echo "ok: a page that answers the submit (Incorrect password) is submitted once, not clicked again, and its answer is reported"
