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
// Loopback only. The ports can be moved (for tests, or a computer where they're taken).
const BRIDGE_WS = process.env.PPA_BRIDGE_WS || "127.0.0.1:9876";
const DEVTOOLS_PORT = Number(process.env.PPA_DEVTOOLS_PORT || 9222);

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
  return { d, bridge: path.join(d, "passwords-ql-bridge"), relay: path.join(d, "ql-usb-relay"),
    udevRule: path.join(d, "70-passport-prime.rules"), state: path.join(d, "bridge.state"),
    paired: path.join(d, "paired"), identityQid: path.join(d, "identity-qid"), qr: path.join(d, "pairing-qr.png"),
    inviteLog: path.join(d, "invite.log"), invitePid: path.join(d, "invite.pid"), ext: path.join(d, "extension"),
    serveLog: path.join(d, "serve.log"), servePid: path.join(d, "serve.pid"), browserPid: path.join(d, "browser.pid"),
    fillPending: path.join(d, "fill-pending.json"), profile: path.join(d, "chrome-profile") };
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
  lines.push(`bridge: ${bridgeInstalled(f)}`);
  lines.push(`identity: ${fs.existsSync(f.state) ? "created" : "not created (run init)"}`);
  lines.push(`paired: ${pairing(f)}`);
  lines.push(`bridge serving: ${bridgeState(f)}`);
  lines.push(`browser: ${(await devtools()) ? `running, DevTools on 127.0.0.1:${DEVTOOLS_PORT}` : "not running (run browser)"}`);
  return lines.join("\n");
}

// The bridge, plus the USB relay and its udev rule for when the Prime is plugged into this computer
// (device `local`). Every file is checked against releases.json before it is written.
async function install() {
  const f = files();
  fs.mkdirSync(f.d, { recursive: true, mode: 0o700 });
  const out = [];
  for (const [name, dest, mode] of [[platformAsset("passwords-ql-bridge"), f.bridge, 0o755], [platformAsset("ql-usb-relay"), f.relay, 0o755], ["70-passport-prime.rules", f.udevRule, 0o644]]) {
    const res = await fetch(releaseUrl(name));
    if (!res.ok) throw new Error(`download of ${name} failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    verify(name, buf);
    fs.writeFileSync(dest + ".new", buf, { mode });
    fs.renameSync(dest + ".new", dest);
    out.push(`installed ${name} (sha256 ok) to ${dest}`);
  }
  return out.join("\n");
}

function init(name) {
  const f = files();
  if (fs.existsSync(f.state)) return "identity already exists; keeping it";
  needBridge(f);
  const r = run(f.bridge, ["--state", f.state, "init", "--name", name || `${os.hostname()} agent`]);
  if (!r.ok) throw new Error(r.out);
  // A new identity has no pairings yet, and pairing records are tied to the identity they were made for.
  fs.rmSync(f.paired, { force: true });
  const qid = /^QID (.+)$/m.exec(r.out);
  if (qid) fs.writeFileSync(f.identityQid, qid[1].trim() + "\n");
  else fs.rmSync(f.identityQid, { force: true });
  return r.out.trim();
}

function devices() {
  const here = `here    ${process.platform.padEnd(8)} ${LOCAL}   (the Prime plugged into this computer, the one you run on: no helper, no Tailscale)`;
  let s;
  try { s = tailscaleStatus(); } catch (e) { return `${here}\n(no tailnet: ${e.message})`; }
  // Peers without an OS are exit-node services (for example Mullvad), not the user's computers.
  return [here, ...Object.values(s.Peer || {}).filter((p) => p.OS).map((p) =>
    `${p.Online ? "online " : "offline"} ${String(p.OS).padEnd(8)} ${p.DNSName.replace(/\.$/, "").split(".")[0]}`)].join("\n");
}

// The system resolver may not know tailnet names (MagicDNS off for it), so ask Tailscale.
function address(device) {
  const r = run("tailscale", ["ip", "-4", device]);
  const ip = r.ok && r.out.trim().split("\n")[0];
  if (!ip || !net.isIP(ip)) throw new Error(`${device} is not a device on this tailnet (see devices)`);
  return ip;
}

// `local`: the Prime is plugged into this computer, the one the agent runs on. The bridge starts the
// USB relay itself and talks to it over stdio: no helper on another computer, no Tailscale.
export const LOCAL = "local";
export const isLocal = (device) => device === LOCAL;
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// What the USB relay's own check says, as the one thing the user does; null when the Prime is reachable.
export function localProblem(text, udevRule = "70-passport-prime.rules") {
  const nothing = "Nothing was started and nothing was shown on the Prime.";
  if (!text) return null;
  if (/no Passport Prime on USB|no QL interface/.test(text)) return `This computer doesn't see a Passport Prime on USB. Ask the user to plug the Prime into this computer (the one you run on) and unlock it. ${nothing}`;
  if (/Access denied|insufficient permissions|Permission denied|LIBUSB_ERROR_ACCESS/i.test(text)) return `This computer sees the Prime but its user may not open it: Linux needs a udev rule for the Prime, once. Ask the user to run: sudo install -m 644 ${shellQuote(udevRule)} /etc/udev/rules.d/ && sudo udevadm control --reload && sudo udevadm trigger, then unplug and replug the Prime. ${nothing}`;
  if (/stays busy|Resource busy|LIBUSB_ERROR_BUSY/i.test(text)) return `Another program on this computer holds the Prime's USB link (for example Passport Prime Helper or a bridge started earlier). Ask the user to quit it, then check local again. ${nothing}`;
  if (/USB is not available here/.test(text)) return `USB is not available to this process (for example inside a container), so the Prime can't be reached as local here. ${nothing}`;
  return `The Prime can't be reached over this computer's USB: ${text.trim()}. Ask the user to unplug and replug the Prime. ${nothing}`;
}

function needRelay(f) {
  if (!fs.existsSync(f.relay)) throw new Error("the USB relay is not installed: run install first");
  verify(platformAsset("ql-usb-relay"), fs.readFileSync(f.relay));
}

// Claims the Prime's Quantum Link interface on this computer's USB and lets go: no session, no prompt.
function probeLocal(f) {
  needRelay(f);
  const r = run(f.relay, ["--probe"], { timeout: 30000 });
  if (r.ok) return null;
  return localProblem(r.out.replace(/^ql-usb-relay: /gm, "").trim() || "the USB relay failed", f.udevRule);
}

// The bridge arguments that reach the Prime for `device`, after checking the path (nothing is shown on the Prime).
async function primeLink(device, f) {
  if (isLocal(device)) {
    const problem = probeLocal(f);
    if (problem) throw new Error(problem);
    return ["--relay", shellQuote(f.relay)];
  }
  const host = address(device);
  await reach(device, host);
  await needHelper(device, host);
  return ["--connect", `${host}:${PORT}`];
}

// Asks the helper whether it can reach the Prime: one probe record, answered with the helper's
// status, and the connection ends. Nothing reaches the Prime. Resolves to { kind, text }:
// ok | error (the helper's reason) | test (the test-mode helper) | closed (something accepted the
// connection but no helper answered) | silent (no answer: an older helper) | unreachable.
export function probeHelper(host, port = PORT, ms = 15000) {
  const STATUS = "ql-usb-relay-status:";
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0), connected = false, done = false;
    const sock = net.connect({ host, port });
    const finish = (r) => { if (!done) { done = true; sock.destroy(); resolve(r); } };
    sock.setTimeout(ms, () => finish(connected ? { kind: "silent" } : { kind: "unreachable", text: "no answer" }));
    sock.on("connect", () => {
      connected = true;
      const rec = Buffer.from("ql-usb-relay-probe"), len = Buffer.alloc(4);
      len.writeUInt32BE(rec.length);
      sock.write(Buffer.concat([len, rec]));
    });
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
      const t = buf.subarray(4, 4 + buf.readUInt32BE(0)).toString();
      if (t === "ql-usb-relay-dial-test") return finish({ kind: "test" });
      if (!t.startsWith(STATUS)) return finish({ kind: "silent" });
      const m = /^(ok|error): ?([\s\S]*)$/.exec(t.slice(STATUS.length));
      finish(m ? { kind: m[1], text: m[2] } : { kind: "error", text: t.slice(STATUS.length) });
    });
    sock.on("end", () => finish({ kind: "closed" }));
    sock.on("error", (e) => finish(connected ? { kind: "closed" } : { kind: "unreachable", text: e.code || e.message }));
  });
}

