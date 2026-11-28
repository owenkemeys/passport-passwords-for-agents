#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Agent-side setup for Passport Prime autofill, for an agent on a server (or the same computer)
// with the Prime plugged into the user's computer and reached over the user's Tailscale.
// Also serves the safe, prompt-free steps as MCP tools: `ppa.mjs mcp`.
//
// Keys: the QL identity lives only in <data>/bridge.state (written 0600 by the bridge). This script
// never reads it. Nothing here logs or sends a password, seed or key.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.config.json"), "utf8"));
const releases = JSON.parse(fs.readFileSync(path.join(ROOT, "releases.json"), "utf8"));
export const slug = slugify(config.displayName);
const PORT = 19876;
const BRIDGE_WS = "127.0.0.1:9876";

export function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function dataDir(env = process.env) {
  if (env.PPA_DATA) return env.PPA_DATA;
  const base = env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, slug);
}
const files = () => {
  const d = dataDir();
  return { d, bridge: path.join(d, "passwords-ql-bridge"), state: path.join(d, "bridge.state"),
    paired: path.join(d, "paired"), qr: path.join(d, "pairing-qr.png"),
    inviteLog: path.join(d, "invite.log"), invitePid: path.join(d, "invite.pid"), ext: path.join(d, "extension"),
    profile: path.join(d, "chrome-profile") };
};

// Chrome's ID for an unpacked extension: SHA-256 of its absolute path, first 32 hex digits as a-p.
export function unpackedExtensionId(dir) {
  const hex = createHash("sha256").update(dir).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

export function platformAsset(kind, platform = process.platform, arch = process.arch) {
  const a = { x64: "x86_64", arm64: "aarch64" }[arch];
  if (platform !== "linux" || !a) throw new Error(`no ${kind} build for ${platform}/${arch} yet (Linux x86_64 and aarch64 only)`);
  return `${kind}-linux-${a}`;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const releaseUrl = (name) => `https://github.com/${config.release.repo}/releases/download/${config.release.tag}/${name}`;

export function verify(name, buf) {
  const want = releases.assets[name];
  if (!want) throw new Error(`${name} is not listed in releases.json`);
  const got = sha256(buf);
  if (got !== want) throw new Error(`checksum mismatch for ${name}: got ${got}, expected ${want}. Nothing was installed.`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, ...opts });
  if (r.error) return { ok: false, out: String(r.error.message) };
  return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || "") };
}

function tailscaleStatus() {
  const r = run("tailscale", ["status", "--json"]);
  if (!r.ok) throw new Error(`tailscale is not available here: ${r.out.trim() || "not installed"}`);
  return JSON.parse(r.out);
}

// ---- commands -----------------------------------------------------------------------------------

async function status() {
  const f = files();
  const lines = [`${config.displayName} ${config.version}`, `data folder: ${f.d}`];
  try {
    const s = tailscaleStatus();
    lines.push(`tailscale: ${s.BackendState}, this computer is ${s.Self.DNSName.replace(/\.$/, "")}`);
  } catch (e) { lines.push(`tailscale: ${e.message}`); }
  lines.push(`bridge: ${fs.existsSync(f.bridge) ? "installed" : "not installed (run install)"}`);
  lines.push(`identity: ${fs.existsSync(f.state) ? "created" : "not created (run init)"}`);
  lines.push(`paired: ${pairing(f)}`);
  return lines.join("\n");
}

