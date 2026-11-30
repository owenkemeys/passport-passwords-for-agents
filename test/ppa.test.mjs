// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import readline from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import zlib from "node:zlib";
import { INSTRUCTIONS, TOOLS, RELEASE_WAIT_MS, unreachable, clearCachedWorkers, LOCAL, isLocal, localProblem, disableBuiltInPasswordSaving, findChromium, gate, helperProblem, pairingStatus, probeHelper, reach, bridgeEvents, bridgeLogState, dataDir, extensionSettings, helperCommand, platformAsset, qrText, slug, slugify, unpackedExtensionId, verify } from "../skills/passport-passwords/scripts/ppa.mjs";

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
  const win = helperCommand("windows");
  const lines = win.split("\n");
  assert.equal(lines.length, 2, "Windows: a comment and one line to paste");
  assert.match(lines[0], /once per Windows account\. No admin needed/);
  assert.ok(win.includes(releases.assets["setup-helper.ps1"].toUpperCase()), "setup script pinned");
  assert.ok(win.includes(releases.assets["ql-usb-relay-windows-x86_64.exe"].toUpperCase()), "helper pinned");
  assert.match(lines[1], /if \(\(Get-FileHash -Algorithm SHA256 \$f\)\.Hash -ne '[0-9A-F]{64}'\) \{ throw .*\}; powershell /, "checked before it runs");
  assert.throws(() => helperCommand("windows", true), /no test mode/);
  const lin = helperCommand("linux-aarch64", true);
  for (const f of ["ql-usb-relay-linux-aarch64", "install-helper.sh", "run-helper.sh"]) assert.ok(lin.includes(releases.assets[f]), f);
  assert.match(lin, /run-helper\.sh --test$/);
  assert.throws(() => helperCommand("macos"), /no macOS build/);
});

