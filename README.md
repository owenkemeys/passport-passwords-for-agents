# Passport Passwords for Agents

Lets an AI agent fill logins from your Passport Prime into its browser. The Prime stays plugged
into your own computer. You tap Release on the Prime for every fill.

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

## What it downloads and runs

- On the agent's computer: `passwords-ql-bridge` for Linux x86_64 or aarch64, from the GitHub release
  in `plugin.config.json`. Every file is checked against the SHA-256 in `releases.json` first.
- On your computer, only when you paste the command the agent gives you: `ql-usb-relay` and its
  install/run scripts from the same release, also checked against `releases.json`. They install
  into your user folder. No admin, no service, no firewall change, no remote login.
- Nothing is sent anywhere except over your own Tailscale network between those two computers.
  No telemetry. Passwords never pass through the agent or its chat.

## Name

The display name lives only in `plugin.config.json`. `node tools/build.mjs` writes every platform's
manifest from it; `node tools/build.mjs --check` (run by the tests) fails if one is out of date.

## Install for testing

- Claude Code: `claude plugin marketplace add <this folder>` then `claude plugin install passport-passwords-for-agents@passport-passwords-for-agents-dev`
- Codex: `codex plugin marketplace add <this folder>` then `codex plugin add passport-passwords-for-agents@passport-passwords-for-agents-dev`
- Grok Bot: from the marketplace once listed (`.cursor-plugin/plugin.json`).

## Develop

`node --test` runs the tests. `test/windows-launch-under-pwsh.sh` runs the Windows launch lines under pwsh
on Linux, from a path with spaces, against the released helper scripts. `node tools/release-manifest.mjs <folder>` rewrites `releases.json`
from a folder of release files. `extension/` is a copy of the Passwords extension from
BitcoinQnA/passport-passwords at the commit in `extension/SOURCE_COMMIT`.
