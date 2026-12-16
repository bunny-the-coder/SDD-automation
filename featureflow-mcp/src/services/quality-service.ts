import path from "node:path";
import { existsSync } from "node:fs";
import { validateCommand, type FeatureflowConfig } from "../config.js";
import { runCommand, excerpt } from "./command-runner.js";
import type { QualityCommandResult } from "../domain/types.js";
import { FeatureflowError } from "../persistence/state-store.js";

export interface QualityOutcome {
  passed: boolean;
  results: QualityCommandResult[];
  skipped: { name: string; reason: string }[];
  test_commands_run: number;
}

/** Run an allowlisted command profile inside a workspace. Stops at the first required failure. */
export async function runQualityProfile(config: FeatureflowConfig, profile: string, workspace: string): Promise<QualityOutcome> {
  const cmds = config.quality_profiles[profile];
  if (!cmds) throw new FeatureflowError("unknown_profile", `quality profile '${profile}' is not configured (have: ${Object.keys(config.quality_profiles).join(", ")})`);
  for (const c of cmds) {
    const err = validateCommand(c);
    if (err) throw new FeatureflowError("command_not_allowed", `profile '${profile}' command '${c.name}': ${err}`);
  }
  const results: QualityCommandResult[] = [];
  const skipped: { name: string; reason: string }[] = [];
  let passed = true;
  let testsRun = 0;
  for (const c of cmds) {
    const cwd = path.resolve(workspace, c.cwd);
    if (!cwd.startsWith(path.resolve(workspace))) throw new FeatureflowError("path_outside_root", `cwd escapes workspace: ${c.cwd}`);
    if (c.when_file_exists && !existsSync(path.join(cwd, c.when_file_exists))) {
      skipped.push({ name: c.name, reason: `${c.when_file_exists} not found` });
      continue;
    }
    if (!passed) {
      skipped.push({ name: c.name, reason: "skipped after an earlier required command failed" });
      continue;
    }
    const r = await runCommand(c.argv, { cwd, timeoutMs: c.timeout_ms });
    const ok = r.exit_code === 0 && !r.timed_out;
    if (c.is_test) testsRun++;
    results.push({
      name: c.name,
      argv: c.argv,
      cwd: path.relative(workspace, cwd) || ".",
      exit_code: r.exit_code,
      timed_out: r.timed_out,
      duration_ms: r.duration_ms,
      output_excerpt: excerpt((r.spawn_error ? `spawn error: ${r.spawn_error}\n` : "") + r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : ""), 2500),
      passed: ok,
    });
    if (!ok && c.required) passed = false;
  }
  if (testsRun === 0) passed = false;
  return { passed, results, skipped, test_commands_run: testsRun };
}
