#!/usr/bin/env node
/**
 * Minimal MCP client: spawns the FeatureFlow server over stdio and calls tools.
 *   node dist/scripts/ff-call.js --list
 *   node dist/scripts/ff-call.js <tool> '<json-args>'
 * Uses the real MCP protocol, so it exercises exactly what Claude Code calls.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(here, "../src/index.js");

async function main() {
  const [toolName, rawArgs] = process.argv.slice(2);
  if (!toolName) {
    console.error("usage: ff-call --list | ff-call <tool> '<json-args>'");
    process.exit(2);
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env: { ...process.env } as Record<string, string>, stderr: "inherit" });
  const client = new Client({ name: "ff-call", version: "0.1.0" });
  await client.connect(transport);
  try {
    if (toolName === "--list") {
      const { tools } = await client.listTools();
      for (const t of tools) console.log(`${t.name}${t.annotations?.readOnlyHint ? " (read-only)" : ""}`);
      return;
    }
    const res = await client.callTool({ name: toolName, arguments: rawArgs ? JSON.parse(rawArgs) : {} });
    for (const c of res.content as { type: string; text?: string }[]) if (c.type === "text") console.log(c.text);
    if (res.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