// On the user's computer the helper is the Passport Prime Helper tray app. When it isn't running, the user
// starts it the way they start any app there. When it's missing, old or won't start (a new Windows account,
// an update): the same setup line, which is safe to run again and starts it.
const START_APP = (device) => `Ask the user to start Passport Prime Helper on ${device}, the way they start any app there. It is a tray app: once it runs, its icon shows whether the Prime is plugged in and whether you are connected, and its menu has "Start with Windows" if they want it running all the time.`;
const SETUP_AGAIN = (device) => `If it isn't installed there, won't start, or is an older version, give the user the setup line from helper-command for ${device} again, to run in the account signed in there now. It is safe to run again: it installs or updates Passport Prime Helper and starts it.`;

// What a probe result means for the user, with the fix; null when the helper can reach the Prime.
export function helperProblem(device, r) {
  const nothing = "Nothing was started and nothing was shown on the Prime.";
  switch (r.kind) {
    case "ok": return null;
    case "error":
      if (/no Passport Prime on USB|no QL interface/.test(r.text)) return `The helper on ${device} is running but doesn't see the Passport Prime on USB. Ask the user to plug the Prime into ${device} and unlock it (if it is plugged in, try another cable or port). ${nothing}`;
      if (/stays busy/.test(r.text)) return `The helper on ${device} can't use the Prime's USB link because another program holds it (another app talking to the Prime over USB, or a helper started by hand). Ask the user to close it, or restart ${device}. ${nothing}`;
      return `The helper on ${device} can't reach the Prime: ${r.text}. Ask the user to unplug and replug the Prime. ${nothing}`;
    case "test": return `The helper on ${device} is the test-mode helper (no USB). Have the user start it for real (helper-command without --test). ${nothing}`;
    case "closed": return `${device} took the connection but no helper answered: Passport Prime Helper is not running in the account signed in on ${device} now. ${START_APP(device)} ${SETUP_AGAIN(device)} ${nothing}`;
    case "silent": return `The helper on ${device} didn't answer the check: it is an older version. ${SETUP_AGAIN(device).replace(/^If it isn't installed there, won't start, or is an older version, g/, "G")} ${nothing}`;
    default: return `${device}:${PORT} is not reachable (${r.text}): Passport Prime Helper is not running on ${device}, ${device} is asleep, or its Tailscale is off. ${START_APP(device)} ${SETUP_AGAIN(device)} ${nothing}`;
  }
}

// Before anything is started: can the helper reach the Prime? Throws the plain reason and the fix.
async function needHelper(device, host) {
  const problem = helperProblem(device, await probeHelper(host));
  if (problem) throw new Error(problem);
}

async function check(device) {
  // A connected bridge already proves the path, and a check would take the helper's link from it.
  if (bridgePid(files())) return `the bridge is running and holds the helper's link on ${device}; not checking again (it would interrupt the bridge). Run status for where the link stands.`;
  if (isLocal(device)) {
    const problem = probeLocal(files());
    if (problem) throw new Error(problem);
    return "the Passport Prime is on this computer's USB and the plugin can reach it. Nothing was shown on the Prime.";
  }
  const host = address(device);
  await reach(device, host);
  await needHelper(device, host);
  return `the helper on ${device} answers and can reach the Passport Prime over USB. Nothing was shown on the Prime.`;
}

function dialTest(device) {
  if (isLocal(device)) throw new Error("dial-test checks the network path to a helper on another computer; with local there is none. Run check local instead.");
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
  if (target === LOCAL) return "Nothing to run on another computer: with the Prime plugged into this computer, use local as the device (check local, invite local, serve local). install already put the USB relay here. On Linux the Prime also needs a udev rule once; check local says so if it does.";
  if (target === "windows") {
    if (test) throw new Error("Windows has no test mode: the setup line starts the real helper and reports whether it sees the Prime. Run check afterwards");
    const exe = "ql-usb-relay-windows-x86_64.exe", tray = "passport-prime-helper-windows-x86_64.exe", setup = "setup-helper.ps1";
    // One line the user pastes once per Windows account. It checks the setup script against
    // releases.json; the script checks the tray app and the helper, installs them and starts the tray app.
    return [
      "# Paste into PowerShell on the computer the Prime is plugged into, once per Windows account. No admin needed.",
      `$f = "$env:TEMP\\${setup}"; Invoke-WebRequest '${base}/${setup}' -OutFile $f -UseBasicParsing; if ((Get-FileHash -Algorithm SHA256 $f).Hash -ne '${h(setup).toUpperCase()}') { throw 'checksum mismatch: nothing was run' }; powershell -NoProfile -ExecutionPolicy Bypass -File $f -Base '${base}' -ExeSha256 '${h(exe).toUpperCase()}' -TraySha256 '${h(tray).toUpperCase()}'`,
    ].join("\n");
  }
  const m = /^linux-(x86_64|aarch64)$/.exec(target);
  if (!m) throw new Error("target must be windows, linux-x86_64 or linux-aarch64 (no macOS build yet)");
  const bin = `ql-usb-relay-${target}`, tray = `passport-prime-helper-${target}`;
  const names = [bin, tray, "install-helper.sh", "run-helper.sh", "70-passport-prime.rules"];
  const dir = "~/.local/share/foundation-prime-helper";
  return [
    "# Run in a terminal on the computer the Prime is plugged into. No sudo needed.",
    `set -e; d=$(mktemp -d); base='${base}'`,
    ...names.map((n) => `curl -fsSL -o "$d/${n}" "$base/${n}" && echo '${h(n)}  '"$d/${n}" | sha256sum -c -`),
    `bash "$d/install-helper.sh" --bin "$d/${bin}" --sha256 ${h(bin)} --tray-bin "$d/${tray}" --tray-sha256 ${h(tray)}`,
    // Test mode runs in this terminal. Otherwise the tray app starts (it adds itself to the applications
    // menu); without a desktop that can show it, the helper runs in this terminal instead.
    test
      ? `${dir}/run-helper.sh --test`
      : `(setsid ${dir}/passport-prime-helper >/dev/null 2>&1 &); sleep 3; if pgrep -f "${dir.replace("~", "$HOME")}/ql-usb-relay --listen" >/dev/null; then echo "Passport Prime Helper is running: its icon is in your tray, and it is in your applications menu."; else echo "The tray app could not start here (no desktop tray?): running the helper in this terminal instead."; ${dir}/run-helper.sh; fi`,
  ].join("\n");
}

function bridgeInstalled(f) {
  if (!fs.existsSync(f.bridge)) return "not installed (run install)";
  try { verify(platformAsset("passwords-ql-bridge"), fs.readFileSync(f.bridge)); } catch {
    return `installed, but not the build ${config.release.tag} pins (an older one?): run install`;
  }
  return `installed (${config.release.tag}, sha256 ok)`;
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

// Wakes a stale Tailscale path: a disco ping makes tailscaled look for a working route to the peer, which
// plain connects to a stale path don't do quickly. Fire and forget.
function tailscalePoke(host) {
  if (!/^100\./.test(host)) return;
  try {
    const p = spawn("tailscale", ["ping", "-c", "4", "--timeout", "3s", host], { stdio: "ignore", detached: true });
    p.on("error", () => {});
    p.unref();
  } catch { /* no tailscale CLI: the connects below still try */ }
}

// Can this computer open a TCP connection to the helper on the device? The bridge itself would wait on a
// dead tailnet path with no timeout and no log, so ask first and say why when it fails. A path that went
// stale (this computer was paused, the laptop slept) usually recovers within seconds once poked, so keep
// trying with short attempts until the limit instead of giving up after one.
export function reach(device, host, limitMs = 20000, port = PORT, poke = tailscalePoke, online = peerOnline) {
  const end = Date.now() + limitMs;
  const once = (ms) => new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: ms });
    sock.on("connect", () => { sock.destroy(); resolve(null); });
    sock.on("timeout", () => { sock.destroy(); resolve("no answer"); });
    sock.on("error", (e) => resolve(e.code || e.message));
  });
  return (async () => {
    poke(host);
    let why, tries = 0;
    do {
      tries++;
      why = await once(Math.max(500, Math.min(3000, end - Date.now())));
      if (!why) return;
      if (Date.now() < end) await sleep(500);
    } while (Date.now() < end);
    throw new Error(unreachable(device, `${host}:${port}`, Math.round(limitMs / 1000), tries, why, online(host)));
  })();
}

