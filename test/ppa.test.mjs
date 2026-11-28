// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import zlib from "node:zlib";
import { bridgeEvents, bridgeLogState, dataDir, extensionSettings, helperCommand, platformAsset, qrText, slug, slugify, unpackedExtensionId, verify } from "../skills/passport-passwords/scripts/ppa.mjs";

const ppa = path.resolve("skills/passport-passwords/scripts/ppa.mjs");
const releases = JSON.parse(fs.readFileSync("releases.json", "utf8"));
const tmps = [];
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmps.push(d); return d; };
after(() => tmps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const cli = (args, env = {}) => spawnSync("node", [ppa, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("the slug comes from the one display name", () => {
  assert.equal(slugify("Passport Passwords for Agents"), "passport-passwords-for-agents");
  assert.equal(slug, slugify(JSON.parse(fs.readFileSync("plugin.config.json", "utf8")).displayName));
});

test("every generated manifest is current and carries the name", () => {
  const r = spawnSync("node", ["tools/build.mjs", "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  for (const f of ["plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"]) {
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).name, slug, f);
  }
});

test("renaming in plugin.config.json reaches every manifest", () => {
  const dir = tmp("ppa-rename-");
  fs.cpSync(".", dir, { recursive: true, filter: (p) => !p.includes(".git") });
  const cfgPath = path.join(dir, "plugin.config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.displayName = "Prime Fill";
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal(spawnSync("node", ["tools/build.mjs"], { cwd: dir }).status, 0);
  const all = ["plugin.json", "mcp.json", ".mcp.json", "cursor-mcp.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".cursor-plugin/plugin.json", ".agents/plugins/marketplace.json"]
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n").replace(/https:\/\/\S+/g, ""); // the repo URL is a location, not the name
  assert.ok(!all.includes("passport-passwords-for-agents"), "old name survived the rename");
  assert.ok(all.includes("prime-fill"));
});

test("unpacked extension ID matches Chrome's (known pair from the demo box)", () => {
  assert.equal(unpackedExtensionId("/workspace/prime-ql-autofill/passport-passwords/extension"), "hmhfapggphalabfmcdkkocjgbggbhilf");
});

test("a download that doesn't match releases.json is refused", () => {
  const name = "passwords-ql-bridge-linux-x86_64";
  assert.throws(() => verify(name, Buffer.from("tampered")), /checksum mismatch/);
  assert.throws(() => verify("not-in-release", Buffer.from("x")), /not listed/);
});

test("bridge asset is picked per server architecture, and other platforms say so", () => {
  assert.equal(platformAsset("passwords-ql-bridge", "linux", "arm64"), "passwords-ql-bridge-linux-aarch64");
  assert.equal(platformAsset("passwords-ql-bridge", "linux", "x64"), "passwords-ql-bridge-linux-x86_64");
  assert.throws(() => platformAsset("passwords-ql-bridge", "darwin", "arm64"), /no passwords-ql-bridge build/);
});

test("helper commands pin every file to its release checksum", () => {
  const win = helperCommand("windows", true);
  for (const f of ["ql-usb-relay-windows-x86_64.exe", "install-helper.ps1", "run-helper.ps1"]) {
    assert.ok(win.includes(releases.assets[f].toUpperCase()), f);
  }
  assert.match(win, /'-Test'/);
  assert.match(win, /Start-Process powershell -WindowStyle Hidden .*'-LogFile'/); // no console window
  assert.match(win, /Stop-Process -Name ql-usb-relay/);
  assert.doesNotMatch(helperCommand("windows", false), /-Test/);
  const lin = helperCommand("linux-aarch64", true);
  for (const f of ["ql-usb-relay-linux-aarch64", "install-helper.sh", "run-helper.sh"]) assert.ok(lin.includes(releases.assets[f]), f);
  assert.match(lin, /run-helper\.sh --test$/);
  assert.throws(() => helperCommand("macos"), /no macOS build/);
});

test("Prime-prompting steps refuse without confirmation, and always under PPA_BLOCK_PRIME", () => {
  const data = tmp("ppa-data-");
  for (const args of [["invite", "laptop"], ["serve", "laptop"], ["fill", "https://example.com/login", "laptop"]]) {
    let r = cli(args, { PPA_DATA: data });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /--confirmed-at-prime/);
    r = cli([...args, "--confirmed-at-prime"], { PPA_DATA: data, PPA_BLOCK_PRIME: "1" });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /PPA_BLOCK_PRIME/);
  }
});

// A greyscale PNG of `grid` (true = dark) laid out like the bridge's: 4-module quiet zone, square
// modules, and rows using every PNG filter so the decoder's unfiltering is exercised.
function qrPng(grid, m) {
  const n = grid.length, w = (n + 8) * m;
  const px = (x, y) => { const r = Math.floor(y / m) - 4, c = Math.floor(x / m) - 4; return r >= 0 && c >= 0 && r < n && c < n && grid[r][c] ? 0 : 255; };
  const raw = Buffer.alloc(w * (w + 1));
  for (let y = 0; y < w; y++) {
    const f = y % 5; raw[y * (w + 1)] = f;
    for (let x = 0; x < w; x++) {
      const a = x ? px(x - 1, y) : 0, b = y ? px(x, y - 1) : 0, c = x && y ? px(x - 1, y - 1) : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      raw[y * (w + 1) + 1 + x] = (px(x, y) - pred) & 255;
    }
  }
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length); h.write(type, 4, "latin1"); return Buffer.concat([h, body, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(w, 4); ihdr[8] = 8;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("the pairing QR is printed as text, module for module", () => {
  const n = 25;
  // finder-like corner so the top-left module is dark, the rest a fixed pattern
  const grid = Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => (r < 7 && c < 7) ? (r % 6 === 0 || c % 6 === 0 || (r > 1 && r < 5 && c > 1 && c < 5)) : (r * 7 + c * 3) % 5 < 2));
  const text = qrText(qrPng(grid, 7)).split("\n");
  assert.equal(text.length, Math.ceil((n + 4) / 2));
  for (const line of text) assert.equal([...line].length, n + 4); // one column per module
  const light = (r, c) => r < n + 4 && !(r >= 2 && c >= 2 && r < n + 2 && c < n + 2 && grid[r - 2][c - 2]);
  for (let r = 0; r < n + 4; r++) {
    for (let c = 0; c < n + 4; c++) {
      const ch = [...text[r >> 1]][c];
      const lit = r % 2 ? "\u2588\u2584".includes(ch) : "\u2588\u2580".includes(ch);
      assert.equal(lit, light(r, c), `module ${r - 2},${c - 2}`);
    }
  }
  assert.throws(() => qrText(Buffer.from("not a png")), /not a PNG/);
});

test("status reports how the last invite ended", () => {
  const data = tmp("ppa-data-");
  const log = path.join(data, "invite.log");
  fs.writeFileSync(log, "Pairing QR written to x\nError: pairing failed (the link is gone). Treat it as possible interference: this invite is void.\n");
  assert.match(cli(["status"], { PPA_DATA: data }).stdout, /paired: no: pairing failed \(the link is gone\)/);
  fs.appendFileSync(log, 'paired with "Passport", QID abcdefgh 12345678\n');
  assert.match(cli(["status"], { PPA_DATA: data }).stdout, /paired: yes, with "Passport" \(QID abcdefgh 12345678\)/);
  assert.ok(fs.existsSync(path.join(data, "paired")));
});

test("the bridge's log tells the agent where the link stands", () => {
  const at = (t) => `[2026-11-28T16:56:${t}Z INFO  passwords_ql_bridge]`;
  let log = `${at("10.100")} asking Passport for access to the Passwords app (approve it on Passport if asked)\n`;
  assert.match(bridgeLogState(log), /waiting for the user to Allow/);
  log += `${at("11.000")} connected, with access to the Passwords app\n`;
  assert.equal(bridgeLogState(log), "connected, with access to the Passwords app");
  log += `${at("27.500")} request 1 (establish_session) sent to Passport\n`;
  log += `${at("27.520")} request 1 failed: Open the Passwords app on your Passport Prime, then try again\n`;
  assert.equal(bridgeLogState(log), "last request failed: Open the Passwords app on your Passport Prime, then try again");
  log += `${at("40.000")} Passport session ended (None); the next request connects again\n`;
  assert.match(bridgeLogState(log), /connects again on the next request/);
  const events = bridgeEvents(log, Date.parse("2026-11-28T16:56:27.000Z"));
  assert.deepEqual(events.map((e) => e.at - Date.parse("2026-11-28T16:56:27.000Z")).slice(-3), [500, 520, 13000]);
  assert.equal(events.find((e) => /sent to Passport/.test(e.text)).text, "request 1 (establish_session) sent to Passport");
});

test("the browser command sets the extension up for the bridge, on loopback", () => {
  assert.deepEqual(extensionSettings("127.0.0.1:9876"), { developerMode: true, transportKind: "ws", wsServerUrl: "ws://127.0.0.1:9876" });
});

test("status says when the installed bridge isn't the pinned build", () => {
  const data = tmp("ppa-data-");
  assert.match(cli(["status"], { PPA_DATA: data }).stdout, /bridge: not installed \(run install\)/);
  fs.writeFileSync(path.join(data, "passwords-ql-bridge"), "an older build");
  assert.match(cli(["status"], { PPA_DATA: data }).stdout, /bridge: installed, but not the build agents-helper-v\S+ pins .*run install/);
});

test("data folder is the same for the CLI and MCP, and can be overridden", () => {
  assert.equal(dataDir({ PPA_DATA: "/x" }), "/x");
  assert.equal(dataDir({ XDG_DATA_HOME: "/d" }), path.join("/d", slug));
});

test("MCP lists only prompt-free tools and answers a call", () => {
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "foundation_prime_helper_command", arguments: { target: "windows", test: true } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync("node", [ppa, "mcp"], { input, encoding: "utf8" });
  const msgs = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  const names = msgs.find((m) => m.id === 2).result.tools.map((t) => t.name);
  assert.ok(names.includes("foundation_prime_status"));
  assert.ok(!names.some((n) => /invite|serve|fill/.test(n)), names.join());
  assert.match(msgs.find((m) => m.id === 3).result.content[0].text, /Invoke-WebRequest/);
});

test("no compiled files or secrets in the package", () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.name === ".git" || e.name === "node_modules" ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(".")) {
    const head = fs.readFileSync(f).subarray(0, 4);
    assert.ok(!(head[0] === 0x7f && head.toString("latin1", 1, 4) === "ELF") && head.toString("latin1", 0, 2) !== "MZ", `binary: ${f}`);
    assert.ok(!/\.state$|\.pem$|\.key$/.test(f), `secret-looking file: ${f}`);
  }
});
