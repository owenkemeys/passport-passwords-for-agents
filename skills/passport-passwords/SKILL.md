---
name: passport-passwords
description: Set up and use Passport Prime autofill, so you can log in to sites in your browser with passwords the user releases on their Passport Prime. Use when the user wants you to fill a login from their Prime, or to set up the Prime, its USB helper, Tailscale link, or the Passwords browser extension.
---

# Passport Prime autofill

The user's Passport Prime is plugged into **their** computer (usually a laptop). You run somewhere
else, usually a server on the same Tailscale network (tailnet). A small keyless helper on the
user's computer passes encrypted records between the Prime's USB port and your computer. Your
computer runs the bridge (it holds the pairing key) and the browser with the Passwords extension.
The user taps **Release** on the Prime for every fill. Passwords go from the Prime straight into
the page field, never through this chat. Don't read a filled password field back out of the page
(for example over the browser's debugging port); `fill` reports only its length. Just submit the form.

All commands below are `node <this skill's folder>/scripts/ppa.mjs <command>`. The same steps are
MCP tools named `foundation_prime_<command>` (for example `foundation_prime_fill`). The tools that
make the Prime show a prompt (`invite`, `serve`, `fill`) take a required `user_confirmed_at_prime`
boolean in place of `--confirmed-at-prime`, and refuse unless it is `true`.

## Which browser the password lands in

Use the plugin's own Chromium: `browser`, `open <url>`, `fill <url>`. That is the supported path
for every agent, including Grok Bot and agents on a server with no desktop. `browser` starts a
separate Chromium on the agent's computer with the Passwords extension loaded and already set up
for the bridge. The password goes from the Prime into the login page inside **that** Chromium, and
nowhere else.

It does not replace or change any browser the user or the agent already uses. A page open in your
own desktop browser, or in the user's browser, will **not** be filled: that browser does not have
the extension, and this plugin doesn't install it there. If you must use a browser of your own, you
have to load `<plugin>/extension` into it unpacked and set it up for the bridge yourself, which is
not a supported path. So open the login page with `open` and fill it with `fill`, then carry on
from that page. `fill --submit` submits it and returns the page it ends on (address without its query,
title, main heading, a few hundred characters of visible text, and whether a password field is
still showing), never any field value. That is how you confirm the sign-in. `open` returns the title
and heading of the page it opened. Don't confirm by looking at the browser yourself (see Rules).

## Calls that wait for the user

An agent host usually cuts a tool call off after about 60 s, and the user may take longer than that
to tap. So through MCP, `serve` and `fill` give up waiting after about 40 s and say so: the Allow or
Release prompt is still open on the Prime and the bridge keeps running. After `serve` says it is
still waiting, run `status` until it says connected (or call `serve` again). After `fill` says
it is still waiting, call `fill` again with the same url: it picks up the request already pending in
the page and does **not** click again, so the user is not asked twice. Don't start over, and don't
tell the user it failed. `invite` and `serve` first check that the helper answers (about 12 s at most)
and say why when it doesn't: nothing was started and nothing was shown on the Prime. On the command
line there is no such cut-off (`serve` 90 s, `fill` 160 s).

## Rules

- Never trigger anything that makes the Prime show a prompt (`invite`, `serve`, a fill) until the
  user says they are at the Prime. Tell them what they will tap and that it times out (the Allow
  or Release prompt lapses after about 5 minutes).
  Those commands refuse to run without `--confirmed-at-prime` (MCP: `user_confirmed_at_prime: true`).
- Never ask for a password, PIN, seed or key in chat. Never read, copy or print `bridge.state`.
- Never reach into the plugin's Chromium except through the plugin's tools. That means no DevTools port
  (9222), no CDP or websocket client, no `curl` to it, no screenshots, no page scripts, no reading the
  page's text or fields yourself. Confirm outcomes from what `fill` and `open` return; if that is not
  enough, tell the user what you could not confirm.
- Never set up remote login on the user's computer (no SSH server, no Tailscale SSH, no RDP), no
  services or startup entries, no firewall changes. The helper runs only until stopped: on Windows
  in the background (stop: `Stop-Process -Name ql-usb-relay`), on Linux in a terminal (Ctrl+C).
- If the Prime denies a release, stop and tell the user. Don't retry around it.

## Setup (once)

1. `status`. Needs Tailscale running here. If it isn't, ask the user to put this computer on their tailnet.
2. `install`. Downloads the bridge from the pinned release and checks its SHA-256.
3. `init --name "<short name>"`. Creates this computer's identity. The Prime will show this name.
4. `devices`. Ask the user which one has the Prime plugged in, if it isn't obvious.
5. `helper-command <windows|linux-x86_64|linux-aarch64> --test`. Give the output to the user to paste on
   that computer (or run it there yourself if you have a tool for that computer). It downloads and
   checks the helper, installs it in their user folder, and starts it in test mode (no USB, no
   Prime prompt). On Windows it runs hidden and logs to `helper.log` and `ql-usb-relay.log` in
   `%LOCALAPPDATA%\Foundation\PrimeHelper`.
6. `check <device>` then `dial-test <device>`. Expect `dial-test ok`. The test helper then stops by itself.
7. `browser`. Starts Chromium with the Passwords extension (headless on a server) and sets the
   extension up for the bridge itself: nothing for the user to click. It reuses a browser it
   already started. Its DevTools port (127.0.0.1:9222 only) is the plugin's own channel, not yours. It finds Chromium on PATH, or the one
   Playwright downloaded (`~/.cache/ms-playwright`), or `PPA_BROWSER=<path>`. If none exists it says
   so: install one (`npx playwright install chromium`). Branded Google Chrome can't be used.
8. Pair, with the user at the Prime: have them start the helper for real (`helper-command <target>`
   without `--test`, or just re-run its last lines without `-Test`), then run
   `invite <device> --confirmed-at-prime`. It returns at once. The helper opens the code in a browser
   page on the user's computer, next to the Prime, so it never has to survive your chat window.
   Tell the user: on the Prime, Settings > Quantum Link > Connect new peer > Scan a code, and scan
   the code on that page. The page shows the QID of the computer it pairs with; it should match the
   QID `invite` printed. Run `status` until it says `paired: recorded`, or tells you why not. That only means a pairing was made for this computer's current identity. `status` can't see the Prime: if the user later deletes this computer's peer there, `serve` fails (refused) and the answer is `invite` again.
   If no page opened (no desktop session on that computer, or an old helper): show the image file
   `invite` names, if you can show or attach images. Only as a last resort, paste the text code it
   prints, in a code block: it scans in terminals but often not in chat bubbles.
   The code is safe to show in chat and logs: it is single use, lapses after 10 minutes or one
   failed try, and is useless without this computer's key, which never leaves the bridge. If it
   lapsed or failed, just run `invite` again. After pairing, the Prime lists this computer by the
   name you gave `init`; the user should check that name before allowing it.

## Fill

Do every step that needs no Prime first, so the user waits only for the Prime itself.

1. Before asking the user: `status` (if it says to run `install`, do: a plugin update can pin a
   newer bridge), `check <device>`, `browser`, then `open <login URL>`. `open` loads the page and
   checks it has the **Fill with Passport** button. None of these touches the Prime.
2. Ask the user to be at the Prime, unlocked, with the helper running and **the Passwords app open
   on the Prime**. Tell them they will tap **Release** for this site, and that the prompt times out.
3. When they say they're there (MCP: pass `user_confirmed_at_prime: true`), run, in one go:
   `serve <device> --confirmed-at-prime` then `fill <login URL> --confirmed-at-prime`.
   `serve` starts the bridge in the background and returns once it is connected (about a second;
   the first time ever, the Prime asks to allow this computer first). `fill` clicks the button at
   once, so the Release prompt shows straight away, then waits for the user's tap. It prints
   `fill: filled` and the length of the username and password fields, never their values, plus
   timings. Add `--submit` to submit the login form after a fill.
   (`fill <login URL> <device> --confirmed-at-prime` also starts the bridge if it isn't running.)
4. The bridge keeps running for more fills. When done: `stop` (bridge and browser). The user stops
   the helper (Windows: `Stop-Process -Name ql-usb-relay`; Linux: Ctrl+C in its terminal); it
   removes the Tailscale forward as it stops.

`status` shows whether the bridge is serving and where its link to the Prime stands.

## When it fails

- `check` fails: the helper isn't running (on Windows, its log says why), or Tailscale isn't running
  on the user's computer.
- `dial-test` fails but `check` works: the helper was started without test mode, or another program has the port.
- `fill: not filled (Open Passwords on Prime)`: the Passwords app isn't open on the Prime. Ask the
  user to open it and run `fill` again; the bridge stays connected, nothing to restart.
- `fill: not filled (Rejected)`: the user tapped Deny. Stop and tell them; don't retry around it.
- `fill: not filled (Reconnect USB)` or `serve` can't reach the Prime: the link dropped (helper
  stopped, cable, Prime locked). The bridge connects again on the next request; check the helper.
- `serve` says the port is taken: another program, or a bridge you didn't start with `serve`, holds
  127.0.0.1:9876. Stop it first.
- No page opened on the user's computer: the helper is older than release v0.2.0 (re-run
  `helper-command`), or it runs without a desktop session. Show the image, or the text code.
- The Prime won't read a text code: chat bubbles space lines too far apart. Show the image instead.
- No build for this platform: Linux x86_64/aarch64 servers and Windows/Linux user computers only for
  now. A Mac can't be the user's computer yet: say so plainly rather than trying to build the helper.
