// SPDX-License-Identifier: GPL-3.0-or-later
//
// Test stand-ins for test/fill-flow.sh, on loopback only: a login page, and a bridge that answers
// the extension like the Passwords app would, with one made-up login and no Prime. It logs like the
// real bridge, so `fill` can time the click against it.
//   node standin-bridge.mjs PAGE_PORT BRIDGE_PORT LOG [app-closed | slow:MS]
// With slow:MS it holds back the release_credential answer for MS ms, like a user slow to tap Release.
// With app-closed it answers every request the way the bridge does when the Passwords app is closed.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";

const [pagePort, bridgePort, logFile, mode] = process.argv.slice(2);
const log = (text) => fs.appendFileSync(logFile, `[${new Date().toISOString()} INFO  standin] ${text}\n`);
const USER = "alex@example.test", PASSWORD = "not-a-real-password-1234";

http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  // /done stands for the page after a sign-in: a heading and a status line, and a text area whose content
  // the summary must never repeat. Anything else is the login page.
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/attempt" || u.pathname === "/decoy") { log(`page ${u.pathname.slice(1)} ${u.searchParams.get("p") || ""}`); res.end("ok"); return; }
  if (u.pathname === "/done" && u.searchParams.get("via")) log(`page signed in via ${u.searchParams.get("via")}`);
  // Login pages a form submit alone doesn't sign in from (test/fill-flow.sh):
  // /script-button: a form whose submit does nothing; its Log In button is a script (type="button").
  // /no-form: no form at all; Sign in is a div with role="button".
  // Both have decoys after the real button that must never be clicked.
  // /wrong-password: an ordinary form that answers "Incorrect password" in place: submitted once, never twice.
  const fields = `<input type="email" name="user" autocomplete="username"><input type="password" name="pw" autocomplete="current-password">`;
  const decoys = `<button type="button" onclick="fetch('/decoy?p=google')">Sign in with Google</button><a href="#" onclick="fetch('/decoy?p=forgot');return false">Forgot password?</a>`;
  if (u.pathname === "/script-button") {
    res.end(`<!doctype html><title>Stand-in script login</title><h1>Sign in</h1><form onsubmit="return false">${fields}
      <button type="button" onclick="location.href='/done?via=script-button'">Log In</button>${decoys}</form>`);
    return;
  }
  if (u.pathname === "/no-form") {
    res.end(`<!doctype html><title>Stand-in formless login</title><h1>Sign in</h1><div>${fields}
      <div role="button" tabindex="0" style="display:inline-block;padding:4px;border:1px solid" onclick="location.href='/done?via=no-form'">Sign in</div>${decoys}</div>`);
    return;
  }
  if (u.pathname === "/wrong-password") {
    res.end(`<!doctype html><title>Stand-in wrong password</title><h1>Sign in</h1>
      <form onsubmit="fetch('/attempt?p=wrong-password'); document.getElementById('msg').textContent = 'Incorrect password'; return false">${fields}
      <button type="submit">Log in</button></form><p id="msg"></p>`);
    return;
  }
  if (u.pathname === "/done") {
    res.end(`<!doctype html><title>Stand-in account</title><h1>Welcome back, Alex</h1><p>You are signed in.</p>
      <textarea>textarea-content-must-not-appear</textarea><script>var hiddenScript = "script-text-must-not-appear";</script>`);
    return;
  }
  res.end(`<!doctype html><title>Stand-in login</title><h1>Sign in</h1><form action="/done" method="get">
    <input type="email" name="user" autocomplete="username"><input type="password" name="pw" autocomplete="current-password">
    <button type="submit">Log in</button></form>`);
}).listen(Number(pagePort), "127.0.0.1");

// One text frame out (servers don't mask)
function frame(text) {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
}

// Complete client frames in `buf`, unmasked: [{ op, text }], and what is left over
function frames(buf) {
  const out = [];
  for (;;) {
    if (buf.length < 2) break;
    let len = buf[1] & 127, at = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); at = 4; }
    else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); at = 10; }
    if (buf.length < at + 4 + len) break;
    const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    out.push({ op: buf[0] & 15, text: data.toString() });
    buf = buf.subarray(at + 4 + len);
  }
  return [out, buf];
}

let key = null;
function answer(req) {
  if (mode === "app-closed") return { error: { code: 99, message: "Open the Passwords app on your Passport Prime, then try again" } };
  switch (req.method) {
    case "establish_session": {
      const me = crypto.generateKeyPairSync("x25519");
      const host = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(req.params.host_pubkey, "hex").toString("base64url") }, format: "jwk" });
      const shared = crypto.diffieHellman({ privateKey: me.privateKey, publicKey: host });
      key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("vaults-bridge v1 session"), 32));
      return { result: { device_pubkey: Buffer.from(me.publicKey.export({ format: "jwk" }).x, "base64url").toString("hex") } };
    }
    case "list_credentials": return { result: { credentials: [{ username: USER }] } };
    case "release_credential": {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
      const sealed = Buffer.concat([iv, c.update(PASSWORD), c.final(), c.getAuthTag()]).toString("hex");
      return { result: { username: USER, password_sealed: sealed } };
    }
    default: return { error: { code: 99, message: `stand-in has no ${req.method}` } };
  }
}

const bridge = http.createServer();
bridge.on("upgrade", (req, socket) => {
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  log(`extension connected from origin ${req.headers.origin}`);
  let buf = Buffer.alloc(0);
  socket.on("data", (d) => {
    let got;
    [got, buf] = frames(Buffer.concat([buf, d]));
    for (const { op, text } of got) {
      if (op === 8) return socket.end();
      if (op !== 1) continue;
      const req = JSON.parse(text);
      log(`request ${req.id} (${req.method}) sent to Passport`);
      const reply = answer(req);
      if (reply.error) log(`request ${req.id} failed: ${reply.error.message}`);
      const send = () => socket.write(frame(JSON.stringify({ id: req.id, ...reply })));
      if (mode?.startsWith("slow:") && req.method === "release_credential") setTimeout(send, Number(mode.slice(5)));
      else send();
    }
  });
  socket.on("error", () => {});
});
bridge.listen(Number(bridgePort), "127.0.0.1", () => log("listening"));
