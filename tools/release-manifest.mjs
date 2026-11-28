// SPDX-License-Identifier: GPL-3.0-or-later
// Writes releases.json: the SHA-256 of every file in a release folder. The plugin trusts only these.
//   node tools/release-manifest.mjs <folder>
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("usage: release-manifest.mjs <folder>"); process.exit(2); }
const config = JSON.parse(fs.readFileSync("plugin.config.json", "utf8"));
const assets = {};
for (const name of fs.readdirSync(dir).sort()) {
  assets[name] = createHash("sha256").update(fs.readFileSync(path.join(dir, name))).digest("hex");
}
fs.writeFileSync("releases.json", JSON.stringify({ repo: config.release.repo, tag: config.release.tag, assets }, null, 2) + "\n");
console.log(`releases.json: ${Object.keys(assets).length} files for ${config.release.repo}@${config.release.tag}`);
