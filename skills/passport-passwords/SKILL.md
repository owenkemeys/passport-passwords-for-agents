---
name: passport-passwords
description: Set up and use Passport Prime autofill, so you can log in to sites in your browser with passwords the user releases on their Passport Prime. Use when the user wants you to fill a login from their Prime, or to set up the Prime, its USB helper, Tailscale link, or the Passwords browser extension.
---

# Passport Prime autofill

The user's Passport Prime is plugged into **their** computer (usually a laptop). You run somewhere
else, usually a server on the same Tailscale network (tailnet). On the user's computer a small tray
app, **Passport Prime Helper**, runs a keyless helper that passes encrypted records between the
Prime's USB port and your computer. It has to be running for you to reach the Prime. Your
computer runs the bridge (it holds the pairing key) and the browser with the Passwords extension.

**When the Prime is plugged into your own computer** (the one you run on, Linux only), there is no
helper and no Tailscale: use `local` as the device everywhere (`check local`, `invite local`,
`serve local`, `fill <url> local`). The bridge then reaches the Prime over this computer's USB
itself. Everything else below is the same.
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
nowhere else. That Chromium is started with Chrome's password manager and password save/sync already
off, so it does not offer to save the password locally. It is still a normal browser for using the
site afterwards.

It does not replace or change any browser the user or the agent already uses. A page open in your
own desktop browser, or in the user's browser, will **not** be filled: that browser does not have
the extension, and this plugin doesn't put it there; loading it into another browser yourself is
not a supported path. So open the login page with `open` and fill it with `fill`, then carry on
from that page in the same window. After sign-in the session stays in that window; this release
does not move it into any other browser. `fill --submit` submits the login the way a user would:
the form's own submit, or Enter in the password field when there is no form. If the page doesn't
react at all (no new page, no change in its text, password still filled in), it clicks the page's
visible login button once (Log in, Sign in, Continue, Next; never a sign-in with another account,
sign-up or forgot-password link). A page that reacted, for example with "wrong password", is never
submitted twice. It says which it did, and returns the page it ends on (address without its query,
title, main heading, a few hundred characters of visible text, and whether a password field is
still showing), never any field value. That is how you confirm the sign-in. `open` returns the title and heading of the page it opened. Don't confirm by looking at the browser yourself (see Rules).

## What to tell the user

Know all this yourself. Tell the user only when it changes what they will see or a choice they
have to make, not on every fill. Never ask them to change a Chrome setting or to create or switch
a browser profile: the plugin already starts its window with password saving off.

Why this is better than typing a password into chat or letting an agent keep a copy: the password
stays on the Prime until they tap **Release**, then goes straight into the login field. It never
appears in this chat, in tool results or in logs. This window won't offer to save it on the
computer. They approve every fill on the Prime.

The remaining limit. Say it once, when first setting up or if they ask how safe it is: for an
ordinary password login, the password has to enter the form so the site can sign them in. A bad
agent that can inspect that page at that moment could still read the field. After sign-in, this
window holds the signed-in session, which is the point of the fill. A passkey, or a site that signs
in with the Prime directly, would avoid that exposure; this package doesn't do those yet.

The login happens in a window this plugin starts. After sign-in, use the site in that same window.
It is a normal browser, and it doesn't change or replace any browser they already use.

- **New agent, no browser of its own yet:** no need to contrast windows. Use this one for the login
  and for the site afterwards.
- **The user already uses you in a browser** (history, sites already logged in, other extensions):
  tell them once, before the first fill, that this login happens in a separate window this plugin
  starts, so those tabs, history, logins and extensions aren't in it. Don't try to fill a page in
  that browser, merge the two, or add their extensions to this window. If they need those
  extensions on the site after login, say plainly that this package doesn't move the signed-in
  session into their usual browser.

## Calls that wait for the user

