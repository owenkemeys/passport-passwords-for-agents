// SPDX-License-Identifier: GPL-3.0-or-later
// Generates every platform manifest from plugin.config.json, so the name lives in one place.
//   node tools/build.mjs           write them
//   node tools/build.mjs --check   fail if any is out of date
import fs from "node:fs";
import path from "node:path";
import { slugify } from "../skills/passport-passwords/scripts/ppa.mjs";

const c = JSON.parse(fs.readFileSync("plugin.config.json", "utf8"));
const name = slugify(c.displayName);
const script = "skills/passport-passwords/scripts/ppa.mjs";
const meta = { name, version: c.version, description: c.description, author: c.author,
  homepage: c.repository, repository: c.repository, license: c.license, keywords: c.keywords };
const server = (root) => ({ command: "node", args: [`${root}/${script}`, "mcp"] });

const out = {
  // Agent Plugins 1.0.0 (Codex, and Cursor/Grok Bot): root plugin.json + mcp.json
  "plugin.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", ...meta,
    extensions: { "com.openai": { onboardingSkill: "./skills/passport-passwords/SKILL.md", interface: {
      displayName: c.displayName, shortDescription: "Fill Passport Prime logins in a window your agent opens",
      longDescription: c.description, developerName: c.author.name, category: "Productivity",
      capabilities: ["Interactive"], websiteURL: c.repository } } } },
  "mcp.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { [name]: { type: "stdio", ...server("${PLUGIN_ROOT}") } } },
  // Claude Code
  ".claude-plugin/plugin.json": { ...meta, displayName: c.displayName,
    network: { hosts: ["github.com", "*.githubusercontent.com"] } },
  ".mcp.json": { mcpServers: { [name]: server("${CLAUDE_PLUGIN_ROOT}") } },
  ".claude-plugin/marketplace.json": { name: `${name}-dev`, owner: { name: c.author.name },
    metadata: { description: `Development marketplace for ${c.displayName}` },
    plugins: [{ name, source: "./", description: c.description }] },
  // Codex marketplace (this repo as a one-plugin marketplace)
  ".agents/plugins/marketplace.json": { name: `${name}-dev`, interface: { displayName: c.displayName },
    plugins: [{ name, source: { source: "local", path: "./" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }] },
  // Cursor marketplace (Grok Bot): same layout as the installed cursor-public plugins
  ".cursor-plugin/plugin.json": { ...meta, displayName: c.displayName, category: "integrations",
    logo: "extension/icons/icon-128.png", skills: "./skills/", mcpServers: "./cursor-mcp.json" },
  "cursor-mcp.json": { mcpServers: { [name]: server("${CURSOR_PLUGIN_ROOT}") } },
};

let stale = [];
for (const [file, obj] of Object.entries(out)) {
  const text = JSON.stringify(obj, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) stale.push(file);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
if (stale.length) { console.error(`out of date (run node tools/build.mjs): ${stale.join(", ")}`); process.exit(1); }
console.log(process.argv.includes("--check") ? "manifests up to date" : `wrote ${Object.keys(out).length} manifests for ${name}`);