async function install() {
  const f = files();
  const name = platformAsset("passwords-ql-bridge");
  const res = await fetch(releaseUrl(name));
  if (!res.ok) throw new Error(`download of ${name} failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  verify(name, buf);
  fs.mkdirSync(f.d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(f.bridge + ".new", buf, { mode: 0o755 });
  fs.renameSync(f.bridge + ".new", f.bridge);
  return `installed ${name} (sha256 ok) to ${f.bridge}`;
}

function init(name) {
  const f = files();
  if (fs.existsSync(f.state)) return "identity already exists; keeping it";
  needBridge(f);
  const r = run(f.bridge, ["--state", f.state, "init", "--name", name || `${os.hostname()} agent`]);
  if (!r.ok) throw new Error(r.out);
  return r.out.trim();
}

function devices() {
  const s = tailscaleStatus();
  // Peers without an OS are exit-node services (for example Mullvad), not the user's computers.
  return Object.values(s.Peer || {}).filter((p) => p.OS).map((p) =>
    `${p.Online ? "online " : "offline"} ${String(p.OS).padEnd(8)} ${p.DNSName.replace(/\.$/, "").split(".")[0]}`).join("\n");
}

// The system resolver may not know tailnet names (MagicDNS off for it), so ask Tailscale.
function address(device) {
  const r = run("tailscale", ["ip", "-4", device]);
  const ip = r.ok && r.out.trim().split("\n")[0];
  if (!ip || !net.isIP(ip)) throw new Error(`${device} is not a device on this tailnet (see devices)`);
  return ip;
}

function check(device) {
  const host = address(device);
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port: PORT, timeout: 10000 });
    sock.on("connect", () => { sock.destroy(); resolve(`${device}:${PORT} is open: the helper is listening`); });
    const fail = (why) => { sock.destroy(); reject(new Error(`${device}:${PORT} is not reachable (${why}): the helper is not running on ${device}, or its Tailscale is not publishing the port`)); };
    sock.on("timeout", () => fail("timeout"));
    sock.on("error", (e) => fail(e.code || e.message));
  });
}

function dialTest(device) {
  const f = files();
  needBridge(f);
  const r = run(f.bridge, ["--state", f.state, "--connect", `${address(device)}:${PORT}`, "dial-test"], { timeout: 60000 });
  if (!r.ok) throw new Error(r.out.trim());
  return r.out.trim();
}

// What the user (or an agent with a tool on the user's computer) runs there. Every file is checked
// against releases.json before anything runs.
export function helperCommand(target, test) {
  const h = (n) => releases.assets[n];
  const base = releaseUrl("").replace(/\/$/, "");
  if (target === "windows") {
    const exe = "ql-usb-relay-windows-x86_64.exe";
    const list = [exe, "install-helper.ps1", "run-helper.ps1"].map((n) => `'${n}'='${h(n).toUpperCase()}'`).join("; ");
    return [
      "# Paste into PowerShell on the computer the Prime is plugged into. No admin needed.",
      "$ErrorActionPreference = 'Stop'; $d = Join-Path $env:TEMP 'prime-helper'; New-Item -ItemType Directory -Force $d | Out-Null",
      `$base = '${base}'; $files = @{ ${list} }`,
      "foreach ($f in $files.Keys) { Invoke-WebRequest \"$base/$f\" -OutFile (Join-Path $d $f) -UseBasicParsing; if ((Get-FileHash -Algorithm SHA256 (Join-Path $d $f)).Hash -ne $files[$f]) { throw \"checksum mismatch: $f\" } }",
      `Copy-Item (Join-Path $d '${exe}') (Join-Path $d 'ql-usb-relay.exe') -Force`,
      `& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $d 'install-helper.ps1') -Exe (Join-Path $d 'ql-usb-relay.exe') -Sha256 '${h(exe)}'`,
      "$h = Join-Path $env:LOCALAPPDATA 'Foundation\\PrimeHelper'",
      // Hidden window, output in a log. Start-Process joins ArgumentList without quoting, so the
      // paths carry their own quotes to survive spaces.
      `Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"\`"$h\\run-helper.ps1\`"",'-LogFile',"\`"$h\\helper.log\`""${test ? ",'-Test'" : ""}`,
      `"The helper is running in the background${test ? " in test mode (it stops by itself after the test)" : ""}. Logs: $h\\helper.log and $h\\ql-usb-relay.log. To stop it: Stop-Process -Name ql-usb-relay"`,
    ].join("\n");
  }
  const m = /^linux-(x86_64|aarch64)$/.exec(target);
  if (!m) throw new Error("target must be windows, linux-x86_64 or linux-aarch64 (no macOS build yet)");
  const bin = `ql-usb-relay-${target}`;
  const names = [bin, "install-helper.sh", "run-helper.sh", "70-passport-prime.rules"];
  return [
    "# Run in a terminal on the computer the Prime is plugged into. No sudo needed.",
    `set -e; d=$(mktemp -d); base='${base}'`,
    ...names.map((n) => `curl -fsSL -o "$d/${n}" "$base/${n}" && echo '${h(n)}  '"$d/${n}" | sha256sum -c -`),
    `bash "$d/install-helper.sh" --bin "$d/${bin}" --sha256 ${h(bin)}`,
    `~/.local/share/foundation-prime-helper/run-helper.sh${test ? " --test" : ""}`,
  ].join("\n");
}