An agent host usually cuts a tool call off after about 60 s, and the user may take longer than that
to tap. So through MCP, `serve` and `fill` give up waiting after about 40 s and say so: the Allow or
Release prompt is still open on the Prime and the bridge keeps running. After `serve` says it is
still waiting, run `status` until it says connected (or call `serve` again). After `fill` says
it is still waiting, call `fill` again with the same url: it picks up the request already pending in
the page and does **not** click again, so the user is not asked twice. Don't start over, and don't
tell the user it failed. `invite` and `serve` first check that the helper answers (about 12 s at most)
and say why when it doesn't: nothing was started and nothing was shown on the Prime. On the command
line there is no such cut-off (`serve` 90 s; `fill` waits out the whole Release prompt, about 5.5 minutes).

## Rules

- Never trigger anything that makes the Prime show a prompt (`invite`, `serve`, a fill) until the
  user says they are at the Prime. Tell them what they will tap and that it times out (the Allow
  or Release prompt lapses: a Release prompt after about 5 minutes, as the Passwords app on the
  Prime waits 5 minutes).
  Those commands refuse to run without `--confirmed-at-prime` (MCP: `user_confirmed_at_prime: true`).
- Never ask for a password, PIN, seed or key in chat. Never read, copy or print `bridge.state`.
- Never reach into the plugin's Chromium except through the plugin's tools. That means no DevTools port
  (9222), no CDP or websocket client, no `curl` to it, no screenshots, no page scripts, no reading the
  page's text or fields yourself. Confirm outcomes from what `fill` and `open` return; if that is not
  enough, tell the user what you could not confirm.
- Never set up remote login on the user's computer (no SSH server, no Tailscale SSH, no RDP), no
  services, no firewall changes, no admin. The only startup entry there can be
  is the app's own "Start with Windows", which only the user ticks. Never start the helper some
  other way than the app or the line `helper-command` prints; if it doesn't work, pass on what
  `check` says (see "Keeping the helper running").
- If the Prime denies a release, stop and tell the user. Don't retry around it.

## Setup (once)

1. `status`. Needs Tailscale running here, unless the Prime is plugged into this computer (`local`).
   If it isn't and the Prime is elsewhere, ask the user to put this computer on their tailnet.
2. `install`. Downloads the bridge, and the USB relay for `local`, from the pinned release and checks
   their SHA-256.
3. `init --name "<short name>"`. Creates this computer's identity. The Prime will show this name.
4. `devices`. Ask the user which one has the Prime plugged in, if it isn't obvious. `local` means
   this computer: then skip step 5 (no helper) and run `check local`. On Linux the Prime needs a udev
   rule once; `check local` gives the user the one `sudo` line if it does.
5. The helper, on the computer with the Prime:
   - Windows: `helper-command windows`. One line for the user to paste into PowerShell, once per
     Windows account that will use the Prime (or run it there yourself if you have a tool for that
     computer). No admin. It checks and installs Passport Prime Helper in their user folder, adds it
     to their Start menu and starts it. The helper asks Tailscale to forward its port on the tailnet
     only. The line prints whether it sees the Prime. With several accounts signed in, the helper of
     the account in use holds the port; the others wait. Running the line again is safe at any time:
     it replaces the app (never a second copy) and starts it. Adding `-Uninstall` to the end removes
     it. It also removes the hidden sign-in helper that versions before 0.5 installed.
   - Linux: `helper-command linux-<x86_64|aarch64>`, pasted into a terminal. No sudo. It installs
     Passport Prime Helper and starts it; the app adds itself to the applications menu, and its tray
     menu has "Start when I log in" (off unless ticked). On a desktop without a tray, or with no
     desktop, the helper runs in that terminal instead, while the terminal stays open. With `--test`
     it starts the helper in test mode (no USB, no Prime prompt) in the terminal.
   That paste is the user's only setup step. After it, tell them once, in a sentence: Passport Prime
   Helper is now in their tray; it must be running when you sign them in; they can tick "Start with
   Windows" in its right-click menu if they'd rather not start it themselves.
6. `check <device>`. It asks the helper whether it can reach the Prime (nothing is shown on the
   Prime) and says what the user does if not. Linux test mode: then `dial-test <device>`; expect
   `dial-test ok`, after which the test helper stops by itself.
