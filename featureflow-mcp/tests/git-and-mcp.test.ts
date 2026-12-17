import { describe, it, expect } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GitService } from "../src/services/git-service.js";
import { runQualityProfile } from "../src/services/quality-service.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { commitFile, git, makeRepo } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("git service safety", () => {
  it("refuses worktree paths outside the managed directory and bad branch names", async () => {
    const repo = makeRepo();
    const g = new GitService(repo);
    expect(() => g.assertManagedPath(path.join(repo, "..", "escape"))).toThrow(/outside/);
    expect(() => g.assertBranchName("main")).toThrow();
    expect(() => g.assertBranchName("feature/../x")).toThrow();
    await expect(g.addWorktree("feature/ok", "/tmp/elsewhere", "main")).rejects.toMatchObject({ code: "path_outside_root" });
  });

  it("reports merge conflicts without changing the target branch", async () => {
    const repo = makeRepo();
    git(repo, "branch", "develop");
    const g = new GitService(repo);
    const a = await g.addWorktree("feature/a", path.join(g.worktreesDir, "a"), "develop");
    commitFile(a.path, "README.md", "A\n", "a");
    const b = await g.addWorktree("feature/b", path.join(g.worktreesDir, "b"), "develop");
    commitFile(b.path, "README.md", "B\n", "b");
    await g.mergeNoFF("develop", "feature/a", "merge a");
    const dev = git(repo, "rev-parse", "develop");
    await expect(g.mergeNoFF("develop", "feature/b", "merge b")).rejects.toMatchObject({ code: "merge_conflict" });
    expect(git(repo, "rev-parse", "develop")).toBe(dev);
  });
});

describe("quality command policy", () => {
  it("rejects non-allowlisted executables", async () => {
    const cfg = { ...DEFAULT_CONFIG, quality_profiles: { evil: [{ name: "x", argv: ["bash", "-c", "echo hi"], cwd: ".", timeout_ms: 1000, required: true, is_test: true }] } };
    await expect(runQualityProfile(cfg, "evil", makeRepo())).rejects.toMatchObject({ code: "command_not_allowed" });
  });

  it("enforces timeouts", async () => {
    const cfg = { ...DEFAULT_CONFIG, quality_profiles: { slow: [{ name: "sleep", argv: ["node", "-e", "setTimeout(()=>{},10000)"], cwd: ".", timeout_ms: 1000, required: true, is_test: true }] } };
    const r = await runQualityProfile(cfg, "slow", makeRepo());
    expect(r.passed).toBe(false);
    expect(r.results[0].timed_out).toBe(true);
  });
});

describe("MCP server over stdio", () => {
  it("lists tools and answers sdd_health / structured errors", async () => {
    const repo = makeRepo();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(here, "..", "dist", "src", "index.js")],
      env: { ...process.env, FEATUREFLOW_PROJECT_ROOT: repo } as Record<string, string>,
      stderr: "ignore",
    });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const n of ["sdd_init_project", "sdd_save_plan", "sdd_get_ready_tasks", "sdd_claim_task", "git_merge_approved_feature", "sdd_get_live_activity", "ai_get_provider_status"]) expect(names).toContain(n);
      expect(names.some((n) => /shell|exec/i.test(n))).toBe(false);
      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual(["sdd", "sdd_continue", "sdd_status"]);
      const start = await client.getPrompt({ name: "sdd", arguments: { description: "Build a todo app" } });
      const text = (start.messages[0].content as { text: string }).text;
      expect(text).toContain("Build a todo app");
      expect(text).toContain("sdd_save_plan");
      const h = await client.callTool({ name: "sdd_health", arguments: {} });
      const body = JSON.parse((h.content as { text: string }[])[0].text);
      expect(body.repo_root).toBe(repo);
      expect(body.initialised).toBe(false);
      const err = await client.callTool({ name: "sdd_get_status", arguments: {} });
      expect(err.isError).toBe(true);
      expect(JSON.parse((err.content as { text: string }[])[0].text).error).toBe("not_initialised");
    } finally {
      await client.close();
    }
  });
});