// Check the pinned hash before every launch, not only at download.
function needBridge(f) {
  if (!fs.existsSync(f.bridge)) throw new Error("the bridge is not installed: run install first");
  verify(platformAsset("passwords-ql-bridge"), fs.readFileSync(f.bridge));
}

function needPrimeOk(opts) {
  if (process.env.PPA_BLOCK_PRIME === "1") throw new Error("refused: PPA_BLOCK_PRIME=1 (dry run). This step makes the Prime show a prompt.");
  if (!opts.confirmedAtPrime) throw new Error("this step makes the Prime show a prompt. Ask the user to stand at the Prime, then pass --confirmed-at-prime");
}

// ---- pairing ------------------------------------------------------------------------------------
//
// The invite QR holds `QL:U:` + hex(version, this bridge's QID, 16 random bytes). The random bytes
// are a one-time pre-shared key for the pairing handshake: the bridge forgets them when the invite
// ends (paired, failed or 10 minutes), and the Prime only completes the handshake with the holder of
// the private key behind that QID, which never leaves bridge.state. So the code is safe to show in
// chat and logs. It is printed as text so that any agent, harness or frontend can show it.

// Reads the 8-bit greyscale PNG the bridge writes.
export function readGrayPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8, width, height, idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("latin1", pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 0 || body[12] !== 0) throw new Error("expected an 8-bit greyscale, non-interlaced PNG");
    } else if (type === "IDAT") idat.push(body);
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (width + 1)], row = raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1));
    for (let x = 0; x < width; x++) {
      const a = x ? px[y * width + x - 1] : 0, b = y ? px[(y - 1) * width + x] : 0, c = x && y ? px[(y - 1) * width + x - 1] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      if (pred === undefined) throw new Error(`bad PNG filter ${f}`);
      px[y * width + x] = (row[x] + pred) & 255;
    }
  }
  return { width, height, px };
}

// Renders the bridge's QR image as text, the last resort when neither the helper's page nor an image
// can be shown: half blocks, one column per module (33 columns for the bridge's code). It scans in
// terminals (line height about 1.2) but usually not in chat bubbles, whose taller lines split the
// rows. Light modules are the glyphs: right on a dark screen, inverted on a light one, and the
// Prime's scanner reads both.
export function qrText(png) {
  const { width, height, px } = readGrayPng(png);
  let q = 0; // the image has a 4-module quiet zone, so the first dark pixel on the diagonal is 4 modules in
  while (q < width && px[q * width + q] >= 128) q++;
  const m = q / 4, n = width / m - 8;
  if (!Number.isInteger(m) || !Number.isInteger(n) || width !== height || n < 21) throw new Error("that image is not a QR code from the bridge");
  const dark = (r, c) => r >= 0 && c >= 0 && r < n && c < n && px[((r + 4) * m + (m >> 1)) * width + (c + 4) * m + (m >> 1)] < 128;
  const Q = 2, rows = [];
  for (let r = -Q; r < n + Q; r += 2) {
    let line = "";
    for (let c = -Q; c < n + Q; c++) {
      const top = !dark(r, c), bottom = r + 1 < n + Q && !dark(r + 1, c);
      line += top && bottom ? "\u2588" : top ? "\u2580" : bottom ? "\u2584" : " ";
    }
    rows.push(line);
  }
  return rows.join("\n");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The pid of a running invite started by this script, or null.
function invitePid(f) {
  const pid = Number(fs.existsSync(f.invitePid) && fs.readFileSync(f.invitePid, "utf8"));
  if (!pid) return null;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return cmd[0] === f.bridge && cmd.includes("invite") ? pid : null;
  } catch { return null; }
}

function stopInvite(f) {
  const pid = invitePid(f);
  if (pid) process.kill(pid, "SIGTERM");
  fs.rmSync(f.qr, { force: true });
  fs.rmSync(f.invitePid, { force: true });
  return pid;
}