// Whether Tailscale here sees the device online: true, false, or null when it can't say.
function peerOnline(host) {
  try {
    const p = Object.values(tailscaleStatus().Peer || {}).find((x) => (x.TailscaleIPs || []).includes(host));
    return p ? p.Online === true : null;
  } catch { return null; }
}

// Why the helper's port did not answer, and the one thing to do about it.
export function unreachable(device, where, secs, tries, why, online) {
  const head = `${device} (${where}) did not answer within ${secs} s, after ${tries} tries (${why}). Nothing was started and nothing was shown on the Prime.`;
  if (online === false) return `${head} Tailscale here sees ${device} as offline: it is asleep or shut down, nobody has signed in to it since it started, or Tailscale isn't running there. Ask the user to wake ${device}, sign in, check that Tailscale is connected there, and that Passport Prime Helper is running, then run check ${device} again. ${START_APP(device)} ${SETUP_AGAIN(device)}`;
  const state = online ? `Tailscale here sees ${device} as online, so Passport Prime Helper is not running in the account signed in there (not started since sign-in, quit, or never set up in that account).` : `Passport Prime Helper is not running in the account signed in on ${device}, or ${device} is asleep or offline.`;
  return `${head} ${state} If this computer was just paused or ${device} just woke up, the Tailscale path may be stale: wait a minute and run check ${device} again first. If it still doesn't answer: ${START_APP(device)} ${SETUP_AGAIN(device)}`;
}

function stopInvite(f) {
  const pid = invitePid(f);
  if (pid) process.kill(pid, "SIGTERM");
  fs.rmSync(f.qr, { force: true });
  fs.rmSync(f.invitePid, { force: true });
  return pid;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const WHAT_STATUS_CANNOT_KNOW = "status only knows that a pairing was made, not that the Prime still lists this computer: if serve says it isn't paired or is refused, run invite again";

// The pairing on record is tied to the identity (this computer's QID) it was made for, as the bridge printed
// both in the invite log. It counts only for the identity this folder holds now.
export function pairingStatus(f) {
  const ours = fs.existsSync(f.identityQid) ? fs.readFileSync(f.identityQid, "utf8").trim() : null;
  let rec = readJson(f.paired);
  if (!rec?.ours) { // none yet, or a plain-text note from an older version that isn't tied to an identity
    rec = null;
    const log = fs.existsSync(f.inviteLog) ? fs.readFileSync(f.inviteLog, "utf8") : "";
    const me = /This computer is "([^"]*)", QID (.+)/.exec(log);
    const m = /paired with "([^"]*)", QID (.+)/.exec(log);
    if (me && m) {
      rec = { ours: me[2].trim(), oursName: me[1], peer: m[1], peerQid: m[2].trim(), at: new Date().toISOString() };
      fs.writeFileSync(f.paired, JSON.stringify(rec) + "\n");
    } else fs.rmSync(f.paired, { force: true });
  }
  if (rec) {
    if (ours && rec.ours !== ours) {
      return `no: the pairing on record (made ${rec.at}) was for an earlier identity (QID ${rec.ours}), not this computer's current one (QID ${ours}). Run invite to pair this one`;
    }
    return `recorded: this computer${rec.oursName ? ` ("${rec.oursName}"` : ""}${rec.oursName ? ", " : " ("}QID ${rec.ours}) was paired with "${rec.peer}" (QID ${rec.peerQid}) on ${rec.at}. ${WHAT_STATUS_CANNOT_KNOW}`;
  }
  return null;
}
function pairing(f) {
  const known = pairingStatus(f);
  if (known) return known;
  if (!fs.existsSync(f.inviteLog)) return "no (run invite with the user at the Prime)";
  const log = fs.readFileSync(f.inviteLog, "utf8");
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
  const started = Date.now();
  const link = await primeLink(device, f);
  stopInvite(f); // one code at a time; an older one is void
  const log = fs.openSync(f.inviteLog, "w", 0o600);
  const p = spawn(f.bridge, ["--state", f.state, ...link, "invite", "--qr-png", f.qr],
    { detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  fs.writeFileSync(f.invitePid, String(p.pid));
  p.unref();
  const read = () => fs.readFileSync(f.inviteLog, "utf8");
  const limit = opts.budgetMs ?? 60000;
  while (!/Pairing QR written/.test(read())) {
    if (p.exitCode !== null) throw new Error(`invite failed:\n${read().trim()}\nRun check ${device}: it says whether the helper can reach the Prime, and what to do.`);
    if (Date.now() - started > limit) {
      stopInvite(f);
      throw new Error(`no pairing code after ${Math.round((Date.now() - started) / 1000)} s, so the invite was stopped and nothing was shown on the Prime. ${read().trim() ? `The bridge said:\n${read().trim()}` : `The bridge connected to nothing (its log is empty): the helper on ${device} may be stuck; check ${device}, then try again.`}`);
    }
    await sleep(200);
  }
  fs.rmSync(f.paired, { force: true }); // a new pairing is under way; an invite that never got this far leaves the old one standing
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

// ---- the bridge, serving the extension ------------------------------------------------------------

// The pid of a running `serve` bridge started by this script, or null.
function bridgePid(f) {
  const pid = Number(fs.existsSync(f.servePid) && fs.readFileSync(f.servePid, "utf8"));
  if (!pid) return null;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return cmd[0] === f.bridge && cmd.includes("serve") ? pid : null;
  } catch { return null; }
}

// What the bridge's log says about its link to the Prime, newest first.
export function bridgeLogState(log) {
  const lines = log.trim().split("\n").reverse();
  for (const l of lines) {
    if (/request \S+ failed: (.*)/.test(l)) return `last request failed: ${/request \S+ failed: (.*)/.exec(l)[1]}`;
    if (/request \S+ answered/.test(l)) return "connected; the last request was answered";
    if (/connected, with access to the Passwords app/.test(l)) return "connected, with access to the Passwords app";
    if (/session ended|is gone; connecting again/.test(l)) return "not connected now; it connects again on the next request";
    if (/Passport not reached yet: (.*)/.test(l)) return `could not reach the Prime: ${/Passport not reached yet: (.*)/.exec(l)[1]}`;
    if (/asking Passport for access/.test(l)) return "waiting for the user to Allow this computer on the Prime";
  }
  return "starting";
}

function bridgeState(f) {
  const pid = bridgePid(f);
  if (!pid) return "no (it starts with serve or fill, with the user at the Prime)";
  return `yes (pid ${pid}), ${bridgeLogState(fs.readFileSync(f.serveLog, "utf8"))}`;
}

function portOpen(hostPort) {
  const [host, port] = [hostPort.slice(0, hostPort.lastIndexOf(":")), Number(hostPort.slice(hostPort.lastIndexOf(":") + 1))];
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 1000 });
    sock.on("connect", () => { sock.destroy(); resolve(true); });
    sock.on("timeout", () => { sock.destroy(); resolve(false); });
    sock.on("error", () => resolve(false));
  });
}