// A stand-in helper: answers the probe the way `answer` says.
async function fakeHelper(answer) {
  const srv = net.createServer((sock) => {
    sock.once("data", () => {
      if (answer === "close") return sock.destroy();
      if (answer === "silent") return;
      const rec = Buffer.from(answer), len = Buffer.alloc(4);
      len.writeUInt32BE(rec.length);
      sock.end(Buffer.concat([len, rec]));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return srv;
}

test("the agent asks the helper whether it can reach the Prime, and every answer names what the user does", async () => {
  const ask = async (answer, ms) => {
    const srv = await fakeHelper(answer);
    try { return await probeHelper("127.0.0.1", srv.address().port, ms); } finally { srv.close(); }
  };
  assert.deepEqual(await ask("ql-usb-relay-status:ok: Passport Prime is on USB"), { kind: "ok", text: "Passport Prime is on USB" });
  assert.equal(helperProblem("laptop", { kind: "ok" }), null);
  const cases = [
    [await ask("ql-usb-relay-status:error: no Passport Prime on USB"), /doesn't see the Passport Prime on USB\. Ask the user to plug the Prime into laptop and unlock it/],
    [await ask("ql-usb-relay-status:error: Passport Prime's USB interface stays busy (Busy)"), /another program holds it.*Ask the user to close it/],
    // the port answers but nothing is behind it: Tailscale's forward with no helper in the account in use
    [await ask("close"), /no helper answered: Passport Prime Helper is not running in the account signed in on laptop now\. Ask the user to start Passport Prime Helper on laptop, the way they start any app there\. It is a tray app.*"Start with Windows".*setup line from helper-command for laptop again, to run in the account signed in there now\. It is safe to run again/],
    [await ask("silent", 800), /older version.*setup line from helper-command for laptop again.*safe to run again/],
    [await ask("ql-usb-relay-dial-test"), /test-mode helper.*without --test/],
    [await probeHelper("127.0.0.1", 1, 2000), /not reachable \(ECONNREFUSED\): Passport Prime Helper is not running on laptop.*asleep.*start Passport Prime Helper.*setup line/],
  ];
  for (const [r, re] of cases) {
    const text = helperProblem("laptop", r);
    assert.match(text, re, JSON.stringify(r));
    assert.match(text, /Nothing was started and nothing was shown on the Prime\./);
  }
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
  fs.appendFileSync(log, 'This computer is "Agent box", QID 11111111 22222222\npaired with "Passport", QID abcdefgh 12345678\n');
  assert.match(cli(["status"], { PPA_DATA: data }).stdout, /paired: recorded: this computer \("Agent box", QID 11111111 22222222\) was paired with "Passport" \(QID abcdefgh 12345678\) on \d{4}-.*status only knows that a pairing was made, not that the Prime still lists this computer: if serve says it isn't paired or is refused, run invite again/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, "paired"), "utf8")).ours === "11111111 22222222");
});

test("a pairing counts only for the identity it was made for", () => {
  const f = { paired: path.join(tmp("ppa-data-"), "paired") };
  const d = path.dirname(f.paired);
  Object.assign(f, { identityQid: path.join(d, "identity-qid"), inviteLog: path.join(d, "invite.log") });
  const rec = { ours: "11111111 22222222", oursName: "Agent box", peer: "KeyOS", peerQid: "aaaaaaaa bbbbbbbb", at: "2026-11-28T20:47:00.000Z" };
  fs.writeFileSync(f.paired, JSON.stringify(rec) + "\n");
  // no identity note (an identity made before the note existed): the record stands, worded as only a record
  assert.match(pairingStatus(f), /^recorded: .*paired with "KeyOS".*run invite again$/);
  // the identity this folder holds is the one it was made for
  fs.writeFileSync(f.identityQid, "11111111 22222222\n");
  assert.match(pairingStatus(f), /^recorded: /);
  // a different identity: not paired, and it says why
  fs.writeFileSync(f.identityQid, "99999999 88888888\n");
  assert.match(pairingStatus(f), /^no: the pairing on record \(made 2026-11-28T20:47:00.000Z\) was for an earlier identity \(QID 11111111 22222222\), not this computer's current one \(QID 99999999 88888888\)\. Run invite/);
  // a plain-text note from an older version isn't tied to any identity: ignored, and removed
  fs.rmSync(f.identityQid);
  fs.writeFileSync(f.paired, 'yes, with "KeyOS" (QID aaaaaaaa bbbbbbbb) on 2026-11-28T19:41:05.687Z\n');
  assert.equal(pairingStatus(f), null);
  assert.ok(!fs.existsSync(f.paired));
  // but a log of an invite that ended in pairing carries both QIDs, and rebuilds the record
  fs.writeFileSync(f.inviteLog, 'This computer is "Agent box", QID 11111111 22222222\npaired with "KeyOS", QID aaaaaaaa bbbbbbbb\n');
  assert.match(pairingStatus(f), /^recorded: this computer \("Agent box", QID 11111111 22222222\) was paired with "KeyOS"/);
  fs.writeFileSync(f.identityQid, "99999999 88888888\n");
  assert.match(pairingStatus(f), /^no: the pairing on record/);
});

test("serve says what a deleted peer looks like and what to do", () => {
  const src = fs.readFileSync(ppa, "utf8");
  assert.match(src, /If the user deleted this computer's peer on the Prime \(or reset it\), the pairing is gone: run invite again\./);
});

test("reach keeps trying within its limit, so a stale path that recovers once poked succeeds on the first call", async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r)); // closed: refused, like a path that isn't carrying traffic yet
  let poked = [];
  const server = net.createServer((c) => c.destroy());
  setTimeout(() => server.listen(port, "127.0.0.1"), 2500); // the path comes back after a couple of seconds
  const t = Date.now();
  await reach("laptop", "127.0.0.1", 8000, port, (h) => poked.push(h), () => null);
  assert.ok(Date.now() - t >= 2000 && Date.now() - t < 6000, `took ${Date.now() - t} ms`);
  assert.deepEqual(poked, ["127.0.0.1"], "the path was poked once");
  await new Promise((r) => server.close(r));
  await assert.rejects(reach("laptop", "127.0.0.1", 1500, port, () => {}, () => null), /did not answer within 2 s, after [2-9] tries \(ECONNREFUSED\)/);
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

// Runs the MCP server over stdio with the given requests; returns the replies by id.
function mcpCall(calls, env = {}) {
  const input = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 2, ...c }))].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync("node", [ppa, "mcp"], { input, encoding: "utf8", env: { ...process.env, ...env } });
  return Object.fromEntries(r.stdout.trim().split("\n").map((l) => JSON.parse(l)).map((m) => [m.id, m]));
}
const call = (name, args) => ({ method: "tools/call", params: { name, arguments: args } });

test("MCP serves every step, and the ones that prompt the Prime require the confirmation", () => {
  const out = mcpCall([{ method: "tools/list" }, call("foundation_prime_helper_command", { target: "windows", test: true })]);
  const tools = Object.fromEntries(out[2].result.tools.map((t) => [t.name, t]));
  for (const n of ["status", "install", "init", "devices", "helper_command", "check", "browser", "open", "dial_test", "invite", "serve", "fill", "stop"]) assert.ok(tools[`foundation_prime_${n}`], n);
  assert.equal(Object.keys(tools).length, 13);
  for (const n of ["invite", "serve", "fill"]) {
    const t = tools[`foundation_prime_${n}`];
    assert.equal(t.inputSchema.properties.user_confirmed_at_prime.type, "boolean", n);
    assert.ok(t.inputSchema.required.includes("user_confirmed_at_prime"), n);
    assert.match(t.description, /^PROMPTS THE PRIME/, n);
    assert.match(t.description, /user_confirmed_at_prime/, n);
  }
  assert.match(tools.foundation_prime_fill.description, /about 5 minutes.*Timed out.*call fill again at once/);
  assert.deepEqual(tools.foundation_prime_fill.inputSchema.required.sort(), ["url", "user_confirmed_at_prime"]);
  assert.equal(tools.foundation_prime_fill.inputSchema.properties.submit.type, "boolean");
  for (const n of ["status", "install", "init", "devices", "helper_command", "check", "browser", "open", "dial_test", "stop"]) {
    assert.ok(!("user_confirmed_at_prime" in tools[`foundation_prime_${n}`].inputSchema.properties), `${n} needs no confirmation`);
  }
  assert.match(out[3].result.content[0].text, /no test mode/); // Windows has none
  const win = mcpCall([call("foundation_prime_helper_command", { target: "windows" })]);
  assert.match(win[2].result.content[0].text, /Invoke-WebRequest/);
});

test("the prompting tools refuse without the confirmation, and a truthy non-boolean is not enough", () => {
  const data = tmp("ppa-data-");
  const refused = [];
  for (const [name, args] of [["invite", { device: "laptop" }], ["serve", { device: "laptop" }], ["fill", { url: "http://127.0.0.1:1/" }]]) {
    for (const extra of [{}, { user_confirmed_at_prime: false }, { user_confirmed_at_prime: "true" }, { user_confirmed_at_prime: 1 }]) {
      refused.push(call(`foundation_prime_${name}`, { ...args, ...extra }));
    }
  }
  const out = mcpCall(refused, { PPA_DATA: data });
  for (const id of Object.keys(out).filter((i) => i > 1)) {
    assert.equal(out[id].result.isError, true, id);
    assert.match(out[id].result.content[0].text, /^refused: .*times out \(a Release prompt after about 5 minutes\).*user_confirmed_at_prime set to true/, id);
  }
  assert.equal(Object.keys(out).length, 13);
  assert.ok(!fs.existsSync(path.join(data, "invite.log")) && !fs.existsSync(path.join(data, "serve.log")), "nothing was started");
});

test("with the confirmation the tools go on to their own checks, and PPA_BLOCK_PRIME still stops them", () => {
  const data = tmp("ppa-data-");
  let out = mcpCall([call("foundation_prime_serve", { device: "laptop", user_confirmed_at_prime: true })], { PPA_DATA: data, PPA_BLOCK_PRIME: "1" });
  assert.match(out[2].result.content[0].text, /PPA_BLOCK_PRIME/);
  out = mcpCall([call("foundation_prime_invite", { device: "laptop", user_confirmed_at_prime: true }),
    call("foundation_prime_fill", { url: "not a url", user_confirmed_at_prime: true })], { PPA_DATA: data });
  assert.match(out[2].result.content[0].text, /bridge is not installed/); // past the gate, stopped by its own check
  assert.match(out[3].result.content[0].text, /needs the login page's URL/);
  out = mcpCall([call("foundation_prime_stop", {})], { PPA_DATA: data });
  assert.match(out[2].result.content[0].text, /the bridge was not running/);
});

test("the MCP instructions carry the rules, the order, and where the password lands", () => {
  const out = mcpCall([]);
  const text = out[1].result.instructions;
  assert.equal(text, INSTRUCTIONS);
  for (const re of [
    /own separate Chromium/, /supported way for every agent, including Grok Bot/,
    /goes from the Prime into the login page inside that Chromium, and nowhere else/, /password manager and save\/sync are already off/,
    /does not replace or change any browser/, /will NOT fill a page in your own desktop browser/,
    /user_confirmed_at_prime: true/, /Passwords app open/, /lapses after about 5 minutes/, /Timed out": fill again at once/, /Never read a filled password field back/, /Never reach into the plugin's Chromium except through the plugin's tools/, /no DevTools port \(9222\), CDP/, /whether a password field is still showing/,
    /Never ask for a password, PIN, seed or key in chat/, /about 40 s at most/, /call fill again with the same url/, /never clicks twice/, /bridge\.state/, /Rejected/, /Open Passwords on Prime/,
  ]) assert.match(text, re);
  // every tool the instructions name exists
  for (const n of text.match(/foundation_prime_\w+/g)) assert.ok(TOOLS.some((t) => t[0] === n), n);
  // and SKILL.md says the same about the browser
  const skill = fs.readFileSync("skills/passport-passwords/SKILL.md", "utf8");
  for (const re of [/## Which browser the password lands in/, /supported path\s+for every agent, including Grok Bot/, /nowhere else/, /will \*\*not\*\* be filled/, /does not replace or change any browser/, /Never reach into the plugin's Chromium except through the plugin's tools/, /title, main heading/]) assert.match(skill, re);
  // both say what to tell the user, and when: for a new agent and for one the user already uses in a browser
  assert.match(text, /TELL THE USER only what changes what they see or must choose, not on every fill/);
  assert.match(skill, /## What to tell the user/);
  assert.match(skill, /only when it changes what they will see or a choice they\s+have to make, not on every fill/);
  for (const doc of [text, skill.replace(/\s+/g, " ")]) {
    for (const re of [
      /Never ask them to change a Chrome setting or (to )?create or switch\s+a browser profile/,
      /typ(ed|ing) (a|the) password (typed )?into chat|password typed in chat/, /stays? on the Prime until they tap (\*\*)?Release/,
      /never appears in (this )?chat,? (in )?tool results or (in )?logs/, /approve (each|every) fill on the Prime/,
      /once, (at|when first) (setting up|setup)|Once, at setup/i, /bad\s+agent (able to|that can) inspect that page/, /could (still )?read the field/,
      /holds the (signed-in )?session, which is the point/, /passkey/i, /(not supported|doesn't do those) yet/,
      /no need to contrast windows/, /already uses you in a browser/, /once,? before the first fill/, /separate window/,
      /merge the two/, /add their extensions/, /(does(n't| not) move the\s+signed-in\s+session\s+into|signed-in session does not move to) their usual browser/, /use the site in that( same)? window/,
    ]) assert.match(doc, re, re.source);
    assert.doesNotMatch(doc, /user-data-dir|Preferences|chrome:\/\//, "no browser-profile jargon");
  }
  for (const n of ["foundation_prime_fill", "foundation_prime_open", "foundation_prime_browser"]) assert.match(TOOLS.find((t) => t[0] === n)[1], /DevTools/, n);
  assert.ok(text.length < 4500, `instructions are ${text.length} characters`);
});

test("SKILL and the MCP instructions give the same helper repair and the same submit behaviour", () => {
  const skill = fs.readFileSync("skills/passport-passwords/SKILL.md", "utf8").replace(/\s+/g, " ");
  for (const doc of [INSTRUCTIONS, skill]) {
    for (const re of [
      /Passport Prime Helper/, /tray app/, /start Passport Prime Helper/, /"Start with Windows"/, /pass on (their|its) reason as (given|it gives it)/i,
      /wake .*sign in/, /plug in and unlock the Prime/, /setup line from `?helper-command`? again/, /safe to re-run/,
      /switch (or sign out of Windows )?accounts/, /([Nn]ever|Don't) start the helper (another|any other|some other) way/,
      /clicks the (page's )?visible login button once/,
    ]) assert.match(doc, re, re.source);
  }
});

test("local: the Prime on this computer's USB, with one fix named for each problem", () => {
  assert.equal(LOCAL, "local");
  assert.ok(isLocal("local") && !isLocal("laptop"));
  assert.equal(localProblem(""), null);
  const nothing = /Nothing was started and nothing was shown on the Prime\.$/;
  for (const [said, fix] of [
    ["no Passport Prime on USB", /plug the Prime into this computer \(the one you run on\) and unlock it/],
    ["Access denied (insufficient permissions)", /udev rule.*sudo install -m 644 '\/data\/70-passport-prime\.rules' \/etc\/udev\/rules\.d\/ && sudo udevadm control --reload && sudo udevadm trigger.*replug/],
    ["Passport Prime's USB interface stays busy (Resource busy); another ql-usb-relay", /Another program on this computer holds the Prime's USB link.*check local again/],
    ["USB is not available here: Other error", /USB is not available to this process/],
    ["Pipe error", /can't be reached over this computer's USB: Pipe error\. Ask the user to unplug and replug/],
  ]) {
    const text = localProblem(said, "/data/70-passport-prime.rules");
    assert.match(text, fix, said);
    assert.match(text, nothing, said);
  }
});

test("local needs no helper or Tailscale: the CLI says what to do instead", () => {
  const data = tmp("ppa-data-");
  let r = cli(["check", "local"], { PPA_DATA: data });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /the USB relay is not installed: run install first/);
  r = cli(["dial-test", "local"], { PPA_DATA: data });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /with local there is none\. Run check local instead/);
  assert.match(helperCommand("local"), /Nothing to run on another computer.*check local, invite local, serve local/);
  // No tailscale on PATH: devices still offers local.
  r = spawnSync(process.execPath, [ppa, "devices"], { encoding: "utf8", env: { ...process.env, PPA_DATA: data, PATH: "/nonexistent" } });
  assert.match(r.stdout, /^here .* local .*no helper, no Tailscale/m);
});

test("a browser start clears the cached extension code, so a plugin update takes effect", () => {
  const profile = path.join(tmp("ppa-profile-"), "chrome-profile");
  const cache = path.join(profile, "Default", "Service Worker", "ScriptCache");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "old-background.js"), "old");
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), "{}");
  clearCachedWorkers(profile);
  assert.equal(fs.existsSync(path.join(profile, "Default", "Service Worker")), false);
  assert.equal(fs.existsSync(path.join(profile, "Default", "Preferences")), true);
  clearCachedWorkers(path.join(tmp("ppa-profile-"), "none")); // nothing there yet is fine
});

test("the fill profile has Chrome's password manager and leak checks turned off, without clobbering other prefs", () => {
  const profile = path.join(tmp("ppa-profile-"), "chrome-profile");
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ some_other_pref: true, profile: { name: "keep-me" } }));
  disableBuiltInPasswordSaving(profile);
  const prefs = JSON.parse(fs.readFileSync(path.join(profile, "Default", "Preferences"), "utf8"));
  assert.equal(prefs.credentials_enable_service, false);
  assert.equal(prefs.credentials_enable_autosignin, false);
  assert.equal(prefs.profile.password_manager_enabled, false);
  assert.equal(prefs.profile.password_manager_leak_detection, false);
  assert.equal(prefs.some_other_pref, true);
  assert.equal(prefs.profile.name, "keep-me");
  const fresh = tmp("ppa-profile-fresh-");
  disableBuiltInPasswordSaving(path.join(fresh, "chrome-profile"));
  const created = JSON.parse(fs.readFileSync(path.join(fresh, "chrome-profile", "Default", "Preferences"), "utf8"));
  assert.equal(created.credentials_enable_service, false);
});

test("a Chromium is found from PPA_BROWSER or Playwright's download, newest first", () => {
  const home = tmp("ppa-home-");
  const exe = (v) => { const f = path.join(home, ".cache", "ms-playwright", `chromium-${v}`, "chrome-linux64", "chrome"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ""); return f; };
  fs.mkdirSync(path.join(home, ".cache", "ms-playwright", "chromium_headless_shell-9999", "chrome-headless-shell-linux64"), { recursive: true });
  const old = exe(900), newer = exe(1248);
  const onPath = ["chromium", "chromium-browser", "google-chrome-for-testing", "chrome"].some((b) => spawnSync("which", [b]).status === 0);
  if (!onPath) assert.equal(findChromium({}, home), newer);
  assert.equal(findChromium({ PPA_BROWSER: old }, home), old);
  assert.equal(findChromium({ PLAYWRIGHT_BROWSERS_PATH: path.join(home, "nowhere"), PPA_BROWSER: path.join(home, "missing") }, home), null);
  if (!onPath) assert.equal(findChromium({}, tmp("ppa-empty-")), null);
});

test("a dead tailnet path is reported in seconds, with the reason, before anything is started", async () => {
  const server = net.createServer((c) => c.destroy());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await reach("laptop", "127.0.0.1", 3000, port, () => {}, () => null); // answers: no error
  await new Promise((r) => server.close(r));
  const t = Date.now();
  await assert.rejects(reach("laptop", "127.0.0.1", 2500, port, () => {}, () => null), /laptop \(127\.0\.0\.1:\d+\) did not answer within 3 s, after \d+ tries \(ECONNREFUSED\)\. Nothing was started and nothing was shown on the Prime\..*not running in the account signed in on laptop, or laptop is asleep or offline.*stale.*setup line from helper-command for laptop again/);
  assert.ok(Date.now() - t < 5000);
});

test("when the helper doesn't answer, the agent is told the repair: wake and sign in if offline, start Passport Prime Helper, else the same setup line again", () => {
  const offline = unreachable("laptop", "100.64.0.9:19876", 20, 7, "no answer", false);
  assert.match(offline, /sees laptop as offline: it is asleep or shut down, nobody has signed in to it since it started, or Tailscale isn't running there\. Ask the user to wake laptop, sign in, check that Tailscale is connected there, and that Passport Prime Helper is running, then run check laptop again/);
  const online = unreachable("laptop", "100.64.0.9:19876", 20, 7, "no answer", true);
  assert.match(online, /sees laptop as online, so Passport Prime Helper is not running in the account signed in there \(not started since sign-in, quit, or never set up in that account\)/);
  for (const text of [offline, online, unreachable("laptop", "h:1", 20, 7, "no answer", null)]) {
    assert.match(text, /^laptop \(\S+\) did not answer within 20 s, after 7 tries \(no answer\)\. Nothing was started and nothing was shown on the Prime\./);
    assert.match(text, /Ask the user to start Passport Prime Helper on laptop, the way they start any app there/);
    assert.match(text, /setup line from helper-command for laptop again, to run in the account signed in there now\. It is safe to run again: it installs or updates Passport Prime Helper and starts it/);
    // never a sysadmin chore for the user, and never "switch account"
    assert.doesNotMatch(text, /switch (to )?(another|the other|a different) account|services\.msc|Task Scheduler|Start-Process|Startup folder|regedit|admin/i);
  }
});

test("through MCP, the steps that wait for the user are held to a budget well under a host's 60 s", () => {
  const g = gate({ user_confirmed_at_prime: true });
  assert.equal(g.confirmedAtPrime, true);
  assert.ok(g.budgetMs > 0 && g.budgetMs <= 45000, `budget ${g.budgetMs}`);
  assert.equal(gate({ user_confirmed_at_prime: true }, { submit: true }).submit, true);
});

test("a fill waits out the Prime's 5-minute Release prompt, and a later call can still pick it up", () => {
  assert.ok(RELEASE_WAIT_MS > 5 * 60 * 1000 && RELEASE_WAIT_MS < 6 * 60 * 1000, `wait ${RELEASE_WAIT_MS}`);
  const src = fs.readFileSync(new URL("../skills/passport-passwords/scripts/ppa.mjs", import.meta.url), "utf8");
  const pickUp = Number(src.match(/Date\.now\(\) - m\.clickedAt < (\d+)/)[1]);
  assert.ok(pickUp > RELEASE_WAIT_MS, `a pending fill is picked up for ${pickUp} ms`);
  // The extension waits on the bridge longer than the Prime waits on the user
  const bg = fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(bg, /\}, 6 \* 60 \* 1000\);/);
});

test("a tool still busy at the reply limit answers with where to look, and carries on", async () => {
  const data = tmp("ppa-data-");
  const slow = path.join(data, "slow-chromium");
  fs.writeFileSync(slow, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const p = spawn("node", [ppa, "mcp"], { env: { ...process.env, PPA_DATA: data, PPA_BROWSER: slow, PPA_MCP_REPLY_LIMIT_MS: "1500", PPA_DEVTOOLS_PORT: "19333" }, stdio: ["pipe", "pipe", "inherit"] });
  try {
    const rl = readline.createInterface({ input: p.stdout });
    const reply = new Promise((resolve) => rl.on("line", (l) => { const m = JSON.parse(l); if (m.id === 2) resolve(m); }));
    const t = Date.now();
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "foundation_prime_browser", arguments: {} } }) + "\n");
    const m = await reply;
    assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
    assert.equal(m.result.isError, true);
    assert.match(m.result.content[0].text, /foundation_prime_browser is still running after 2 s and carries on in the background\. Run foundation_prime_status/);
  } finally {
    p.kill();
    try { process.kill(Number(fs.readFileSync(path.join(data, "browser.pid"), "utf8"))); } catch {}
  }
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
