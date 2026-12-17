#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Workflow } from "./workflow.js";
import { buildServer } from "./server.js";

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** `featureflow-mcp install-commands`: install the personal /sdd slash command into ~/.claude/commands. */
function installCommands(): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = path.resolve(here, "..", "..", "..", "claude-commands", "sdd.md");
  if (!existsSync(src)) throw new Error(`command file not found in package: ${src}`);
  const dir = path.join(os.homedir(), ".claude", "commands");
  const dest = path.join(dir, "sdd.md");
  mkdirSync(dir, { recursive: true });
  const next = readFileSync(src, "utf8");
  if (existsSync(dest)) {
    if (readFileSync(dest, "utf8") === next) {
      console.log(`/sdd is already installed and up to date: ${dest}`);
      return;
    }
    copyFileSync(dest, `${dest}.bak`);
    console.log(`Existing ${dest} backed up to ${dest}.bak`);
  }
  writeFileSync(dest, next);
  console.log(`Installed /sdd command: ${dest}\nRestart claude, then run: /sdd <what you want to build>`);
}

async function main() {
  if (process.argv[2] === "install-commands") {
    installCommands();
    return;
  }
  // The server is confined to the Git repository containing FEATUREFLOW_PROJECT_ROOT (default: cwd).
  const dir = process.env.FEATUREFLOW_PROJECT_ROOT || process.cwd();
  const wf = await Workflow.open(dir);
  const server = buildServer(wf);
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel; diagnostics go to stderr only
  console.error(`featureflow-mcp ready (repo: ${wf.root})`);
  if (process.stdin.isTTY)
    console.error(
      "Note: this is an MCP stdio server. It is running and waiting for an MCP client (e.g. Claude Code) on stdin;\n" +
        "it has no web UI and prints nothing else. Press Ctrl+C to stop. To use it, start `claude` in the repo root\n" +
        "and approve the 'featureflow' server, or call tools with: node featureflow-mcp/dist/scripts/ff-call.js --list",
    );
}

main().catch((e) => {
  console.error(`featureflow-mcp failed to start: ${(e as Error).message}`);
  process.exit(1);
});