7. `browser`. Starts Chromium with the Passwords extension (headless on a server) and sets the
   extension up for the bridge itself: nothing for the user to click. It reuses a browser it
   already started. Its DevTools port (127.0.0.1:9222 only) is the plugin's own channel, not yours. It finds Chromium on PATH, or the one
   Playwright downloaded (`~/.cache/ms-playwright`), or `PPA_BROWSER=<path>`. If none exists it says
   so: install one (`npx playwright install chromium`). Branded Google Chrome can't be used.
8. Pair, with the user at the Prime: on Linux have them start the helper for real
   (`helper-command <target>` without `--test`; Windows already runs it), then run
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
4. The bridge keeps running for more fills. When done with the site: `stop` (bridge and browser;
   it closes that window). Passport Prime Helper keeps running (it holds nothing open to the Prime
   between fills) until the user quits it; on Linux test mode the user stops it with Ctrl+C in its
   terminal, and it removes the Tailscale forward as it stops.

`status` shows whether the bridge is serving and where its link to the Prime stands.

## Keeping the helper running

On the user's computer the helper is a tray app, **Passport Prime Helper**. It has to be running for
you to reach the Prime. While it runs, its icon shows whether the Prime is plugged in and whether you
are connected. Its right-click menu has "Start with Windows" (off unless the user ticks it), Open log
and Quit. Quitting it stops the helper. The code is open source, in the
[passport-passwords](https://github.com/owenkemeys/passport-passwords) repository, `tray/`.

- When `check` says it isn't running (no answer, or Tailscale sees the computer online but nothing
  answers): ask the user to start Passport Prime Helper the way they start any app on that computer,
  then `check` again. Don't tell them where it lives unless they ask; the setup line put it in their
  Start menu (Windows) or applications menu.
- If they keep having to start it, mention once that its menu has "Start with Windows". Don't tick it
  for them and don't add any other startup entry.
- Until someone signs in after a restart, `check` says the computer is offline or didn't answer.
- Diagnose with `check <device>` (it never prompts the Prime). Pass on its reason as it gives it, in
  plain words; don't soften or replace it. It names one fix:
  - offline, asleep or Tailscale off: ask the user to wake the computer, sign in, and check Tailscale
    is connected there; then `check` again.
  - the Prime isn't on USB, or another program holds it: plug in and unlock the Prime, or close that
    program, as `check` says. The tray icon shows the same thing.
  - the app is missing, won't start, is old, or not set up in the Windows account signed in now: give
    the setup line from `helper-command` again, for that account. It is safe to re-run any time; it
    updates the app and starts it. Then `check` again.
- Don't ask the user to switch or sign out of Windows accounts, restart (unless `check` says to),
  open Task Manager or Startup settings, run any other command, or install anything besides what
  `check` names. Don't start the helper any other way.

## When it fails

- `check`, `invite` or `serve` say the helper can't reach the Prime, or didn't answer: see "Keeping
  the helper running".
- `dial-test` fails but `check` works: the Linux helper was started without test mode, or another program has the port.
- `fill: not filled (Open Passwords on Prime)`: the Passwords app isn't open on the Prime. Ask the
  user to open it and run `fill` again; the bridge stays connected, nothing to restart.
- `fill: not filled (Timed out)`: the Release prompt lapsed (after about 5 minutes) before the user
  tapped. Tell them, and run `fill` again at once while they are still at the Prime: a new prompt
  appears. Don't stop to ask them what the Prime shows first.
- `fill: not filled (Rejected)`: the user tapped Deny. Stop and tell them; don't retry around it.
- `fill: not filled (Reconnect USB)` or `serve` can't reach the Prime: the link dropped (helper
  stopped, cable, Prime locked). The bridge connects again on the next request; check the helper.
- `serve` says the port is taken: another program, or a bridge you didn't start with `serve`, holds
  127.0.0.1:9876. Stop it first.
- No page opened on the user's computer: the helper is older than release v0.2.0 (re-run
  `helper-command`), or it runs without a desktop session. Show the image, or the text code.
- The Prime won't read a text code: chat bubbles space lines too far apart. Show the image instead.
- No build for this platform: the agent's computer must be Linux (x86_64 or aarch64); the user's
  computer must be Windows (x86_64) or Linux. macOS isn't supported on either side in this release:
  say so plainly rather than trying to build the helper or the bridge.
