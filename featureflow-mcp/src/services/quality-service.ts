import path from "node:path";
import { existsSync } from "node:fs";
import { validateCommand, type FeatureflowConfig, type QualityCommand } from "../config.js";
import { runCommand, excerpt } from "./command-runner.js";
import { readCoverage } from "./coverage.js";
import type { CoverageResult, QualityCommandResult } from "../domain/types.js";
import { FeatureflowError } from "../persistence/state-store.js";

export interface QualityOutcome {
  passed: boolean;
  results: QualityCommandResult[];
  skipped: { name: string; reason: string }[];
  test_commands_run: number;
  coverage?: CoverageResult;
  e2e: { ran: number; passed: boolean };
  policy_failures: string[];
}

function evaluateCoverage(c: QualityCommand, stdout: string, cwd: string, policyMinLines?: number): CoverageResult {
  const spec = c.coverage!;
  const thresholds = { lines: spec.min_lines ?? policyMinLines, branches: spec.min_branches };
  const nums = readCoverage(spec.source, stdout, cwd, spec.file);
  if (!nums) return { source: spec.source, thresholds, passed: false, detail: `no coverage data found (${spec.source}${spec.file ? `: ${spec.file}` : ""})` };
  const fails: string[] = [];
  if (thresholds.lines !== undefined && (nums.lines === undefined || nums.lines < thresholds.lines)) fails.push(`lines ${nums.lines ?? "n/a"}% < ${thresholds.lines}%`);
  if (thresholds.branches !== undefined && (nums.branches === undefined || nums.branches < thresholds.branches)) fails.push(`branches ${nums.branches ?? "n/a"}% < ${thresholds.branches}%`);
  const summary = `lines ${nums.lines ?? "n/a"}%, branches ${nums.branches ?? "n/a"}%, functions ${nums.functions ?? "n/a"}%`;
  return { source: spec.source, ...nums, thresholds, passed: fails.length === 0, detail: fails.length ? `below threshold: ${fails.join("; ")} (${summary})` : summary };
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
  let coverage: CoverageResult | undefined;
  const e2e = { ran: 0, passed: true };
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
    let ok = r.exit_code === 0 && !r.timed_out;
    if (c.is_test || c.is_e2e) testsRun++;
    if (c.is_e2e) {
      e2e.ran++;
      if (!ok) e2e.passed = false;
    }
    const cov = c.coverage ? evaluateCoverage(c, r.stdout + "\n" + r.stderr, cwd, config.policy.min_line_coverage) : undefined;
    if (cov) {
      coverage ??= cov;
      if (!cov.passed) ok = false;
    }
    results.push({
      name: c.name,
      kind: c.is_e2e ? "e2e" : c.is_test ? "test" : "other",
      coverage: cov,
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
  const policy_failures: string[] = [];
  if (testsRun === 0) policy_failures.push("no test command ran");
  if (config.policy.require_e2e && e2e.ran === 0) policy_failures.push("policy requires end-to-end tests, but no is_e2e command ran");
  if (config.policy.require_e2e && e2e.ran > 0 && !e2e.passed) policy_failures.push("end-to-end tests failed");
  if (config.policy.min_line_coverage !== undefined) {
    if (!coverage) policy_failures.push(`policy requires >= ${config.policy.min_line_coverage}% line coverage, but no command reports coverage`);
    else if (coverage.lines === undefined || coverage.lines < config.policy.min_line_coverage)
      policy_failures.push(`line coverage ${coverage.lines ?? "n/a"}% is below the policy minimum ${config.policy.min_line_coverage}%`);
  }
  if (policy_failures.length) passed = false;
  return { passed, results, skipped, test_commands_run: testsRun, coverage, e2e, policy_failures };
}