function pairing(f) {
  if (fs.existsSync(f.paired)) return fs.readFileSync(f.paired, "utf8").trim();
  if (!fs.existsSync(f.inviteLog)) return "no (run invite with the user at the Prime)";
  const log = fs.readFileSync(f.inviteLog, "utf8");
  const m = /paired with "([^"]*)", QID (.+)/.exec(log);
  if (m) {
    const line = `yes, with "${m[1]}" (QID ${m[2].trim()}) on ${new Date().toISOString()}`;
    fs.writeFileSync(f.paired, line + "\n");
    return line;
  }
  if (invitePid(f)) return "not yet: the pairing code is up, waiting for the Prime to scan it";
  stopInvite(f); // the invite is over, however it ended: its code image goes too
  const err = log.trim().split("\n").find((l) => l.startsWith("Error: "));
  return `no: ${err ? err.slice(7) : "the last invite ended without pairing. Run invite again for a new code."}`;
}

// Starts the bridge's invite in the background (it asks the helper to show the code), prints the
// fallbacks, and returns at once, so it
// works in harnesses that only show a command's output when it ends. `status` reports the result.
async function invite(device, opts) {
  needPrimeOk(opts);
  const f = files();
  needBridge(f);
  if (!fs.existsSync(f.state)) throw new Error("no identity yet: run init first");
  const host = address(device);
  stopInvite(f); // one code at a time; an older one is void
  fs.rmSync(f.paired, { force: true });
  const log = fs.openSync(f.inviteLog, "w", 0o600);
  const p = spawn(f.bridge, ["--state", f.state, "--connect", `${host}:${PORT}`, "invite", "--qr-png", f.qr],
    { detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  fs.writeFileSync(f.invitePid, String(p.pid));
  p.unref();
  const read = () => fs.readFileSync(f.inviteLog, "utf8");
  for (let t = 0; !/Pairing QR written/.test(read()); t++) {
    if (p.exitCode !== null) throw new Error(`invite failed:\n${read().trim()}`);
    if (t > 300) { stopInvite(f); throw new Error(`no pairing code after 60 s:\n${read().trim()}`); }
    await sleep(200);
  }
  const me = /This computer is .*/.exec(read());
  return [
    `The helper on ${device} has been asked to open the code in a browser there, on the screen next to the Prime.`,
    "Tell the user: on the Prime, Settings > Quantum Link > Connect new peer > Scan a code, and scan the",
    `code on that page. Check that the QID on the page matches this computer's: ${me ? me[0].replace(/^This computer is /, "") : "see invite.log"}.`,
    "It works once and lapses after 10 minutes or one failed try. Then run status: it says when the Prime has paired.",
    "",
    `If no page opened there: show the user the image ${f.qr} if you can show or attach images`,
    "(it is deleted when the invite ends). Only if you can't, show this text in a code block. It scans in",
    "terminals but often not in chat bubbles:",
    "",
    qrText(fs.readFileSync(f.qr)),
  ].join("\n");
}

// Runs in the foreground until stopped. Connects to the Prime at once (the Prime asks to allow it).
function serve(device, opts) {
  needPrimeOk(opts);
  const f = files();
  needBridge(f);
  stopInvite(f); // it would hold the helper's connection
  const origin = `chrome-extension://${unpackedExtensionId(f.ext)}`;
  const p = spawn(f.bridge, ["--state", f.state, "--connect", `${address(device)}:${PORT}`, "serve", "--listen", BRIDGE_WS, "--allowed-origin", origin], { stdio: "inherit" });
  return new Promise((resolve, reject) => p.on("close", (code) => (code === 0 ? resolve("bridge stopped") : reject(new Error(`bridge exited ${code}`)))));
}

// A browser for an agent on a server: Chromium with the extension, CDP on loopback for the agent.
function browser() {
  const f = files();
  fs.rmSync(f.ext, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, "extension"), f.ext, { recursive: true });
  const bin = ["chromium", "chromium-browser", "google-chrome-for-testing", "chrome"].find((b) => run("which", [b]).ok);
  if (!bin) throw new Error("no Chromium found. Branded Google Chrome ignores --load-extension; install Chromium or Chrome for Testing");
  const args = [`--user-data-dir=${f.profile}`, `--load-extension=${f.ext}`, `--disable-extensions-except=${f.ext}`,
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222", "--no-first-run"];
  if (!process.env.DISPLAY && process.platform === "linux") args.push("--headless=new");
  // Chromium writes crash reports under ~/.config even with its own profile; keep it all in the data folder.
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(f.d, "config"), XDG_CACHE_HOME: path.join(f.d, "cache") };
  spawn(bin, args, { detached: true, stdio: "ignore", env }).unref();
  const id = unpackedExtensionId(f.ext);
  return [`started ${bin} with the extension (ID ${id}), DevTools on http://127.0.0.1:9222`,
    `Next, in that browser: open chrome-extension://${id}/options.html, turn on Developer mode, then Simulator mode (it uses ws://${BRIDGE_WS}).`].join("\n");
}

// ---- MCP (stdio, newline-delimited JSON-RPC). Only steps that never prompt the Prime. ------------

const TOOLS = [
  ["foundation_prime_status", "Show what is set up for Passport Prime autofill on this computer: Tailscale, bridge, identity, pairing. Never prompts the Prime.", {}, () => status()],
  ["foundation_prime_install", "Download the bridge for this computer from the pinned GitHub release and check its SHA-256. Never prompts the Prime.", {}, () => install()],
  ["foundation_prime_init", "Create this computer's QL identity (a key kept only in the bridge's state file). Never prompts the Prime.", { name: { type: "string", description: "Name the Prime shows for this computer" } }, (a) => init(a.name)],
  ["foundation_prime_devices", "List the user's Tailscale devices, to find the computer the Prime is plugged into.", {}, () => devices()],
  ["foundation_prime_helper_command", "Return the commands the user runs on the computer the Prime is plugged into, to download, verify and start the USB helper.", { target: { type: "string", enum: ["windows", "linux-x86_64", "linux-aarch64"] }, test: { type: "boolean", description: "Start the helper in network-test mode (no USB, no Prime prompt)" } }, (a) => helperCommand(a.target, a.test)],
  ["foundation_prime_check", "Check that the helper's port is reachable on that device over Tailscale. Never prompts the Prime.", { device: { type: "string" } }, (a) => check(a.device)],
  ["foundation_prime_dial_test", "Echo one record through the helper started in test mode. Never prompts the Prime.", { device: { type: "string" } }, (a) => dialTest(a.device)],
];

function mcp() {
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const rl = readline.createInterface({ input: process.stdin });
  const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
  rl.on("line", async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined) return; // notifications
    try {
      if (method === "initialize") {
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: slug, version: config.version } } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") {
        return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(([name, description, props]) => ({ name, description, inputSchema: { type: "object", properties: props, required: Object.keys(props).filter((k) => k === "device" || k === "target") } })) } });
      }
      if (method === "tools/call") {
        const tool = TOOLS.find((t) => t[0] === params.name);
        if (!tool) throw new Error(`unknown tool ${params.name}`);
        try {
          const text = await tool[3](params.arguments || {});
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (e) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: e.message }], isError: true } });
        }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
    }
  });
}