// Starts the bridge in the background and returns once it is connected to the Prime with access to
// the Passwords app (a second or so; the first time, after the user taps Allow on the Prime). It
// keeps running for fills until `stop`. A running bridge is reused.
// Starts the bridge (or finds it running) and waits for it to connect to the Prime, but never longer than
// the budget (an MCP host gives a tool call about 60 s). Returns { connected, message }. A bridge that is
// still waiting for the user's Allow tap keeps running; ask again or run status.
async function serveStart(device, opts) {
  needPrimeOk(opts);
  const f = files();
  const began = Date.now();
  const budget = opts.budgetMs ?? 90000;
  if (process.env.PPA_BRIDGE_EXTERNAL === "1") return { connected: true, message: `using the bridge already on ws://${BRIDGE_WS} (PPA_BRIDGE_EXTERNAL=1)` };
  let p = null;
  const running = bridgePid(f);
  if (!running) {
    if (!device) throw new Error("the bridge isn't running: pass the device the Prime is plugged into (see devices)");
    needBridge(f);
    if (!fs.existsSync(f.state)) throw new Error("no identity yet: run init first");
    if (await portOpen(BRIDGE_WS)) throw new Error(`${BRIDGE_WS} is taken by another program. Stop it (or an old bridge from an earlier run), then try again.`);
    const link = await primeLink(device, f);
    stopInvite(f); // it would hold the helper's connection
    const origin = `chrome-extension://${unpackedExtensionId(f.ext)}`;
    const log = fs.openSync(f.serveLog, "w", 0o600);
    p = spawn(f.bridge, ["--state", f.state, ...link, "serve", "--listen", BRIDGE_WS, "--allowed-origin", origin],
      { detached: true, stdio: ["ignore", log, log] });
    fs.closeSync(log);
    fs.writeFileSync(f.servePid, String(p.pid));
    p.unref();
  }
  const read = () => fs.readFileSync(f.serveLog, "utf8");
  const started = Date.now();
  for (let asked = false; ; await sleep(100)) {
    const log = read();
    if (p ? (p.exitCode !== null || p.signalCode !== null) : !bridgePid(f)) { fs.rmSync(f.servePid, { force: true }); throw new Error(`the bridge stopped:\n${log.trim()}`); }
    if (/connected, with access to the Passwords app/.test(log) && !/session ended|is gone; connecting again/.test(log.split(/connected, with access to the Passwords app/).pop())) {
      return { connected: true, message: `the bridge is serving on ws://${BRIDGE_WS} and connected to the Prime, with access to the Passwords app (${Date.now() - started} ms). Run fill next.` };
    }
    const unreached = /Passport not reached yet: (.*)/.exec(log);
    if (unreached) { stopBridge(f); throw new Error(`the bridge could not reach the Prime: ${unreached[1]}. Check the helper with check ${device}, and that the Prime is plugged in and unlocked. If the user deleted this computer's peer on the Prime (or reset it), the pairing is gone: run invite again.`); }
    if (!asked && /asking Passport for access/.test(log)) asked = true;
    if (Date.now() - began > budget) {
      const waited = Math.round((Date.now() - began) / 1000);
      return { connected: false, message: asked || /asking Passport for access/.test(log)
        ? `still waiting after ${waited} s for the user to tap Allow for this computer on the Prime (the prompt lapses after about 5 minutes). The bridge keeps running. Run status to see when it is connected (or call serve again), then fill.`
        : `the bridge has not connected after ${waited} s. It keeps trying; run status, or stop.\n${log.trim()}` };
    }
  }
}
async function serve(device, opts) { return (await serveStart(device, opts)).message; }

function stopBridge(f) {
  const pid = bridgePid(f);
  if (pid) process.kill(pid, "SIGTERM");
  fs.rmSync(f.servePid, { force: true });
  return pid;
}

// Stops the bridge and the plugin's browser.
async function stop() {
  const f = files();
  const out = [];
  const pid = stopBridge(f);
  out.push(pid ? `stopped the bridge (pid ${pid})` : "the bridge was not running");
  // A pairing code that is still up keeps its own bridge holding the Prime's USB link through the helper.
  const ipid = stopInvite(f);
  if (ipid) out.push(`stopped the pairing invite (pid ${ipid})`);
  const bpid = browserPid(f);
  if (bpid) {
    process.kill(bpid, "SIGTERM");
    for (let t = 0; t < 50 && browserPid(f); t++) await sleep(100);
    out.push(`stopped the browser (pid ${bpid})`);
  }
  fs.rmSync(f.browserPid, { force: true });
  return out.join("\n");
}

// ---- the browser, driven over DevTools on loopback -------------------------------------------------

function browserPid(f) {
  const pid = Number(fs.existsSync(f.browserPid) && fs.readFileSync(f.browserPid, "utf8"));
  if (!pid) return null;
  try {
    // Chromium rewrites its command line in /proc (one string, not NUL-separated arguments).
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(`--user-data-dir=${f.profile}`) ? pid : null;
  } catch { return null; }
}

async function devtools() {
  try {
    const r = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/version`, { signal: AbortSignal.timeout(1000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// A DevTools Protocol client over the browser's WebSocket (flat sessions).
async function cdpConnect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error(`could not open DevTools at ${url}`)); });
  let n = 0;
  const pending = new Map(), handlers = new Set();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
      m.error ? reject(new Error(`${m.error.message}`)) : resolve(m.result);
    } else handlers.forEach((h) => h(m));
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++n; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  return { send, on: (h) => handlers.add(h), close: () => ws.close() };
}

async function attachTab(cdp, targetId) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const tab = (method, params) => cdp.send(method, params, sessionId);
  const evaluate = async (expression) => (await tab("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  return { targetId, tab, evaluate, close: () => cdp.send("Target.closeTarget", { targetId }) };
}

async function openTab(cdp, url) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const page = await attachTab(cdp, targetId);
  const { errorText } = await page.tab("Page.navigate", { url });
  if (errorText) throw new Error(`could not open ${url}: ${errorText}`);
  for (let t = 0; t < 300; t++) {
    const state = await page.evaluate("location.href === 'about:blank' ? '' : document.readyState").catch(() => "");
    if (state === "complete") break;
    await sleep(100);
  }
  return page;
}

// A tab already showing `url` (opened by `open`), or a new one.
async function tabFor(cdp, url) {
  const same = (a) => { try { const x = new URL(a), y = new URL(url); return x.origin === y.origin && x.pathname === y.pathname; } catch { return false; } };
  const { targetInfos } = await cdp.send("Target.getTargets");
  const open = targetInfos.find((t) => t.type === "page" && same(t.url));
  return open ? { page: await attachTab(cdp, open.targetId), reused: true } : { page: await openTab(cdp, url), reused: false };
}

async function fillButton(page, wait = 10000) {
  for (const end = Date.now() + wait; ;) {
    const button = findButton((await page.tab("DOM.getDocument", { depth: -1, pierce: true })).root, "Fill with Passport");
    if (button || Date.now() > end) return button;
    await sleep(100);
  }
}

// The extension's settings for the bridge: WebSocket transport to it, on loopback.
export function extensionSettings(bridgeWs = BRIDGE_WS) {
  return { developerMode: true, transportKind: "ws", wsServerUrl: `ws://${bridgeWs}` };
}

// Chromium keeps an extension's background code in the profile's service worker cache and can run that
// cached copy even after the extension's files change (a plugin update). Clear it before each start so
// the browser runs the extension this plugin ships.
export function clearCachedWorkers(profile) {
  fs.rmSync(path.join(profile, "Default", "Service Worker"), { recursive: true, force: true });
}

// Turn off Chrome's built-in password manager in this profile, so a fill is not offered for local save.
export function disableBuiltInPasswordSaving(profile) {
  const file = path.join(profile, "Default", "Preferences");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let prefs = {};
  try { prefs = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (!prefs || typeof prefs !== "object") prefs = {};
  prefs.credentials_enable_service = false;
  prefs.credentials_enable_autosignin = false;
  prefs.profile = { ...prefs.profile, password_manager_enabled: false, password_manager_leak_detection: false };
  fs.writeFileSync(file, JSON.stringify(prefs));
}

// A Chromium that honours --load-extension: PPA_BROWSER, one on PATH, or Playwright's own download
// (which many agent boxes already have). Branded Google Chrome is skipped on purpose.
export function findChromium(env = process.env, home = os.homedir()) {
  if (env.PPA_BROWSER) return fs.existsSync(env.PPA_BROWSER) ? env.PPA_BROWSER : null;
  const onPath = ["chromium", "chromium-browser", "google-chrome-for-testing", "chrome"].find((b) => run("which", [b]).ok);
  if (onPath) return onPath;
  const roots = [env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, ".cache", "ms-playwright"), path.join(home, "Library", "Caches", "ms-playwright"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "ms-playwright")].filter(Boolean);
  for (const root of roots) {
    let dirs = [];
    try { dirs = fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1])); } catch { continue; }
    for (const d of dirs) {
      const sub = fs.readdirSync(path.join(root, d)).filter((x) => /^chrome-/.test(x));
      for (const x of sub) {
        for (const exe of ["chrome", "chrome.exe", "Chromium.app/Contents/MacOS/Chromium"]) {
          const f = path.join(root, d, x, exe);
          if (fs.existsSync(f)) return f;
        }
      }
    }
  }
  return null;
}

