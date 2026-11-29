# Passport Passwords for Agents

Lets an AI agent fill logins from your Passport Prime into a separate browser window the plugin
starts for it. The Prime stays plugged into your own computer. You tap Release on the Prime for every fill.

Works as a plugin for Grok Bot (Cursor plugin format), Claude Code and Codex. The skill
`skills/passport-passwords` holds the steps and rules; `scripts/ppa.mjs` does the work and also
serves the prompt-free steps as MCP tools.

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

## What it downloads and runs

- On the agent's computer: `passwords-ql-bridge` for Linux x86_64 or aarch64, from the GitHub release
  in `plugin.config.json`. Every file is checked against the SHA-256 in `releases.json` first.
- On your computer, only when you paste the command the agent gives you: `ql-usb-relay` and its
  setup script from the same release, also checked against `releases.json`. They install into your
  user folder. On Windows the helper runs in the background and starts at sign-in (a shortcut in
  your Startup folder); `-Uninstall` on the same line removes it. No admin, no service, no firewall
  change, no remote login.
- Nothing is sent anywhere except over your own Tailscale network between those two computers.
  No telemetry. Passwords go from the Prime into the page, never through the chat.

## Supported computers

| Where | Supported | Checked |
| --- | --- | --- |
| Agent's computer, Linux x86_64 or aarch64 | yes | bridge install and dial-test on both |
| Your computer, Windows x86_64 | yes | setup line, sign-in start and account switching under pwsh on Linux; real laptop |
| Your computer, Linux x86_64 or aarch64 | yes | `test/linux-helper-flow.sh` on both, test mode, no USB |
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
runs `browser`, `open` and `fill` in Chromium against a stand-in bridge and login page (no Prime). `node tools/release-manifest.mjs <folder>` rewrites `releases.json`
from a folder of release files. `extension/` is a copy of the Passwords extension from
BitcoinQnA/passport-passwords at the commit in `extension/SOURCE_COMMIT`, with one change: the fill
button says "Open Passwords on Prime" (not "Reconnect USB") when the Passwords app isn't open.
