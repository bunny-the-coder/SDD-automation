# SDD-automation

**FeatureFlow MCP**: an MCP server that lets Claude Code run a Spec-Driven Development workflow with
server-enforced rules. Claude writes the plan and the tasks. The server checks dependencies, test
evidence, and quality and security gates, and merges a feature into `develop` only after you approve
its exact commit.

## Quick start: add it to any repository

```bash
# for you, in every repository:
claude mcp add featureflow --scope user -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation

# or for a team, in one repository (writes a .mcp.json to commit; teammates approve it via /mcp):
claude mcp add featureflow --scope project -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation
```

Then start `claude` in the repository and run:

```
/mcp__featureflow__sdd <describe what you want to build>
```

For a shorter `/sdd <description>`, install the personal command once:

```bash
mkdir -p ~/.claude/commands && curl -fsSL https://raw.githubusercontent.com/bunny-the-coder/SDD-automation/main/claude-commands/sdd.md -o ~/.claude/commands/sdd.md
```

## Documentation

- [`featureflow-mcp/README.md`](featureflow-mcp/README.md): install, Claude Code setup, the workflow
  step by step, configuration, tool reference and troubleshooting
- [`CLAUDE.md`](CLAUDE.md): the rules Claude follows when using FeatureFlow, and the subagent prompt
  template
- [`BUILD_STATUS.md`](BUILD_STATUS.md): build log, test evidence and known limitations

## Repository layout

| Path | Contents |
|---|---|
| `featureflow-mcp/` | The MCP server (TypeScript) and its tests |
| `.mcp.json` | Registers the server with Claude Code for this repository |
| `.featureflow/` | Created at runtime in the managed repository; holds plan, state and reports. Not committed |