// Starts Chromium with the extension (or reuses the one already running) and sets the extension up
// for the bridge. Safe to run any time: it never talks to the Prime.
async function browser() {
  const f = files();
  const id = unpackedExtensionId(f.ext);
  let version = await devtools();
  let started = "";
  if (!version) {
    fs.rmSync(f.ext, { recursive: true, force: true });
    fs.cpSync(path.join(ROOT, "extension"), f.ext, { recursive: true });
    clearCachedWorkers(f.profile);
    const bin = findChromium();
    if (!bin) throw new Error("no Chromium found. Branded Google Chrome ignores --load-extension, so it can't be used. Install Chromium or Chrome for Testing (for example `npx playwright install chromium`), or set PPA_BROWSER to its path");
    disableBuiltInPasswordSaving(f.profile);
    const args = [`--user-data-dir=${f.profile}`, `--load-extension=${f.ext}`, `--disable-extensions-except=${f.ext}`,
      "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${DEVTOOLS_PORT}`, "--no-first-run", "--no-default-browser-check",
      "--disable-sync"];
    if (!process.env.DISPLAY && process.platform === "linux") args.push("--headless=new");
    // Chromium writes crash reports under ~/.config even with its own profile; keep it all in the data folder.
    const env = { ...process.env, XDG_CONFIG_HOME: path.join(f.d, "config"), XDG_CACHE_HOME: path.join(f.d, "cache") };
    const p = spawn(bin, args, { detached: true, stdio: "ignore", env });
    p.unref();
    fs.writeFileSync(f.browserPid, String(p.pid));
    for (let t = 0; t < 150 && !(version = await devtools()); t++) await sleep(100);
    if (!version) throw new Error(`${bin} did not open DevTools on 127.0.0.1:${DEVTOOLS_PORT} within 15 s`);
    started = `started ${bin}`;
  } else if (!browserPid(f)) {
    started = `reusing the browser already on DevTools port ${DEVTOOLS_PORT}`;
  } else started = "the browser was already running";
  const cdp = await cdpConnect(version.webSocketDebuggerUrl);
  try {
    const want = extensionSettings();
    const page = await openTab(cdp, `chrome-extension://${id}/options.html`);
    const got = await page.evaluate(`chrome.storage.local.set(${JSON.stringify(want)}).then(() => chrome.storage.local.get(${JSON.stringify(Object.keys(want))}))`)
      .catch((e) => { throw new Error(`the extension (ID ${id}) is not loaded in that browser: ${e.message}. Run stop, then browser.`); });
    await page.close();
    for (const [k, v] of Object.entries(want)) if (got?.[k] !== v) throw new Error(`the extension did not keep its setting ${k}`);
  } finally { cdp.close(); }
  return `${started} with the Passwords extension (ID ${id}), set up for the bridge at ws://${BRIDGE_WS}. Chrome's password manager and password save/sync are off, so it will not offer to save a password locally. DevTools on 127.0.0.1:${DEVTOOLS_PORT}. No Prime prompt.`;
}

// ---- fill --------------------------------------------------------------------------------------------

// The labels the extension's button shows when a fill ends.
const FILL_DONE = ["Filled", "No saved login", "Rejected", "Timed out", "Unlock Passport", "Try again", "Choose account",
  "Pair device", "Reconnect USB", "Try repair", "Open Passwords on Prime", "Failed"];

const PENDING_LABEL = "Approve on Passport...";
function readPending(f, url) {
  try {
    const m = JSON.parse(fs.readFileSync(f.fillPending, "utf8"));
    return m.url === url && Date.now() - m.clickedAt < 600000 ? m : null;
  } catch { return null; }
}
function findAnyButton(node, labels) {
  for (const l of labels) { const hit = findButton(node, l); if (hit) return hit; }
  return null;
}

// Finds a button by its label anywhere in the page, inside closed shadow roots too (DevTools sees them).
function findButton(node, label) {
  if (node.nodeName === "BUTTON" && (node.children || []).some((c) => c.nodeType === 3 && c.nodeValue.trim() === label)) return node;
  for (const c of [...(node.children || []), ...(node.shadowRoots || []), ...(node.contentDocument ? [node.contentDocument] : [])]) {
    const hit = findButton(c, label);
    if (hit) return hit;
  }
  return null;
}

// Bridge log lines (env_logger, UTC with milliseconds) at or after `since` (ms since the epoch).
export function bridgeEvents(log, since) {
  return log.split("\n").map((l) => {
    const m = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) \S+\s+\S+\] (.*)$/.exec(l);
    return m && { at: Date.parse(m[1]), text: m[2] };
  }).filter((e) => e && e.at >= since - 1000);
}

// What the page shows, for the agent to confirm an outcome without touching the browser itself: where it
// is (no query or fragment), its title, the first visible heading, a few hundred characters of visible text,
// and whether a password field is still showing. Visible text never includes what is typed into a field.
const PAGE_SUMMARY_JS = `(() => {
  const shown = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
  const squash = (t, n) => { t = (t || "").replace(/\\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  const h = [...document.querySelectorAll("h1, h2, [role=heading]")].find((e) => shown(e) && squash(e.textContent, 1));
  const parts = [];
  if (document.body) {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()) && parts.join(" ").length < 600;) {
      const e = n.parentElement;
      if (e && !e.closest("script, style, noscript, textarea, select, option, input, template") && shown(e) && n.nodeValue.trim()) parts.push(n.nodeValue.trim());
    }
  }
  return { where: location.origin + location.pathname, title: squash(document.title, 120), heading: h ? squash(h.textContent, 120) : "",
    text: squash(parts.join(" "), 300), passwordField: [...document.querySelectorAll('input[type="password"]')].some(shown) };
})()`;

// Waits for the page to stop loading and its address to hold still, then describes it.
async function pageSummary(page, settleMs = 6000) {
  let last = "", still = 0;
  for (const end = Date.now() + settleMs; Date.now() < end;) {
    const now = await page.evaluate("document.readyState + ' ' + location.href").catch(() => "");
    still = now === last && now.startsWith("complete") ? still + 1 : 0;
    last = now;
    if (still >= 3) break;
    await sleep(200);
  }
  const x = await page.evaluate(PAGE_SUMMARY_JS).catch(() => null);
  if (!x) return "the page could not be read just now (it may still be loading)";
  const lines = [`page: ${x.where}`, `title: ${x.title || "(none)"}`, `heading: ${x.heading || "(none)"}`, `visible text: ${x.text || "(none)"}`,
    `password field still showing: ${x.passwordField ? "yes" : "no"}`];
  return lines.join("\n");
}

// ---- submit ---------------------------------------------------------------------------------------
//
// The scripts below run in the page, from this script, never from the agent. They report only whether
// the password field is showing and still filled in, never what is in it.

// Where the page stands, to tell whether a submit did anything: a mark that a navigation clears, the
// address, a fingerprint of the visible text (input values are not part of it), and the password field.
const LOGIN_STATE_JS = `(() => {
  const pw = [...document.querySelectorAll('input[type="password"]')].find((e) => e.getClientRects().length > 0) || null;
  const t = document.body ? document.body.innerText : "";
  let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
  return { marked: window.__ppaSubmitMark === true, where: location.origin + location.pathname, text: h,
    passwordShown: !!pw, passwordFilled: !!(pw && pw.value.length) };
})()`;

// The page's own submit, as Enter in the password field would do it: the form's submit, with its
// visible submit button as the submitter. Without a form, the caller presses Enter in the field.
const FORM_SUBMIT_JS = `(() => {
  window.__ppaSubmitMark = true;
  const pw = [...document.querySelectorAll('input[type="password"]')].find((e) => e.getClientRects().length > 0) || document.querySelector('input[type="password"]');
  if (!pw) return "none";
  if (!pw.form) { pw.focus(); return "enter"; }
  const sub = [...pw.form.elements].find((e) => e.matches('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]') && e.getClientRects().length > 0 && !e.disabled);
  pw.form.requestSubmit(sub || undefined);
  return "form";
})()`;

