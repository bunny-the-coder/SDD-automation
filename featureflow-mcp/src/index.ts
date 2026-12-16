#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Workflow } from "./workflow.js";
import { buildServer } from "./server.js";

async function main() {
  // The server is confined to the Git repository containing FEATUREFLOW_PROJECT_ROOT (default: cwd).
  const dir = process.env.FEATUREFLOW_PROJECT_ROOT || process.cwd();
  const wf = await Workflow.open(dir);
  const server = buildServer(wf);
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel; diagnostics go to stderr only
  console.error(`featureflow-mcp ready (repo: ${wf.root})`);
}

main().catch((e) => {
  console.error(`featureflow-mcp failed to start: ${(e as Error).message}`);
  process.exit(1);
});
