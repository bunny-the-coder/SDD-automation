import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const SAMPLE_PLAN = JSON.parse(readFileSync(path.join(here, "..", "examples", "sample-plan.json"), "utf8"));
export const clonePlan = () => JSON.parse(JSON.stringify(SAMPLE_PLAN));

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

/** Disposable repo with main + develop and git identity configured. */
export function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ff-test-")));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "FeatureFlow Test");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "README.md"), "# demo\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Quality config that runs node --test without network access; semgrep/npm audit off for speed. */
export function writeTestConfig(root: string) {
  mkdirSync(path.join(root, ".featureflow"), { recursive: true });
  writeFileSync(
    path.join(root, ".featureflow", "config.json"),
    JSON.stringify({
      schema_version: 1,
      default_max_attempts: 3,
      quality_profiles: { default: [{ name: "test", argv: ["node", "--test"], is_test: true, timeout_ms: 60000 }] },
      security: { run_semgrep: false, semgrep_configs: [], semgrep_timeout_ms: 1000, run_npm_audit: false },
    }),
  );
}

/** Simulate an agent committing work in a worktree. */
export function commitFile(wt: string, rel: string, content: string, msg: string): string {
  mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
  writeFileSync(path.join(wt, rel), content);
  git(wt, "add", rel);
  git(wt, "commit", "-q", "-m", msg);
  return git(wt, "rev-parse", "HEAD");
}

export const passingTest = (name: string) => `const test = require("node:test");\nconst assert = require("node:assert");\ntest("${name}", () => assert.ok(true));\n`;