// The visible button that signs in: labelled Log in, Sign in, Continue, Submit or Next, not a
// sign-in with another account, sign-up or recovery link. The one in the password field's form first,
// then the nearest after the field. Returns its label and the middle of it on screen, or null.
export const LOGIN_BUTTON_JS = `(() => {
  const GOOD = /\\b(log ?in|sign ?in|login|signin|log on|continue|submit|next)\\b/i;
  const BAD = /\\b(with|google|apple|facebook|microsoft|github|twitter|linkedin|sso|single sign|passkey|security key|forgot|reset|recover|create|sign ?up|register|join|cancel|back|help|passport)\\b/i;
  const shown = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden" && getComputedStyle(e).pointerEvents !== "none";
  const label = (e) => ((e.tagName === "INPUT" ? e.value : e.innerText) || e.getAttribute("aria-label") || e.title || "").replace(/\\s+/g, " ").trim();
  const pw = [...document.querySelectorAll('input[type="password"]')].find(shown);
  if (!pw) return null;
  const all = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], a')]
    .filter((e) => shown(e) && !e.disabled && e.getAttribute("aria-disabled") !== "true" && e.getAttribute("aria-busy") !== "true")
    .filter((e) => { const l = label(e); return l && l.length <= 40 && GOOD.test(l) && !BAD.test(l); });
  const after = (e) => (pw.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const score = (e) => (pw.form && (e.form === pw.form || pw.form.contains(e)) ? 0 : after(e) ? 1 : 2);
  const order = all.map((e, i) => [e, i]).sort((a, b) => score(a[0]) - score(b[0]) || (after(a[0]) ? a[1] - b[1] : b[1] - a[1]));
  const el = order.length ? order[0][0] : null;
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  const at = document.elementFromPoint(x, y);
  window.__ppaLoginButton = el;
  window.__ppaSubmitMark = true;
  return { label: label(el), x, y, onTop: !!at && (at === el || el.contains(at)) };
})()`;