// ---- CLI ----------------------------------------------------------------------------------------

const USAGE = `usage: ppa.mjs <command>
  status                         what is set up here
  install                        download the bridge, check its SHA-256
  init [--name NAME]             create this computer's QL identity
  devices                        list Tailscale devices
  helper-command TARGET [--test] commands for the Prime's computer (windows | linux-x86_64 | linux-aarch64)
  check DEVICE                   is the helper's port reachable (no Prime prompt)
  dial-test DEVICE               echo through the helper in test mode (no Prime prompt)
  browser                        start Chromium with the extension, for an agent on a server
  invite DEVICE --confirmed-at-prime   pair: prints a QR code the user scans with the Prime, then returns;
                                       status shows when it paired (PROMPTS THE PRIME)
  serve DEVICE --confirmed-at-prime    run the bridge for the extension (PROMPTS THE PRIME)
  mcp                            serve the prompt-free steps as MCP tools on stdio`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (n) => rest.includes(n);
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const arg = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1] === "--name"));
  const need = () => { if (!arg) throw new Error(`${cmd} needs a device name (see devices)`); return arg; };
  const opts = { confirmedAtPrime: flag("--confirmed-at-prime") };
  switch (cmd) {
    case "status": return status();
    case "install": return install();
    case "init": return init(opt("--name"));
    case "devices": return devices();
    case "helper-command": return helperCommand(arg, flag("--test"));
    case "check": return check(need());
    case "dial-test": return dialTest(need());
    case "browser": return browser();
    case "invite": return invite(need(), opts);
    case "serve": return serve(need(), opts);
    case "mcp": mcp(); return null;
    default: return USAGE;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((out) => { if (out) console.log(out); }, (e) => { console.error(e.message); process.exit(1); });
}
