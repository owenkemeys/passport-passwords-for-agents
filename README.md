# Passport Passwords for Agents

Lets an AI agent fill logins from your Passport Prime into a separate browser window the plugin
starts for it. The Prime stays plugged into your own computer. You tap Release on the Prime for every fill.

Works as a plugin for Grok Bot (Cursor plugin format), Claude Code and Codex. The skill
`skills/passport-passwords` holds the steps and rules; `scripts/ppa.mjs` does the work and also
serves the prompt-free steps as MCP tools.

## Try it

![How it works: you ask your agent, your Prime asks you, you tap Release, the agent is signed in](docs/demo.gif)

The Release screen in this walkthrough is a mockup; the other screens are from a real Prime and a real
agent browser.

You need:

- A Passport Prime development unit on a KeyOS 1.5 development build with USB Quantum Link and
  multi-peer pairing. These aren't in a public KeyOS release yet.
- The Passwords app on that Prime. Build it from
  [owenkemeys/passport-passwords](https://github.com/owenkemeys/passport-passwords/tree/feat/qlv2-browser-bridge)
  (branch `feat/qlv2-browser-bridge`) with the Foundation SDK for KeyOS 1.5 and your own signing
  identity, then install it with Developer Mode on (that repository's README and `SDK-SETUP.md`).
- Tailscale on the computer the Prime plugs into (Windows or Linux) and on the agent's computer
  (Linux), both on the same tailnet. Not needed when the Prime plugs into the agent's own computer
  (Linux): see [Prime and agent on one computer](#prime-and-agent-on-one-computer).
- An agent: Claude Code, Codex or Grok Bot.

Then:

1. `git clone https://github.com/owenkemeys/passport-passwords-for-agents` and install the plugin in
   your agent ([Install for testing](#install-for-testing)).
2. Ask your agent to set up Passport Prime autofill. It installs what it needs on its own computer and
   gives you one line to paste on the computer the Prime is plugged into. That line installs
   **Passport Prime Helper**, a small tray app.
3. When you're at the Prime, the agent shows a pairing code. On the Prime: Settings > Quantum Link >
   Connect new peer > Scan a code.
4. Ask it to sign you in to a site whose login is saved in Passwords on the Prime, and tap Release
   when the Prime asks.

## How it fits together

```
Passport Prime --USB-- ql-usb-relay (your computer; no keys; listens on 127.0.0.1)
                          ^ tailscale serve --tcp 19876 (your tailnet only, while the helper runs)
                          |
agent's computer: passwords-ql-bridge (holds the pairing key) <-- Chromium + Passwords extension
```

To pair, the bridge asks the helper to open the pairing code in a browser page on your computer, so
you scan it with the Prime from that screen, whatever app you talk to the agent in. The helper only
shows well-formed QuantumLink invite codes, and only devices that can reach its port can ask. Limit
that port to the agent's computer (a Tailscale ACL or firewall rule) if other devices share your
tailnet.

### Prime and agent on one computer

When the Prime is plugged into the computer the agent runs on (Linux), there is no helper and no
Tailscale. The agent uses `local` as the device (`check local`, `invite local`, `serve local`), and
the bridge starts the USB relay on that computer itself:

```
Passport Prime --USB-- ql-usb-relay <--stdio--> passwords-ql-bridge <-- Chromium + Passwords extension
                       (all on the agent's computer)
```

`install` puts the relay and its udev rule there. Linux needs that rule once so the user may open the
Prime; `check local` gives the one `sudo` line when it is missing.

## Product decisions in this release

These are settled for this release. Engineering and design review are welcome on them, but none is
an open question.

- **Where the password lands.** Fills happen only in a separate Chromium window the plugin starts
  on the agent's computer, with Chrome's password manager and password save/sync off and only the
  Passwords extension loaded. It is not the browser the agent or the user already uses, and the
  plugin never installs its extension into another browser.
- **After sign-in.** The signed-in session stays in that window, and the agent uses the site there.
  This release does not move the session into any other browser.
- **Submitting the login.** With `submit`, the plugin submits the way a user would: the form's own
  submit, or Enter when there is no form. If the page does not react at all, it clicks the page's
  visible login button once (never a "sign in with" another account, sign-up or recovery link). A
  page that reacted, for example "wrong password", is not submitted again. The agent confirms the
  result from the page summary the plugin returns (address, title, heading, short visible text,
  whether a password field still shows), never by inspecting the window itself.
- **The helper is a tray app the user can see.** The user pastes one setup line per Windows account,
  once. It installs **Passport Prime Helper**, adds it to the Start menu and starts it. Its tray icon
  shows whether the Prime is plugged in and whether the agent is connected; its menu has "Start with
  Windows" (off unless the user ticks it), Open log and Quit. Nothing runs hidden and nothing starts
  at sign-in unless the user chooses it. When the agent can't reach it, `check` says why, and the
  agent asks the user to start the app, or gives the same setup line again if the app is missing,
  old or won't start. No Windows service, no admin, no other way of starting it. Bluetooth to the
  Prime is planned; the earlier Prime Bridge Bluetooth code is parked in the helper repository's
  `tray/parked-bluetooth/` and not built.
- **Platforms.** The agent's computer is Linux only (x86_64, aarch64). The user's computer is
  Windows x86_64 or Linux. On both, the helper is the Passport Prime Helper tray app; on a Linux
  computer without a desktop tray it runs in a terminal instead. macOS is not supported on either side.
- **What the user is told about the remaining risk.** Once, at setup or when asked: for an ordinary
  password login the password has to enter the page's field, so a malicious agent that can inspect
  that page at fill time could read it. The agent is told never to inspect the window except through
  the plugin's tools, but that is an instruction, not a lock. Passkeys, or sites that sign in with
  the Prime directly, would avoid it; this release does not do those.
- **Pairing page and Release screen.** Both work as shipped and are waiting for a design pass. The
  pairing page is opened by the helper in a browser on the user's computer. The Release screen
  belongs to the Passwords app on the Prime; showing there which computer is asking is Passwords app
  work, outside this repository.

## What it downloads and runs

- On the agent's computer: `passwords-ql-bridge` for Linux x86_64 or aarch64, from the GitHub release
  in `plugin.config.json`. Every file is checked against the SHA-256 in `releases.json` first.
- On your computer, only when you paste the command the agent gives you: the Passport Prime Helper
  tray app, the `ql-usb-relay` helper it runs, and their setup script, from the same release, also
  checked against `releases.json`. They install into your user folder. On Windows the tray app is in
  your Start menu and runs until you quit it; it starts with Windows only if you tick that in its
  menu. `-Uninstall` on the same line removes it. No admin, no service, no firewall change, no
  remote login.
- Nothing is sent anywhere except over your own Tailscale network between those two computers.
  No telemetry. Passwords go from the Prime into the page, never through the chat.

## Supported computers

| Where | Supported | Checked |
| --- | --- | --- |
| Agent's computer, Linux x86_64 or aarch64 | yes | bridge install and dial-test on both |
| Prime on the agent's computer (`local`), Linux x86_64 or aarch64 | yes | Linux aarch64 with a real Prime: install, `check local`, serve, fill and sign-in, Released to entry; x86_64 not yet |
| Your computer, Windows x86_64 | yes | setup line under pwsh on Linux; real laptop: setup line, tray app, Start with Windows, a fill |
| Your computer, Linux x86_64 or aarch64 | yes (tray app; in a terminal where there is no desktop tray) | tray app started under a virtual display in CI on both; `test/linux-helper-flow.sh`, test mode, no USB; not yet on a real Linux desktop |
| Your computer, macOS | **no** | no macOS build of `ql-usb-relay`; `helper-command` refuses it |
| Agent's computer, macOS or Windows | **no** | no bridge build |

macOS needs `ql-usb-relay` built on a Mac (its USB library links Apple's IOKit, so it can't be
cross-built from Linux here), then added to the release.

## Name

The display name lives only in `plugin.config.json`. `node tools/build.mjs` writes every platform's
manifest from it; `node tools/build.mjs --check` (run by the tests) fails if one is out of date.

## Install for testing

- Claude Code: `claude plugin marketplace add <this folder>` then `claude plugin install passport-passwords-for-agents@passport-passwords-for-agents-dev`
- Codex: `codex plugin marketplace add <this folder>` then `codex plugin add passport-passwords-for-agents@passport-passwords-for-agents-dev`
- Grok Bot: from the marketplace once listed (`.cursor-plugin/plugin.json`). The Grok CLI loads the same
  layout: `grok plugin install --trust <this folder>`, then `grok mcp doctor` should list 13 tools.

## Develop

`node --test` runs the tests. `test/windows-setup-under-pwsh.sh` runs the one Windows setup line under pwsh
on Linux, from a path with spaces and an apostrophe, against the released setup script and helper;
`test/helper-sessions.sh` plays two Windows accounts handing the helper's port between them and
checks what `check` tells the user in each case; `test/linux-helper-flow.sh`
runs the Linux paste-in commands and a dial-test through the test-mode helper; `test/fill-flow.sh`
runs `browser`, `open` and `fill` in Chromium against a stand-in bridge and stand-in login pages
(no Prime), including pages where only a script login button signs in and a page that answers
"Incorrect password". `node tools/release-manifest.mjs <folder>` rewrites `releases.json`
from a folder of release files. `extension/` is a copy of the Passwords extension from
owenkemeys/passport-passwords (the fork behind BitcoinQnA/passport-passwords PR #3) at the commit in `extension/SOURCE_COMMIT`, with one change: the fill
button says "Open Passwords on Prime" (not "Reconnect USB") when the Passwords app isn't open.