async function clickAt(page, x, y) {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.tab("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  }
}

// Waits up to `ms` for the page to react to a submit: it navigated, its visible text changed, or the
// password field went away or was emptied. Returns the state then, with `reacted`.
async function waitForReaction(page, before, ms) {
  let now = before;
  for (const end = Date.now() + ms; Date.now() < end;) {
    await sleep(200);
    now = await page.evaluate(LOGIN_STATE_JS).catch(() => null);
    if (!now) return { reacted: true }; // between pages
    if (!now.marked || now.where !== before.where || now.text !== before.text || !now.passwordShown || !now.passwordFilled) return { ...now, reacted: true };
  }
  return { ...now, reacted: false };
}

// Submits the login after a fill, the way a user would, and says how. First the page's own submit
// (the form's submit, or Enter in the password field when there is no form). If the page did not
// react at all (no navigation, same visible text, password still showing and filled in), it clicks
// the visible login button once: many sites sign in from a script on a button, not a form submit.
// A page that reacted is never submitted again, so a wrong password is not tried twice.
async function submitLogin(page, waitMs = Number(process.env.PPA_SUBMIT_WAIT_MS) || 3000) {
  const before = await page.evaluate(LOGIN_STATE_JS);
  const how = await page.evaluate(FORM_SUBMIT_JS).catch(() => "form"); // a submit that navigates at once can cut the reply off
  if (how === "enter") {
    for (const type of ["keyDown", "keyUp"]) {
      await page.tab("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
    }
  }
  const first = how === "form" ? "submitted the login form" : how === "enter" ? "pressed Enter in the password field (the page has no form)" : "found no password field to submit";
  if (how === "none") return first;
  const r = await waitForReaction(page, { ...before, marked: true }, waitMs);
  if (r.reacted) return `${first}.`;
  const button = await page.evaluate(LOGIN_BUTTON_JS).catch(() => null);
  if (!button) return `${first}, but the page did not change, and it has no visible login button to click. The sign-in may not have gone through: say so to the user.`;
  if (button.onTop) await clickAt(page, button.x, button.y);
  else await page.evaluate("window.__ppaLoginButton.click()");
  await sleep(300);
  return `${first}, but the page did not change, so clicked its visible "${button.label}" button.`;
}

// Opens the login page ahead of the fill, so nothing is left to load once the user is at the Prime.
async function openPage(url) {
  if (!/^https?:\/\//.test(url || "")) throw new Error("open needs the login page's URL (http or https)");
  await browser();
  const cdp = await cdpConnect((await devtools()).webSocketDebuggerUrl);
  try {
    const t0 = Date.now();
    const { page, reused } = await tabFor(cdp, url);
    const button = await fillButton(page);
    if (!button) throw new Error(`no Fill with Passport button on ${url}: the page has no password field the extension recognises (it may need a username step first)`);
    return [`${reused ? "already open" : `opened in ${Date.now() - t0} ms`}: ${url} has the Fill with Passport button. No Prime prompt. Next, with the user at the Prime: fill.`,
      (await pageSummary(page, 1500)).replace(/^page: .*\n/, "")].join("\n");
  } finally { cdp.close(); }
}

// The Passwords app's Release prompt waits 5 minutes. A fill waits a little longer for the tap, so a
// prompt left alone ends with the app's own "Timed out"; on the command line fill waits that long.
export const RELEASE_WAIT_MS = 5.5 * 60 * 1000;
const FILL_BUDGET_MS = RELEASE_WAIT_MS + 20000;

// Opens `url` in the plugin's browser and clicks the extension's Fill with Passport button, so the
// Prime shows its Release prompt at once. Reports filled or not, and field lengths; never values.
async function fill(url, device, opts) {
  needPrimeOk(opts);
  if (!/^https?:\/\//.test(url || "")) throw new Error("fill needs the login page's URL (http or https)");
  const f = files();
  const t0 = Date.now();
  const steps = [];
  // Both are no-ops when already up, which they should be: run browser, then serve, before fill.
  if (!(await devtools())) await browser(); // `browser` (or `open`) should have run before the ask
  steps.push(`browser ready ${Date.now() - t0} ms`);
  const budget = opts.budgetMs ?? FILL_BUDGET_MS;
  const served = await serveStart(device, { ...opts, budgetMs: Math.max(0, budget - (Date.now() - t0)) });
  if (!served.connected) return served.message;
  steps.push(`bridge ready ${Date.now() - t0} ms`);
  const cdp = await cdpConnect((await devtools()).webSocketDebuggerUrl);
  try {
    const { page, reused } = await tabFor(cdp, url);
    steps.push(reused ? `page already open ${Date.now() - t0} ms` : `page loaded ${Date.now() - t0} ms (run open first to have it ready)`);
    // A fill that outlasted the host's call limit is still pending in the page: pick it up, never click twice.
    const pending = readPending(f, url);
    const resumed = pending && findAnyButton((await page.tab("DOM.getDocument", { depth: -1, pierce: true })).root, [PENDING_LABEL, ...FILL_DONE]);
    const button = resumed || await fillButton(page);
    if (!button) throw new Error(`no Fill with Passport button on ${url}: the page has no password field the extension recognises, or the extension isn't loaded (run browser)`);
    const { object } = await page.tab("DOM.resolveNode", { nodeId: button.nodeId });
    const label = async () => (await page.tab("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { return this.textContent; }", returnByValue: true })).result.value;
    let click = Date.now();
    if (resumed) {
      click = pending.clickedAt;
      steps.push("picked up the fill already waiting for the Release tap");
    } else {
      await page.tab("DOM.scrollIntoViewIfNeeded", { nodeId: button.nodeId }).catch(() => {});
      const { model } = await page.tab("DOM.getBoxModel", { nodeId: button.nodeId });
      const q = model.border, x = (q[0] + q[4]) / 2, y = (q[1] + q[5]) / 2;
      click = Date.now();
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await page.tab("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
      }
    }
    let result = null, waited = !!resumed, still = false;
    const until = resumed ? Date.now() + Math.max(0, budget - (Date.now() - t0)) : t0 + budget;
    while (!result) {
      const now = await label();
      if (FILL_DONE.includes(now)) result = now;
      else if (now !== "Fill with Passport") waited = true;
      else if (waited) result = "Failed";
      else if (Date.now() - click > 3000) throw new Error("the click did not start a fill: the button did not change");
      if (result) break;
      if (Date.now() > until || Date.now() - click > RELEASE_WAIT_MS) { still = true; break; }
      await sleep(50);
    }
    if (still) {
      fs.writeFileSync(f.fillPending, JSON.stringify({ url, clickedAt: click }), { mode: 0o600 });
      return [`fill: still waiting after ${Math.round((Date.now() - click) / 1000)} s for the user to tap Release on the Prime (the prompt lapses after about 5 minutes).`,
        "The request is still pending in the page. Call fill again with the same url: it picks that request up and does not click again, so the user need not start over."].join("\n");
    }
    fs.rmSync(f.fillPending, { force: true });
    const done = Date.now();
    // Timings from the bridge's own log, when this script runs it
    const events = fs.existsSync(f.serveLog) ? bridgeEvents(fs.readFileSync(f.serveLog, "utf8"), click) : [];
    const first = events.find((e) => /request \S+ \(\w+\) sent to Passport/.test(e.text));
    const release = events.find((e) => /\(release_credential\) sent to Passport/.test(e.text));
    const failed = events.filter((e) => /request \S+ failed: /.test(e.text)).pop();
    const out = [`fill: ${result === "Filled" ? "filled" : `not filled (${result || "no answer from the Prime in time"})`}`];
    if (result === "Filled") {
      // Lengths only, so the agent can tell both fields got something. Never read the values out.
      const lengths = await page.evaluate(`(() => {
        const pw = document.querySelector('input[type="password"]');
        const inputs = [...document.querySelectorAll('input')].filter((i) => /^(text|email|tel|)$/.test(i.type) && i.offsetParent !== null);
        const before = inputs.filter((i) => pw && (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING));
        const user = before[before.length - 1];
        return { user: user ? user.value.length : null, password: pw ? pw.value.length : null };
      })()`);
      out.push(`username field: ${lengths.user ?? "none found"} characters; password field: ${lengths.password} characters`);
      if (opts.submit) {
        out.push(await submitLogin(page));
        out.push("The page now (this is how to confirm the sign-in: do not look at the browser yourself):");
        out.push(await pageSummary(page));
      }
    } else if (failed) {
      out.push(`the bridge says: ${failed.text.replace(/^request \S+ failed: /, "")}`);
      if (/Passport refused/.test(failed.text)) out.push("If the user did not Deny this: the Prime may no longer list this computer (its peer deleted, or the Prime reset). Run invite again with the user at the Prime.");
    }
    out.push(`timings: ${steps.join(", ")}${resumed ? " (clicked in the earlier call)" : `, clicked ${click - t0} ms`}`);
    if (first) out.push(`click to the first request leaving the bridge: ${first.at - click} ms`);
    if (release) out.push(`click to the release request leaving the bridge for the Prime: ${release.at - click} ms`);
    out.push(`click to the end (the user's tap included): ${((done - click) / 1000).toFixed(1)} s`);
    out.push("the page stays open in the plugin's browser");
    return out.join("\n");
  } finally { cdp.close(); }
}

// ---- MCP (stdio, newline-delimited JSON-RPC). Only steps that never prompt the Prime. ------------

const CONFIRM = { type: "boolean", description: "Must be true. Set it only after the user has told you they are at the Prime, unlocked. The tool refuses otherwise." };

const MCP_WAIT_MS = Number(process.env.PPA_MCP_WAIT_MS) || 40000;
const MCP_REPLY_LIMIT_MS = Number(process.env.PPA_MCP_REPLY_LIMIT_MS) || 52000;

// The MCP form of --confirmed-at-prime: the caller must pass the real boolean true.
export function gate(args, extra = {}) {
  if (args.user_confirmed_at_prime !== true) {
    throw new Error("refused: this step makes the Prime show a prompt that times out (a Release prompt after about 5 minutes). Ask the user to go to the Prime (unlocked, Passwords app open) and to tell you when they are there. Only then call this tool again with user_confirmed_at_prime set to true.");
  }
  // A host gives a tool call about 60 s; whatever waits for the user returns before that and is asked again.
  return { confirmedAtPrime: true, budgetMs: MCP_WAIT_MS, ...extra };
}

export const TOOLS = [
  ["foundation_prime_status", "Show what is set up for Passport Prime autofill on this computer: Tailscale, bridge, identity, pairing. Never prompts the Prime.", {}, () => status()],
  ["foundation_prime_install", "Download the bridge, and the USB relay for a Prime plugged into this computer, from the pinned GitHub release and check their SHA-256. Never prompts the Prime.", {}, () => install()],
  ["foundation_prime_init", "Create this computer's QL identity (a key kept only in the bridge's state file). Never prompts the Prime.", { name: { type: "string", description: "Name the Prime shows for this computer" } }, (a) => init(a.name)],
  ["foundation_prime_devices", "List where the Prime can be: local (plugged into this computer, no helper or Tailscale) and the user's Tailscale devices.", {}, () => devices()],
  ["foundation_prime_helper_command", "Return what the user runs on the computer the Prime is plugged into to set up the USB helper. Windows: one line, pasted once per Windows account, which installs and starts the Passport Prime Helper tray app. Linux: commands that start it in a terminal.", { target: { type: "string", enum: ["windows", "linux-x86_64", "linux-aarch64"] }, test: { type: "boolean", description: "Linux only: start the helper in network-test mode (no USB, no Prime prompt)" } }, (a) => helperCommand(a.target, a.test)],
  ["foundation_prime_check", "Check that the Prime can be reached: for local, over this computer's USB; otherwise the helper on that device answers over Tailscale and reaches the Prime over USB. If not, says why and what the user should do. Never prompts the Prime.", { device: { type: "string", description: "local, or the Tailscale device the Prime is plugged into" } }, (a) => check(a.device)],
  ["foundation_prime_browser", "Start Chromium with the Passwords extension for this agent (or reuse it) and set the extension up for the bridge. Never prompts the Prime. This browser is driven only through this plugin's tools: don't connect to its DevTools port or script it yourself.", {}, () => browser()],
  ["foundation_prime_open", "Open a login page in the plugin's browser ahead of a fill and check it has the Fill with Passport button. Returns the page's title and main heading. Never prompts the Prime. Never inspect the plugin's browser any other way (no DevTools, CDP, screenshots or page scripts).", { url: { type: "string" } }, (a) => openPage(a.url)],
  // The tools below make the Prime show a prompt (Allow or Release). A Release prompt lapses after about 5
  // minutes (the Passwords app on the Prime waits 5 minutes).
  // They refuse unless the caller passes user_confirmed_at_prime: true.
  ["foundation_prime_invite", "PROMPTS THE PRIME. Pair this computer with the Prime: the helper opens a QR code in a browser on the user's computer, and the user scans it with the Prime (Settings > Quantum Link > Connect new peer > Scan a code). Returns within seconds, once the code is showing (or says why it could not reach the helper); then run foundation_prime_status until it says paired. Refuses unless user_confirmed_at_prime is true: only pass true after the user said they are at the Prime. The pairing code lapses after 10 minutes.", { device: { type: "string", description: "local (the Prime is plugged into this computer), or the Tailscale device it is plugged into" }, user_confirmed_at_prime: CONFIRM }, (a) => invite(a.device, gate(a)), ["device"]],
  ["foundation_prime_serve", "PROMPTS THE PRIME. Start the bridge in the background and connect to the Prime; the first time ever, the Prime asks the user to Allow this computer (times out after about 5 minutes). Returns once connected, or after about 40 s saying it is still waiting for the user's Allow tap (the bridge keeps running): then run foundation_prime_status until it says connected, or call serve again. Do foundation_prime_browser and foundation_prime_open first. Refuses unless user_confirmed_at_prime is true: only pass true after the user said they are at the Prime, unlocked, with the Passwords app open.", { device: { type: "string", description: "local (the Prime is plugged into this computer), or the Tailscale device it is plugged into" }, user_confirmed_at_prime: CONFIRM }, (a) => serve(a.device, gate(a)), ["device"]],
  ["foundation_prime_fill", "PROMPTS THE PRIME. Click Fill with Passport on the login page in the plugin's own Chromium, so the Prime shows a Release prompt for that site (the user checks the site and taps Release; it times out after about 5 minutes; if it lapses, fill returns \"Timed out\": tell the user and call fill again at once while they are still at the Prime). Waits for the tap, but returns after about 40 s with \"still waiting\" if the user hasn't tapped yet: then call fill again with the same url, which picks up the same request and does not click again. Returns: filled or not, the username and password field lengths, timings, and (with submit) the page it ends on: its address (no query), title, main heading, a few hundred characters of visible text, and whether a password field is still showing. Use that to confirm the sign-in. Never returns field values; never read the filled field back, and never look at the plugin's browser any other way (no DevTools, CDP, screenshots or page scripts). Needs the bridge running (foundation_prime_serve). Refuses unless user_confirmed_at_prime is true.", { url: { type: "string", description: "The login page's http(s) URL, as opened with foundation_prime_open" }, device: { type: "string", description: "Only needed if the bridge is not running yet" }, submit: { type: "boolean", description: "After a successful fill, submit the login as a user would (the form's submit, or Enter); if the page does not react, click its visible login button once. Says which it did" }, user_confirmed_at_prime: CONFIRM }, (a) => fill(a.url, a.device, gate(a, { submit: a.submit === true })), ["url"]],
  ["foundation_prime_stop", "Stop the bridge and the plugin's Chromium. Never prompts the Prime.", {}, () => stop()],
  ["foundation_prime_dial_test", "Echo one record through the helper started in test mode. Never prompts the Prime.", { device: { type: "string" } }, (a) => dialTest(a.device)],
];

// What the server tells a client about one tool. Required: the device or url, and always the confirmation.
export function toolListing([name, description, props, , required]) {
  const must = required || Object.keys(props).filter((k) => k === "device" || k === "target" || k === "url");
  return { name, description, inputSchema: { type: "object", properties: props, required: [...new Set([...must, ...("user_confirmed_at_prime" in props ? ["user_confirmed_at_prime"] : [])])] } };
}

// Sent to the agent when it connects, so it has the rules and the order without reading SKILL.md.
// Keep it in step with skills/passport-passwords/SKILL.md.
export const INSTRUCTIONS = `Passport Prime autofill: log in with passwords the user releases on their Passport Prime, plugged into THEIR computer (usually a laptop), not this one.

WHERE THE PASSWORD GOES: foundation_prime_browser starts this plugin's own separate Chromium here, with the Passwords extension: the supported way for every agent, including Grok Bot. The password goes from the Prime into the login page inside that Chromium, and nowhere else. Its password manager and save/sync are already off. It does not replace or change any browser the user uses, and it will NOT fill a page in your own desktop browser or the user's. Open the login page with foundation_prime_open, fill with foundation_prime_fill, then use the site in that window.

TELL THE USER only what changes what they see or must choose, not on every fill. Never ask them to change a Chrome setting or create or switch a browser profile. Better than a password typed in chat or kept by an agent: it stays on the Prime until they tap Release, goes straight into the login field, never appears in chat, tool results or logs, this window won't offer to save it, and they approve each fill on the Prime. Once, at setup or if asked how safe: a password login must put the password in the form, so a bad agent able to inspect that page then could read the field; after sign-in this window holds the session, which is the point. Passkeys or sites signing in with the Prime directly would avoid that (not supported yet). New agent with no browser of its own: no need to contrast windows. If the user already uses you in a browser (history, logins, extensions), tell them once before the first fill that this login is in a separate window, without those. Don't fill that browser, merge the two, or add their extensions here; if they need them on the site, say plainly the signed-in session does not move to their usual browser.

RULES: Never call foundation_prime_invite, foundation_prime_serve or foundation_prime_fill until the user says they are at the Prime, unlocked, with the Passwords app open; they refuse without user_confirmed_at_prime: true. Tell them what they will tap; a Release prompt lapses after about 5 minutes ("Timed out": fill again at once). Never ask for a password, PIN, seed or key in chat. Never read, copy or print bridge.state. Never read a filled password field back; submit with submit: true (form submit or Enter; if the page doesn't react, it clicks the visible login button once). Never reach into the plugin's Chromium except through the plugin's tools: no DevTools port (9222), CDP, curl, screenshots, page scripts or reading the page yourself. Confirm sign-in only from what fill returns (address, title, heading, text, whether a password field is still showing); else tell the user what you couldn't confirm. On the user's computer, nothing but the setup line: no remote login, services, other startup entries or firewall changes. If the Prime denies a release (Rejected), stop and tell the user; don't retry.

Tools below are foundation_prime_<name>. SETUP, once: status, install, init (short name), devices (which has the Prime; local = this computer, no helper), helper_command for it (Windows: one PowerShell line per account), check (Linux test mode: dial_test); then, with the user at the Prime, invite and poll status until paired; the QID shown should match invite's.

EACH LOGIN, before asking the user anything: status (install again if it says out of date), check, browser, open with the login URL. Then ask them to say when they are at the Prime with the Passwords app open; then serve (first time they tap Allow) and fill. Calls return after about 40 s at most: if serve is still waiting, poll status; if fill is, call fill again with the same url (it never clicks twice). When done, foundation_prime_stop (closes that window).

HELPER: Passport Prime Helper, a tray app on their computer, must be running (menu: "Start with Windows"). If check, invite or serve say it doesn't answer or can't reach the Prime, pass on their reason as given and the fix: start Passport Prime Helper; wake and sign in to it; plug in and unlock the Prime; or if the app is missing or won't start, the setup line from helper-command again (safe to re-run); then check. Never start the helper another way; never ask the user to switch accounts or run other commands.

WHEN IT FAILS: "Open Passwords on Prime": ask them to open it, fill again. "Reconnect USB": foundation_prime_check.`;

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
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: slug, version: config.version }, instructions: INSTRUCTIONS } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") {
        return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map((tool) => toolListing(tool)) } });
      }
      if (method === "tools/call") {
        const tool = TOOLS.find((t) => t[0] === params.name);
        if (!tool) throw new Error(`unknown tool ${params.name}`);
        try {
          // Whatever a tool is still doing at the limit carries on; the caller is told to look at status.
          const slow = Symbol();
          let timer;
          const text = await Promise.race([tool[3](params.arguments || {}), new Promise((r) => { timer = setTimeout(r, MCP_REPLY_LIMIT_MS, slow); })]).finally(() => clearTimeout(timer));
          if (text === slow) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${tool[0]} is still running after ${Math.round(MCP_REPLY_LIMIT_MS / 1000)} s and carries on in the background. Run foundation_prime_status to see where things stand before trying again.` }], isError: true } });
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
  status                         what is set up here, and whether the bridge and browser run
  install                        download the bridge, check its SHA-256
  init [--name NAME]             create this computer's QL identity
  devices                        list Tailscale devices
  helper-command TARGET [--test] what the user runs on the Prime's computer (windows | linux-x86_64 | linux-aarch64)
  check DEVICE                   does the helper answer and reach the Prime over USB (no Prime prompt)
  dial-test DEVICE               echo through the helper in test mode (no Prime prompt)
  browser                        start Chromium with the extension, set up for the bridge (no Prime prompt)
  open URL                       open the login page in that browser ahead of the fill (no Prime prompt)
  stop                           stop the bridge and the browser
  invite DEVICE --confirmed-at-prime   pair: the helper shows a QR code the user scans with the Prime, then returns;
                                       status shows when it paired (PROMPTS THE PRIME)
  serve DEVICE --confirmed-at-prime    start the bridge in the background and connect to the Prime
                                       (the first time, the Prime asks to allow this computer)
  fill URL [DEVICE] --confirmed-at-prime [--submit]
                                 open URL in the browser and click Fill with Passport; the Prime shows
                                 Release at once. Reports filled or not and field lengths (PROMPTS THE PRIME)
  mcp                            serve the prompt-free steps as MCP tools on stdio`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (n) => rest.includes(n);
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const args = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1] === "--name"));
  const arg = args[0];
  const need = () => { if (!arg) throw new Error(`${cmd} needs a device name (see devices)`); return arg; };
  const opts = { confirmedAtPrime: flag("--confirmed-at-prime"), submit: flag("--submit") };
  switch (cmd) {
    case "status": return status();
    case "install": return install();
    case "init": return init(opt("--name"));
    case "devices": return devices();
    case "helper-command": return helperCommand(arg, flag("--test"));
    case "check": return check(need());
    case "dial-test": return dialTest(need());
    case "browser": return browser();
    case "open": return openPage(arg);
    case "stop": return stop();
    case "invite": return invite(need(), opts);
    case "serve": needPrimeOk(opts); return serve(need(), opts);
    case "fill": return fill(args[0], args[1], opts);
    case "mcp": mcp(); return null;
    default: return USAGE;
  }
}

// Node before 22 has WebSocket only behind a flag; DevTools needs it. Run again with the flag.
function needsWebSocketFlag() {
  return typeof globalThis.WebSocket === "undefined" && !process.execArgv.includes("--experimental-websocket");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (needsWebSocketFlag()) {
    const r = spawnSync(process.execPath, ["--experimental-websocket", "--no-warnings", ...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  main(process.argv.slice(2)).then((out) => { if (out) console.log(out); }, (e) => { console.error(e.message); process.exit(1); });
}
