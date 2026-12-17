import path from "node:path";
import { existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { StateStore, FeatureflowError, nowIso, type MutationContext } from "./persistence/state-store.js";
import { GitService, slugify } from "./services/git-service.js";
import { validatePlan, type PlanValidation } from "./domain/plan-validator.js";
import { findTask, featureTasks, readinessOf, readyTasks, refreshReadiness, taskCounts } from "./domain/dag-scheduler.js";
import { evaluateMergeGates, evaluatePreApprovalGates, latestApproval, latestQualityRun, blockingFindings, type GateCheck } from "./domain/merge-guard.js";
import { renderFeatureReport, renderFeedbackMd, renderPlanMd, renderStatusMd, planMarker } from "./render/markdown.js";
import { configPath, defaultConfigFor, loadConfig, loadAiConfig, AI_ENV_FILE, type AiProviderName } from "./config.js";
import { setupAiEnv } from "./services/ai-env.js";
import { runQualityProfile } from "./services/quality-service.js";
import { OWASP_CHECKLIST, runNpmAuditForChanges, runSemgrep, runSecretPatterns, type RawFinding } from "./services/security-service.js";
import { AiProvider } from "./services/ai-provider.js";
import {
  ACTIVE_TASK_STATUSES,
  CommandEvidenceSchema,
  PlanFeatureSchema,
  type Attempt,
  type FeatureState,
  type FeatureflowState,
  type FeedbackEntry,
  type Plan,
  type PlanFeature,
  type PlanInput,
  type SecurityFinding,
  type Severity,
  type TaskState,
  type TaskStatus,
} from "./domain/types.js";

export const TaskResultInputSchema = z.object({
  task_id: z.string(),
  agent_id: z.string(),
  status: z.enum(["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"]),
  summary: z.string().min(1).max(4000),
  changed_files: z.array(z.string()).default([]),
  tests_added: z.array(z.string()).default([]),
  commands: z.array(CommandEvidenceSchema).default([]),
  unresolved_issues: z.array(z.string()).default([]),
  commit_sha: z.string().optional(),
});
export type TaskResultInput = z.input<typeof TaskResultInputSchema>;

const TDD_CONTRACT = [
  "1. Read the task, acceptance criteria, contracts and existing code.",
  "2. Report progress TESTS_WRITTEN after writing/updating tests FIRST.",
  "3. Run the tests and capture the expected failure (phase 'red').",
  "4. Report IMPLEMENTING; make the smallest change that satisfies the tests.",
  "5. Report TESTING; run the tests again (phase 'green'). Bounded fix cycles only.",
  "6. Run lint/typecheck/build if available.",
  "7. Commit on your workspace branch, then call sdd_record_task_result with real commands, exit codes and output excerpts.",
  "Never weaken tests to make them pass. Never report a command you did not run.",
].join("\n");

function isRelSafe(p: string): boolean {
  return !!p && !p.startsWith("/") && !p.split(/[\\/]/).includes("..");
}

export class Workflow {
  readonly store: StateStore;
  readonly git: GitService;

  constructor(readonly root: string) {
    this.store = new StateStore(root);
    this.git = new GitService(root);
    this.store.afterCommit = () => this.renderStatus();
  }

  /** Regenerate .featureflow/status.md (running work, loops per task/feature, attention items). */
  renderStatus(): void {
    const state = this.store.readState();
    if (!state) return;
    writeFileSync(path.join(this.store.dir, "status.md"), renderStatusMd(this.store.readPlan(), state, this.store.readFeedback(), this.store.readEvents(0, 1_000_000)));
  }

  /** Resolve the Git toplevel of `dir`; the server is confined to it. */
  static async open(dir: string): Promise<Workflow> {
    const top = await GitService.toplevel(dir);
    if (!top) throw new FeatureflowError("not_a_repo", `${dir} is not inside a Git repository`);
    return new Workflow(top);
  }

  // ------------------------------------------------------------------ helpers

  private requirePlan(ctx: { plan?: Plan }): Plan {
    if (!ctx.plan) throw new FeatureflowError("no_plan", "no plan saved yet; call sdd_save_plan first");
    return ctx.plan;
  }

  private requireFeature(state: FeatureflowState, plan: Plan, featureId: string): { def: PlanFeature; fs: FeatureState } {
    const def = plan.features.find((f) => f.id === featureId);
    const fs = state.features[featureId];
    if (!def || !fs) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    return { def, fs };
  }

  private requireTask(state: FeatureflowState, plan: Plan, taskId: string): { ts: TaskState; featureId: string } {
    const found = findTask(plan, taskId);
    const ts = state.tasks[taskId];
    if (!found || !ts) throw new FeatureflowError("unknown_task", `unknown task ${taskId}`);
    return { ts, featureId: found.featureId };
  }

  private requireOwner(ts: TaskState, agentId: string) {
    if (!ts.agent_id || ts.agent_id !== agentId)
      throw new FeatureflowError("not_owner", `task ${ts.id} is claimed by ${ts.agent_id ?? "nobody"}, not ${agentId}`);
    if (!ACTIVE_TASK_STATUSES.includes(ts.status)) throw new FeatureflowError("not_running", `task ${ts.id} is ${ts.status}, not running`);
  }

  private async featureHead(fs: FeatureState): Promise<string> {
    if (!fs.branch) throw new FeatureflowError("no_workspace", `feature ${fs.id} has no workspace; call git_create_feature_workspace`);
    const sha = await this.git.revParse(fs.branch);
    if (!sha) throw new FeatureflowError("ref_missing", `branch ${fs.branch} no longer exists`);
    return sha;
  }

  private emitReadiness(ctx: MutationContext, plan: Plan): string[] {
    const promoted = refreshReadiness(ctx.state, plan);
    for (const id of promoted) ctx.emit({ type: "task_ready", task_id: id, feature_id: ctx.state.tasks[id].feature_id, message: `${id} is ready: all of its own dependencies are complete` });
    return promoted;
  }

  private invalidateApproval(ctx: MutationContext, fs: FeatureState, reason: string) {
    const a = latestApproval(fs.approvals);
    if (a && (a.status === "PENDING" || a.status === "APPROVED")) {
      a.status = "INVALIDATED";
      a.invalidated_reason = reason;
      ctx.emit({ type: "approval_invalidated", feature_id: fs.id, message: `approval for ${a.sha.slice(0, 10)} invalidated: ${reason}` });
    }
  }

  private invalidateAcceptance(ctx: MutationContext, fs: FeatureState, reason: string) {
    if (fs.acceptance?.valid) {
      fs.acceptance.valid = false;
      ctx.emit({ type: "acceptance_invalidated", feature_id: fs.id, message: `feature acceptance invalidated: ${reason}` });
    }
  }

  /** Regenerate plan.md and feedback.md from the structured sources of truth. */
  renderArtifacts(featureReport?: string): void {
    const state = this.store.readState();
    const plan = this.store.readPlan();
    const feedback = this.store.readFeedback();
    mkdirSync(this.store.dir, { recursive: true });
    writeFileSync(path.join(this.store.dir, "feedback.md"), renderFeedbackMd(feedback));
    if (state && plan) {
      writeFileSync(path.join(this.store.dir, "plan.md"), renderPlanMd(plan, state, feedback));
      if (featureReport) {
        mkdirSync(path.join(this.store.dir, "reports"), { recursive: true });
        writeFileSync(path.join(this.store.dir, "reports", `${featureReport}-report.md`), renderFeatureReport(plan, state, featureReport, feedback));
      }
    }
  }

  private writeReport(featureId: string, diffSummary?: string) {
    const state = this.store.readState();
    const plan = this.store.readPlan();
    if (!state || !plan) return;
    mkdirSync(path.join(this.store.dir, "reports"), { recursive: true });
    writeFileSync(path.join(this.store.dir, "reports", `${featureId}-report.md`), renderFeatureReport(plan, state, featureId, this.store.readFeedback(), diffSummary));
  }

  // ------------------------------------------------------------------ project & plan

  async health() {
    const state = this.store.readState();
    return {
      server: "featureflow-mcp",
      version: "0.1.0",
      repo_root: this.root,
      state_dir: this.store.dir,
      initialised: !!state,
      project: state ? { id: state.project_id, name: state.project_name, status: state.project_status, workflow: state.workflow_status } : undefined,
      ai_provider: loadAiConfig(this.root).provider,
    };
  }

  async initProject(input: { project_name: string; repository_root?: string; base_branch?: string; create_base_branch_from?: string }) {
    const base = input.base_branch ?? "develop";
    if (input.repository_root) {
      const top = await GitService.toplevel(input.repository_root);
      if (top !== this.root)
        throw new FeatureflowError("root_mismatch", `repository_root resolves to ${top ?? "no repo"}, but this server is confined to ${this.root}`);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(base) || base.includes("..")) throw new FeatureflowError("bad_branch", `invalid base branch ${base}`);
    const existing = this.store.readState();
    if (existing) return { already_initialised: true, project_id: existing.project_id, git_root: this.root, base_branch: existing.base_branch, state_dir: this.store.dir };

    let created_base = false;
    if (!(await this.git.branchExists(base))) {
      if (!input.create_base_branch_from)
        throw new FeatureflowError("base_missing", `base branch '${base}' does not exist. Re-run with create_base_branch_from (e.g. "main") to create it.`);
      const from = await this.git.revParse(input.create_base_branch_from);
      if (!from) throw new FeatureflowError("ref_missing", `cannot resolve ${input.create_base_branch_from}`);
      await this.git.createBranch(base, from);
      created_base = true;
    }
    await this.git.ensureLocalExcludes();
    if (!existsSync(configPath(this.root))) {
      mkdirSync(this.store.dir, { recursive: true });
      writeFileSync(configPath(this.root), JSON.stringify(defaultConfigFor(this.root), null, 2) + "\n");
    }
    const at = nowIso();
    const initial: FeatureflowState = {
      schema_version: 1,
      project_id: `ff-${randomUUID().slice(0, 8)}`,
      project_name: input.project_name,
      repo_root: this.root,
      base_branch: base,
      project_status: "INITIALISED",
      workflow_status: "IDLE",
      features: {},
      tasks: {},
      last_event_seq: 0,
      created_at: at,
      updated_at: at,
    };
    const baseSha = await this.git.revParse(base);
    const res = await this.store.mutate(
      (ctx) => {
        ctx.emit({ type: "project_initialised", message: `project '${input.project_name}' initialised on base branch ${base}${created_base ? ` (created from ${input.create_base_branch_from})` : ""}`, data: { base_sha: baseSha } });
        return { project_id: ctx.state.project_id };
      },
      { initial },
    );
    this.renderArtifacts();
    return { ...res, git_root: this.root, base_branch: base, base_sha: baseSha, created_base_branch: created_base, state_dir: this.store.dir, config: configPath(this.root) };
  }

  async savePlan(raw: unknown, changeSummary: string) {
    const v = validatePlan(raw);
    if (!v.valid || !v.plan) return { saved: false, validation: { ...v, plan: undefined } };
    const input = v.plan;
    const result = await this.store.mutate((ctx) => {
      const { state } = ctx;
      const prev = ctx.plan;
      if (prev) {
        const started = Object.values(state.features).filter((f) => f.status !== "PLANNED");
        if (started.length)
          throw new FeatureflowError("plan_in_execution", `features ${started.map((f) => f.id).join(", ")} have started; use sdd_update_feature_plan to change a feature`);
        if (state.original_problem_statement && input.project.problem_statement !== state.original_problem_statement)
          throw new FeatureflowError("problem_statement_changed", "the original problem statement must not be overwritten; record scope changes as feedback and plan updates instead");
      }
      const at = nowIso();
      const version = (prev?.version ?? 0) + 1;
      const plan: Plan = {
        ...input,
        plan_id: prev?.plan_id ?? `plan-${randomUUID().slice(0, 8)}`,
        version,
        created_at: prev?.created_at ?? at,
        updated_at: at,
        change_log: [...(prev?.change_log ?? []), { version, at, summary: changeSummary }],
      };
      ctx.setPlan(plan);
      state.original_problem_statement ??= input.project.problem_statement;
      state.plan_id = plan.plan_id;
      state.plan_version = version;
      state.project_status = "PLANNED";
      if (state.plan_approval) {
        delete state.plan_approval;
        ctx.emit({ type: "plan_approval_cleared", message: "plan changed; previous plan approval no longer applies" });
      }
      const cfg = loadConfig(this.root);
      const keepTasks = new Set<string>();
      state.features = {};
      for (const f of plan.features) {
        state.features[f.id] = { id: f.id, status: "PLANNED", phase: "planned", quality_runs: [], findings: [], approvals: [], updated_at: at };
        for (const t of f.tasks) {
          keepTasks.add(t.id);
          state.tasks[t.id] = { id: t.id, feature_id: f.id, status: "PENDING", max_attempts: t.max_attempts ?? cfg.default_max_attempts, attempts: [], updated_at: at };
        }
      }
      for (const id of Object.keys(state.tasks)) if (!keepTasks.has(id)) delete state.tasks[id];
      ctx.emit({ type: "plan_saved", message: `plan v${version} saved: ${plan.features.length} features, ${v.task_count} tasks — ${changeSummary}`, data: { plan_id: plan.plan_id } });
      return { plan_id: plan.plan_id, version };
    });
    this.renderArtifacts();
    return {
      saved: true,
      ...result,
      feature_count: v.feature_count,
      task_count: v.task_count,
      warnings: v.warnings,
      files: { plan_json: this.store.planPath, plan_md: path.join(this.store.dir, "plan.md") },
    };
  }

  /** Validate the stored plan, and reconcile plan.json with state.json and plan.md. */
  validateStoredPlan(): PlanValidation & { reconciliation: string[] } {
    const plan = this.store.readPlan();
    if (!plan) throw new FeatureflowError("no_plan", "no plan saved yet");
    const { plan: _p, ...v } = validatePlan(plan);
    const state = this.store.requireState();
    const recon: string[] = [];
    const planTaskIds = new Set(plan.features.flatMap((f) => f.tasks.map((t) => t.id)));
    for (const id of planTaskIds) if (!state.tasks[id]) recon.push(`task ${id} is in plan.json but missing from state.json`);
    for (const id of Object.keys(state.tasks)) if (!planTaskIds.has(id)) recon.push(`task ${id} is in state.json but not in plan.json`);
    for (const f of plan.features) if (!state.features[f.id]) recon.push(`feature ${f.id} missing from state.json`);
    if (state.plan_version !== plan.version) recon.push(`state.json references plan v${state.plan_version}, plan.json is v${plan.version}`);
    const mdPath = path.join(this.store.dir, "plan.md");
    if (!existsSync(mdPath)) recon.push("plan.md is missing");
    else {
      const md = readFileSync(mdPath, "utf8");
      if (!md.startsWith(planMarker(plan))) recon.push("plan.md was generated from a different plan version; regenerate it (any mutating tool does)");
      for (const id of planTaskIds) if (!md.includes(`| ${id} |`)) recon.push(`plan.md has no row for task ${id}`);
    }
    return { ...v, valid: v.valid && recon.length === 0, reconciliation: recon };
  }

  async approvePlan(approver: string, comment: string) {
    const r = this.validateStoredPlan();
    if (!r.valid) throw new FeatureflowError("plan_invalid", "plan is not valid; fix it before approval", { errors: r.errors, reconciliation: r.reconciliation });
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      ctx.state.plan_approval = { approved_by: approver, comment, at: nowIso(), plan_version: plan.version };
      ctx.state.project_status = "PLAN_APPROVED";
      ctx.emit({ type: "plan_approved", actor: "user", message: `plan v${plan.version} approved by ${approver}`, data: { comment } });
      return { plan_version: plan.version, approved_by: approver };
    });
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ status (read-only)

  async getStatus(opts: { recent_events?: number } = {}) {
    const state = this.store.requireState();
    const plan = this.store.readPlan();
    const features = [];
    for (const f of plan?.features ?? []) {
      const fs = state.features[f.id];
      let head: string | undefined;
      if (fs?.branch) head = await this.git.revParse(fs.branch);
      const appr = fs ? latestApproval(fs.approvals) : undefined;
      const q = fs ? latestQualityRun(fs.quality_runs) : undefined;
      features.push({
        id: f.id,
        title: f.title,
        status: fs?.status,
        phase: fs?.phase,
        branch: fs?.branch,
        worktree: fs?.worktree_path,
        head_sha: head,
        tasks: f.tasks.map((t) => {
          const ts = state.tasks[t.id];
          return { id: t.id, title: t.title, status: ts?.status, agent: ts?.agent_id, attempt: ts?.attempts.length ? `${ts.attempts.length} of ${ts.max_attempts}` : undefined, depends_on: t.depends_on };
        }),
        quality: q ? { passed: q.passed, head_sha: q.head_sha, stale: !!head && q.head_sha !== head } : undefined,
        security: fs?.security ? { status: fs.security.status, open_high_or_critical: blockingFindings(fs.findings).length, findings: fs.findings.length } : undefined,
        acceptance: fs?.acceptance ? { valid: fs.acceptance.valid, by: fs.acceptance.accepted_by } : undefined,
        approval: appr ? { status: appr.status, sha: appr.sha, stale: !!head && appr.sha !== head && appr.status !== "INVALIDATED" } : undefined,
        merge: fs?.merge,
      });
    }
    return {
      project: { id: state.project_id, name: state.project_name, status: state.project_status, workflow: state.workflow_status, workflow_reason: state.workflow_reason, base_branch: state.base_branch },
      plan: plan ? { id: plan.plan_id, version: plan.version, approved: !!state.plan_approval && state.plan_approval.plan_version === plan.version } : undefined,
      active_feature: state.active_feature_id,
      task_counts: taskCounts(Object.values(state.tasks)),
      features,
      recent_events: this.store.readEvents(0, opts.recent_events ?? 10),
      files: { status_md: path.join(this.store.dir, "status.md"), plan_md: path.join(this.store.dir, "plan.md"), feedback_md: path.join(this.store.dir, "feedback.md"), reports: path.join(this.store.dir, "reports") },
    };
  }

  async getLiveActivity(sinceSeq = 0, limit = 30) {
    const state = this.store.requireState();
    const plan = this.store.readPlan();
    const fid = state.active_feature_id;
    const fs = fid ? state.features[fid] : undefined;
    const fdef = fid && plan ? plan.features.find((f) => f.id === fid) : undefined;
    const tasks = fdef ? fdef.tasks.map((t) => state.tasks[t.id]).filter(Boolean) : [];
    const describe = (ts: TaskState) => {
      const cur = ts.attempts[ts.attempts.length - 1];
      const prev = ts.attempts[ts.attempts.length - 2];
      return {
        id: ts.id,
        title: fdef?.tasks.find((t) => t.id === ts.id)?.title,
        status: ts.status,
        agent: ts.agent_id ?? "not assigned",
        workspace: ts.workspace ? `${ts.workspace.branch} @ ${ts.workspace.path}` : fs?.worktree_path ? `${fs.branch} @ ${fs.worktree_path}` : "not created",
        attempt: ts.attempts.length ? `${ts.attempts.length} of ${ts.max_attempts}` : `0 of ${ts.max_attempts}`,
        current_action: ts.current_action ?? "not reported",
        previous_attempt: prev ? `${prev.outcome ?? "unknown"}${prev.last_error ? ` — ${prev.last_error}` : ""}` : undefined,
        retry_reason: cur?.retry_reason,
        files_changed: cur?.result?.changed_files,
        commit: cur?.result?.commit_sha,
        stop_requested: ts.stop_requested?.reason,
        blocked_reason: ts.blocked_reason,
      };
    };
    const counts = taskCounts(tasks);
    const active = tasks.filter((t) => ACTIVE_TASK_STATUSES.includes(t.status)).map(describe);
    const others = tasks.filter((t) => !ACTIVE_TASK_STATUSES.includes(t.status)).map(describe);
    const q = fs ? latestQualityRun(fs.quality_runs) : undefined;
    const appr = fs ? latestApproval(fs.approvals) : undefined;
    const checks = [
      `Quality gates: ${q ? `${q.passed ? "passed" : "FAILED"} at ${q.head_sha.slice(0, 10)} (actual run recorded)` : "not run"}`,
      `Coverage: ${q?.coverage ? q.coverage.detail : q ? "not measured" : "not run"}`,
      `Security review: ${fs?.security ? `${fs.security.status}; open critical/high: ${blockingFindings(fs.findings).length}` : "not started"}`,
      `Acceptance: ${fs?.acceptance ? (fs.acceptance.valid ? `accepted by ${fs.acceptance.accepted_by}` : "invalidated") : "not given"}`,
      `Approval: ${appr ? `${appr.status} for ${appr.sha.slice(0, 10)}` : "not requested"}`,
    ];
    const blocked = tasks.filter((t) => t.status === "BLOCKED" || t.status === "FAILED");
    const needsUser: string[] = [];
    if (blocked.length) needsUser.push(`tasks needing direction: ${blocked.map((t) => `${t.id} (${t.status}${t.blocked_reason ? `: ${t.blocked_reason}` : ""})`).join("; ")}`);
    if (appr?.status === "PENDING") needsUser.push(`merge approval pending for ${appr.sha}`);
    if (state.workflow_status === "PAUSED") needsUser.push("workflow is paused; resume when ready");
    let next = "No active feature. Brief the user on the next feature, then create its workspace.";
    if (fs) {
      if (counts.ready) next = `Claim and implement ready tasks: ${tasks.filter((t) => t.status === "READY").map((t) => t.id).join(", ")}`;
      else if (counts.running) next = "Wait for running tasks to report results.";
      else if (counts.completed === counts.total) next = !q || !q.passed ? "Integrate and run quality gates." : !fs.security || fs.security.status !== "completed" ? "Run and complete the security review." : !fs.acceptance?.valid ? "Demo the feature and collect user feedback/acceptance." : !appr || appr.status !== "APPROVED" ? "Request/record SHA-bound merge approval." : "Merge the approved feature.";
    }
    const events = this.store.readEvents(sinceSeq, limit);
    const display = [
      `PROJECT: ${state.project_name}`,
      `WORKFLOW: ${state.workflow_status}${state.workflow_reason ? ` (${state.workflow_reason})` : ""}`,
      `FEATURE: ${fid ? `${fid} — ${fdef?.title}` : "none active"}`,
      `PHASE: ${fs?.phase ?? "—"}`,
      ``,
      `ACTIVE TASKS`,
      ...(active.length
        ? active.flatMap((t) => [`- ${t.id} — ${t.title}`, `  Agent: ${t.agent} | Status: ${t.status} | Attempt: ${t.attempt}`, `  Current action: ${t.current_action}`, ...(t.previous_attempt ? [`  Previous attempt: ${t.previous_attempt}`] : [])])
        : ["- none running"]),
      ``,
      `TASK COUNTS`,
      `Completed: ${counts.completed} | Running: ${counts.running} | Ready: ${counts.ready} | Pending: ${counts.pending} | Failed: ${counts.failed} | Blocked: ${counts.blocked}`,
      ``,
      `LATEST CHECKS`,
      ...checks.map((c) => `- ${c}`),
      ``,
      `NEXT ACTION`,
      next,
      ``,
      `CONTROL`,
      `${state.workflow_status === "RUNNING" ? "Workflow can be paused." : state.workflow_status === "PAUSED" ? "Workflow can be resumed." : `Workflow is ${state.workflow_status}.`} ${needsUser.length ? `User input needed: ${needsUser.join("; ")}` : "No user approval is currently required."}`,
    ].join("\n");
    return {
      workflow_status: state.workflow_status,
      active_feature: fid ? { id: fid, title: fdef?.title, status: fs?.status, phase: fs?.phase } : undefined,
      active_tasks: active,
      other_tasks: others,
      task_counts: counts,
      task_completion: counts.total ? `${counts.completed}/${counts.total} tasks completed` : undefined,
      checks,
      user_input_required: needsUser,
      next_action: next,
      latest_event_seq: state.last_event_seq,
      last_activity_at: state.updated_at,
      events,
      display,
    };
  }

  // ------------------------------------------------------------------ feature briefing & workspace

  async getFeatureBriefing(featureId: string) {
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      const { def, fs } = this.requireFeature(ctx.state, plan, featureId);
      if (!fs.briefed_at) {
        fs.briefed_at = nowIso();
        ctx.emit({ type: "feature_briefed", feature_id: featureId, message: `briefing for ${featureId} retrieved for presentation to the user` });
      }
      // parallel waves: depth in the feature-local DAG
      const depth = new Map<string, number>();
      const d = (id: string): number => {
        if (depth.has(id)) return depth.get(id)!;
        const t = def.tasks.find((x) => x.id === id)!;
        const v = t.depends_on.length ? 1 + Math.max(...t.depends_on.map(d)) : 0;
        depth.set(id, v);
        return v;
      };
      def.tasks.forEach((t) => d(t.id));
      const waves: string[][] = [];
      for (const [id, v] of depth) (waves[v] ??= []).push(id);
      return {
        feature: def,
        status: fs.status,
        tasks: def.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          purpose: t.description,
          expected_output: t.expected_output,
          depends_on: t.depends_on,
          acceptance_criteria: t.acceptance_criteria,
          status: ctx.state.tasks[t.id]?.status,
        })),
        parallel_waves: waves.map((w, i) => ({ wave: i + 1, tasks: w, note: w.length > 1 ? "these tasks can run in parallel" : undefined })),
        note: "Waves are a guide only: each task becomes ready as soon as its own dependencies complete.",
        feedback_history: this.store.readFeedback().filter((e) => e.feature_id === featureId),
        instructions:
          "Present this briefing to the user (purpose, scope, acceptance criteria, tasks, dependencies, tests, security, risks) and capture corrections via sdd_record_user_feedback / sdd_update_feature_plan before implementation.",
      };
    });
    return out;
  }

  async createFeatureWorkspace(featureId: string, baseBranch?: string) {
    const out = await this.store.mutate(async (ctx) => {
      const { state } = ctx;
      const plan = this.requirePlan(ctx);
      const { def, fs } = this.requireFeature(state, plan, featureId);
      if (!state.plan_approval || state.plan_approval.plan_version !== plan.version)
        throw new FeatureflowError("plan_not_approved", "the current plan version has not been approved by the user (sdd_approve_plan)");
      if (state.active_feature_id && state.active_feature_id !== featureId)
        throw new FeatureflowError("feature_active", `feature ${state.active_feature_id} is still active; it must be merged before ${featureId} starts`);
      if (fs.branch) throw new FeatureflowError("workspace_exists", `feature ${featureId} already has workspace ${fs.branch} at ${fs.worktree_path}`);
      if (fs.status === "MERGED") throw new FeatureflowError("already_merged", `feature ${featureId} is already merged`);
      const idx = plan.features.findIndex((f) => f.id === featureId);
      const unmergedBefore = plan.features.slice(0, idx).filter((f) => state.features[f.id]?.status !== "MERGED").map((f) => f.id);
      if (unmergedBefore.length) throw new FeatureflowError("order", `features must merge in plan order; not yet merged: ${unmergedBefore.join(", ")}`);
      if (!fs.briefed_at) throw new FeatureflowError("not_briefed", `brief the user on ${featureId} first (sdd_get_feature_briefing)`);
      if (state.workflow_status === "PAUSED" || state.workflow_status === "PAUSING") throw new FeatureflowError("paused", "workflow is paused");
      const base = baseBranch ?? state.base_branch;
      if (base !== state.base_branch) throw new FeatureflowError("base_mismatch", `features must branch from the integration branch ${state.base_branch}`);
      if (!(await this.git.branchExists(base))) throw new FeatureflowError("base_missing", `base branch ${base} does not exist`);
      const slug = `${featureId}-${slugify(def.title)}`;
      const branch = `feature/${slug}`;
      const wt = await this.git.addWorktree(branch, path.join(this.git.worktreesDir, slug), base);
      Object.assign(fs, { branch, worktree_path: wt.path, base_branch: base, base_sha: wt.sha, status: "IN_PROGRESS", phase: "implementation", updated_at: nowIso() });
      state.active_feature_id = featureId;
      state.workflow_status = "RUNNING";
      delete state.workflow_reason;
      state.project_status = "IN_PROGRESS";
      ctx.emit({ type: "feature_activated", feature_id: featureId, message: `feature ${featureId} activated on ${branch} from ${base}@${wt.sha.slice(0, 10)}`, data: { worktree: wt.path } });
      const ready = this.emitReadiness(ctx, plan);
      return { branch, worktree_path: wt.path, base_branch: base, starting_sha: wt.sha, ready_tasks: ready };
    });
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ tasks

  getReadyTasks(featureId: string, limit = 10) {
    const state = this.store.requireState();
    const plan = this.store.readPlan();
    if (!plan) throw new FeatureflowError("no_plan", "no plan saved yet");
    const tasks = featureTasks(plan, featureId);
    if (!tasks.length) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    const ready = readyTasks(state, plan, featureId).slice(0, limit);
    const notReady = tasks
      .filter((t) => !ready.includes(t) && state.tasks[t.id]?.status !== "COMPLETED")
      .map((t) => ({ id: t.id, status: state.tasks[t.id]?.status, waiting_on: readinessOf(state, plan, t.id).reasons }));
    return {
      feature_id: featureId,
      workflow_status: state.workflow_status,
      ready: ready.map((t) => ({ id: t.id, title: t.title, depends_on: t.depends_on, file_scope: t.file_scope })),
      not_ready: notReady,
    };
  }

  async claimTask(taskId: string, agentId: string) {
    const sync = this.validateStoredPlan();
    if (sync.reconciliation.length)
      throw new FeatureflowError("plan_out_of_sync", "plan.md / plan.json / state.json disagree; scheduling is stopped until reconciled (sdd_validate_plan with regenerate_markdown after confirming plan.json is correct)", sync.reconciliation);
    const out = await this.store.mutate((ctx) => {
      const { state } = ctx;
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(state, plan, taskId);
      const r = readinessOf(state, plan, taskId);
      if (!r.ready) throw new FeatureflowError("not_ready", `task ${taskId} cannot be claimed: ${r.reasons.join("; ")}`);
      if (ts.attempts.length >= ts.max_attempts)
        throw new FeatureflowError("attempt_limit", `task ${taskId} has used ${ts.attempts.length} of ${ts.max_attempts} attempts; user must authorise a higher limit via sdd_retry_task`);
      const at = nowIso();
      const attempt: Attempt = { attempt: ts.attempts.length + 1, agent_id: agentId, started_at: at, progress: [{ at, status: "CLAIMED", action: "claimed" }] };
      if (ts.pending_retry) {
        attempt.retry_reason = ts.pending_retry.reason;
        attempt.changes_since_previous_attempt = ts.pending_retry.intended_change;
        delete ts.pending_retry;
      }
      ts.attempts.push(attempt);
      Object.assign(ts, { status: "CLAIMED" as TaskStatus, agent_id: agentId, claimed_at: at, current_action: "claimed; reading task context", updated_at: at });
      delete ts.stop_requested;
      ctx.emit({ type: attempt.attempt > 1 ? "retry_started" : "task_claimed", feature_id: featureId, task_id: taskId, agent_id: agentId, attempt: attempt.attempt, actor: "claude-agent", message: `${taskId} claimed by ${agentId} (attempt ${attempt.attempt} of ${ts.max_attempts})${attempt.retry_reason ? `; retry reason: ${attempt.retry_reason}` : ""}` });
      const fdef = plan.features.find((f) => f.id === featureId)!;
      const tdef = fdef.tasks.find((t) => t.id === taskId)!;
      const fs = state.features[featureId];
      const prevAttempt = ts.attempts[ts.attempts.length - 2];
      return {
        task: tdef,
        attempt: `${attempt.attempt} of ${ts.max_attempts}`,
        previous_attempt: prevAttempt ? { outcome: prevAttempt.outcome, error: prevAttempt.last_error, summary: prevAttempt.result?.summary } : undefined,
        retry_reason: attempt.retry_reason,
        feature: { id: fdef.id, title: fdef.title, acceptance_criteria: fdef.acceptance_criteria, contracts: fdef.contracts, security_considerations: fdef.security_considerations, test_commands: fdef.test_commands },
        dependencies: tdef.depends_on.map((d) => {
          const dts = state.tasks[d];
          const res = dts.attempts[dts.attempts.length - 1]?.result;
          return { id: d, status: dts.status, summary: res?.summary, changed_files: res?.changed_files, commit_sha: res?.commit_sha };
        }),
        file_scope: tdef.file_scope,
        workspace: ts.workspace ?? { kind: "feature", branch: fs.branch, path: fs.worktree_path },
        tdd_contract: TDD_CONTRACT,
      };
    });
    this.renderArtifacts();
    return out;
  }

  async reportProgress(input: { task_id: string; agent_id: string; status: "TESTS_WRITTEN" | "IMPLEMENTING" | "TESTING"; current_action: string }) {
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(ctx.state, plan, input.task_id);
      this.requireOwner(ts, input.agent_id);
      const att = ts.attempts[ts.attempts.length - 1];
      const at = nowIso();
      att.progress.push({ at, status: input.status, action: input.current_action });
      Object.assign(ts, { status: input.status, current_action: input.current_action, updated_at: at });
      ctx.emit({ type: "task_progress", feature_id: featureId, task_id: ts.id, agent_id: input.agent_id, attempt: att.attempt, actor: "claude-agent", message: `${ts.id} ${input.status}: ${input.current_action}` });
      const directives: string[] = [];
      if (ts.stop_requested) directives.push(`STOP requested by user: ${ts.stop_requested.reason}. Reach a safe checkpoint, keep your changes, and record the result with status CANCELLED.`);
      if (ctx.state.workflow_status === "PAUSING" || ctx.state.workflow_status === "PAUSED") directives.push("Workflow pause requested: finish the current step at a safe checkpoint and record your result; no new attempts will start.");
      return { recorded: true, task_status: ts.status, attempt: `${att.attempt} of ${ts.max_attempts}`, directives };
    });
    return out;
  }

  async recordTaskResult(raw: TaskResultInput) {
    const input = TaskResultInputSchema.parse(raw);
    // validate evidence and commit before taking the lock
    for (const f of [...input.changed_files, ...input.tests_added]) if (!isRelSafe(f)) throw new FeatureflowError("bad_path", `file paths must be repository-relative: ${f}`);
    if (input.status === "COMPLETED") {
      const greens = input.commands.filter((c) => c.phase === "green");
      if (!greens.length) throw new FeatureflowError("missing_evidence", "COMPLETED requires at least one test command with phase 'green' (the passing test run)");
      if (greens[greens.length - 1].exit_code !== 0) throw new FeatureflowError("missing_evidence", "the final 'green' test command did not exit 0; report FAILED instead");
      if (!input.tests_added.length) throw new FeatureflowError("missing_evidence", "COMPLETED requires tests_added (TDD: tests are written first)");
      if (!input.changed_files.length) throw new FeatureflowError("missing_evidence", "COMPLETED requires changed_files");
      if (!input.commit_sha) throw new FeatureflowError("missing_evidence", "COMPLETED requires commit_sha: commit your work on the workspace branch first");
    }
    if (input.commit_sha) {
      if (!/^[0-9a-f]{7,40}$/.test(input.commit_sha)) throw new FeatureflowError("bad_sha", "commit_sha must be a hex SHA");
      const full = await this.git.revParse(input.commit_sha);
      if (!full) throw new FeatureflowError("unknown_commit", `commit ${input.commit_sha} does not exist in the repository`);
      input.commit_sha = full;
    }
    const out = await this.store.mutate(async (ctx) => {
      const { state } = ctx;
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(state, plan, input.task_id);
      this.requireOwner(ts, input.agent_id);
      const fs = state.features[featureId];
      if (input.status === "CANCELLED" && !ts.stop_requested) throw new FeatureflowError("not_cancelled", "CANCELLED is only valid after sdd_stop_task");
      if (input.commit_sha) {
        const branch = ts.workspace?.branch ?? fs.branch!;
        if (!(await this.git.isAncestor(input.commit_sha, branch)))
          throw new FeatureflowError("commit_not_on_branch", `commit ${input.commit_sha.slice(0, 10)} is not on workspace branch ${branch}`);
        if (fs.base_sha && input.commit_sha === fs.base_sha && input.status === "COMPLETED")
          throw new FeatureflowError("no_new_commit", "commit_sha is the feature base commit; commit the task's work first");
      }
      const at = nowIso();
      const att = ts.attempts[ts.attempts.length - 1];
      att.ended_at = at;
      att.outcome = input.status;
      att.result = { ...input, recorded_at: at };
      if (input.status !== "COMPLETED") att.last_error = [input.summary, ...input.unresolved_issues].join(" | ").slice(0, 1000);
      delete ts.stop_requested;
      ts.updated_at = at;
      let message: string;
      if (input.status === "COMPLETED") {
        ts.status = "COMPLETED";
        ts.current_action = "completed";
        message = `${ts.id} completed by ${input.agent_id} on attempt ${att.attempt} (commit ${input.commit_sha!.slice(0, 10)})`;
      } else if (input.status === "CANCELLED") {
        ts.status = "CANCELLED";
        ts.current_action = "cancelled at user request";
        message = `${ts.id} cancelled at user request; changes and history preserved`;
      } else if (input.status === "BLOCKED" || att.attempt >= ts.max_attempts) {
        ts.status = "BLOCKED";
        ts.blocked_reason = input.status === "BLOCKED" ? input.summary : `attempt limit reached (${att.attempt} of ${ts.max_attempts}); last error: ${att.last_error}`;
        ts.current_action = "blocked; needs user direction";
        message = `${ts.id} BLOCKED: ${ts.blocked_reason}`;
      } else {
        ts.status = "FAILED";
        ts.current_action = `attempt ${att.attempt} failed; awaiting retry decision`;
        message = `${ts.id} attempt ${att.attempt} of ${ts.max_attempts} failed: ${input.summary}`;
      }
      ctx.emit({
        type: input.status === "COMPLETED" ? "task_completed" : input.status === "CANCELLED" ? "task_cancelled" : ts.status === "BLOCKED" ? "task_blocked" : "attempt_failed",
        feature_id: featureId,
        task_id: ts.id,
        agent_id: input.agent_id,
        attempt: att.attempt,
        actor: "claude-agent",
        message,
        data: { commands: input.commands.map((c) => ({ command: c.command, exit_code: c.exit_code, phase: c.phase })), changed_files: input.changed_files, commit_sha: input.commit_sha },
      });
      const newly = this.emitReadiness(ctx, plan);
      const all = featureTasks(plan, featureId).every((t) => state.tasks[t.id]?.status === "COMPLETED");
      if (all && fs.status === "IN_PROGRESS") {
        fs.status = "INTEGRATING";
        fs.phase = "integration and quality gates";
        ctx.emit({ type: "feature_phase_changed", feature_id: featureId, message: `all ${featureId} tasks completed; feature moved to INTEGRATING` });
      }
      const stillRunning = Object.values(state.tasks).some((t) => ACTIVE_TASK_STATUSES.includes(t.status));
      if (state.workflow_status === "PAUSING" && !stillRunning) {
        state.workflow_status = "PAUSED";
        ctx.emit({ type: "workflow_paused", message: "all running tasks reached a checkpoint; workflow is now PAUSED" });
      }
      const warnings: string[] = [];
      if (input.status === "COMPLETED" && !input.commands.some((c) => c.phase === "red")) warnings.push("no 'red' (failing-first) test evidence was reported for this TDD task");
      return { task_id: ts.id, recorded_status: ts.status, attempt: `${att.attempt} of ${ts.max_attempts}`, newly_ready_tasks: newly, feature_status: fs.status, warnings };
    });
    this.renderArtifacts();
    return out;
  }

  async retryTask(input: { task_id: string; reason: string; intended_change: string[]; raise_max_attempts_to?: number; user_authorised?: boolean }) {
    const out = await this.store.mutate((ctx) => {
      const { state } = ctx;
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(state, plan, input.task_id);
      if (!["FAILED", "BLOCKED", "CANCELLED"].includes(ts.status)) throw new FeatureflowError("not_retryable", `task ${ts.id} is ${ts.status}; only FAILED, BLOCKED or CANCELLED tasks can be retried`);
      if (state.active_feature_id !== featureId) throw new FeatureflowError("inactive_feature", `feature ${featureId} is not active`);
      if (input.raise_max_attempts_to !== undefined) {
        if (!input.user_authorised) throw new FeatureflowError("needs_user", "raising the attempt limit requires explicit user authorisation (user_authorised: true after asking the user)");
        if (input.raise_max_attempts_to <= ts.max_attempts || input.raise_max_attempts_to > 10) throw new FeatureflowError("bad_limit", `new limit must be greater than ${ts.max_attempts} and at most 10`);
        ctx.emit({ type: "attempt_limit_raised", actor: "user", feature_id: featureId, task_id: ts.id, message: `attempt limit for ${ts.id} raised from ${ts.max_attempts} to ${input.raise_max_attempts_to} with user authorisation` });
        ts.max_attempts = input.raise_max_attempts_to;
      }
      if (ts.attempts.length >= ts.max_attempts)
        throw new FeatureflowError("attempt_limit", `task ${ts.id} has used ${ts.attempts.length} of ${ts.max_attempts} attempts; ask the user before raising the limit`);
      const def = findTask(plan, ts.id)!.task;
      const depsDone = def.depends_on.every((d) => state.tasks[d]?.status === "COMPLETED");
      if (ts.workspace?.kind === "task" && !existsSync(ts.workspace.path)) throw new FeatureflowError("workspace_missing", `task workspace ${ts.workspace.path} is missing`);
      ts.pending_retry = { reason: input.reason, intended_change: input.intended_change, requested_at: nowIso() };
      ts.status = depsDone ? "READY" : "PENDING";
      delete ts.agent_id;
      delete ts.blocked_reason;
      ts.current_action = `retry scheduled: ${input.reason}`;
      ts.updated_at = nowIso();
      ctx.emit({ type: "retry_requested", feature_id: featureId, task_id: ts.id, attempt: ts.attempts.length + 1, message: `retry of ${ts.id} scheduled as attempt ${ts.attempts.length + 1} of ${ts.max_attempts}: ${input.reason}` });
      return { task_id: ts.id, status: ts.status, next_attempt: `${ts.attempts.length + 1} of ${ts.max_attempts}`, previous_attempts: ts.attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, error: a.last_error })) };
    });
    this.renderArtifacts();
    return out;
  }

  async stopTask(taskId: string, reason: string) {
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(ctx.state, plan, taskId);
      const at = nowIso();
      if (ACTIVE_TASK_STATUSES.includes(ts.status)) {
        ts.stop_requested = { reason, at };
        ctx.emit({ type: "stop_requested", actor: "user", feature_id: featureId, task_id: taskId, agent_id: ts.agent_id, message: `cooperative stop requested for ${taskId} (${ts.agent_id}): ${reason}` });
        return { task_id: taskId, mode: "cooperative", note: "The agent is told to stop at its next progress report or result. The MCP server cannot kill a Claude Code subagent; ask Claude Code to stop it if needed. Worktree and changes are preserved." };
      }
      if (["PENDING", "READY"].includes(ts.status)) {
        ts.status = "CANCELLED";
        ts.current_action = `cancelled before start: ${reason}`;
        ts.updated_at = at;
        ctx.emit({ type: "task_cancelled", actor: "user", feature_id: featureId, task_id: taskId, message: `${taskId} cancelled before start: ${reason}` });
        return { task_id: taskId, mode: "cancelled_before_start" };
      }
      throw new FeatureflowError("not_stoppable", `task ${taskId} is ${ts.status}`);
    });
    this.renderArtifacts();
    return out;
  }

  getTaskHistory(taskId: string) {
    const state = this.store.requireState();
    const ts = state.tasks[taskId];
    if (!ts) throw new FeatureflowError("unknown_task", `unknown task ${taskId}`);
    const events = this.store.readEvents(0, 100_000).filter((e) => e.task_id === taskId);
    return { task: ts, attempt_summary: ts.attempts.map((a) => ({ attempt: `${a.attempt} of ${ts.max_attempts}`, agent: a.agent_id, outcome: a.outcome ?? "in progress", retry_reason: a.retry_reason, error: a.last_error, commands: a.result?.commands })), events };
  }

  async pauseWorkflow(reason: string) {
    const out = await this.store.mutate((ctx) => {
      const { state } = ctx;
      if (state.workflow_status === "PAUSED") return { workflow_status: "PAUSED", running_tasks: [] as string[] };
      const running = Object.values(state.tasks).filter((t) => ACTIVE_TASK_STATUSES.includes(t.status)).map((t) => `${t.id} (${t.agent_id}, ${t.status})`);
      state.workflow_status = running.length ? "PAUSING" : "PAUSED";
      state.workflow_reason = reason;
      ctx.emit({ type: running.length ? "workflow_pausing" : "workflow_paused", actor: "user", message: `pause requested: ${reason}${running.length ? `; waiting for ${running.length} running task(s) to reach a checkpoint` : ""}` });
      return { workflow_status: state.workflow_status, running_tasks: running, note: running.length ? "No new tasks can be claimed. Running agents are told to checkpoint at their next report; the server cannot interrupt them mid-step." : "No tasks were running; workflow paused." };
    });
    this.renderArtifacts();
    return out;
  }

  async resumeWorkflow() {
    const v = this.validateStoredPlan();
    const out = await this.store.mutate(async (ctx) => {
      const { state } = ctx;
      if (!["PAUSED", "PAUSING", "STOPPED", "BLOCKED"].includes(state.workflow_status)) throw new FeatureflowError("not_paused", `workflow is ${state.workflow_status}`);
      const problems: string[] = [];
      if (!v.valid) problems.push(...v.errors.map((e) => e.message), ...v.reconciliation);
      const fid = state.active_feature_id;
      if (fid) {
        const fs = state.features[fid];
        if (fs.worktree_path && !existsSync(fs.worktree_path)) problems.push(`feature worktree missing: ${fs.worktree_path}`);
        if (fs.branch && !(await this.git.revParse(fs.branch))) problems.push(`feature branch missing: ${fs.branch}`);
      }
      for (const t of Object.values(state.tasks)) {
        if (ACTIVE_TASK_STATUSES.includes(t.status) && !t.agent_id) problems.push(`task ${t.id} is ${t.status} without an agent`);
        if (t.workspace?.kind === "task" && !existsSync(t.workspace.path) && t.status !== "COMPLETED") problems.push(`task workspace missing: ${t.workspace.path}`);
      }
      if (problems.length) throw new FeatureflowError("resume_blocked", "cannot resume until these are resolved", problems);
      state.workflow_status = fid ? "RUNNING" : "IDLE";
      delete state.workflow_reason;
      ctx.emit({ type: "workflow_resumed", actor: "user", message: "workflow resumed after validating plan, worktrees and claims" });
      const plan = this.requirePlan(ctx);
      const promoted = this.emitReadiness(ctx, plan);
      const running = Object.values(state.tasks).filter((t) => ACTIVE_TASK_STATUSES.includes(t.status)).map((t) => t.id);
      return { workflow_status: state.workflow_status, still_running: running, newly_ready: promoted, ready_tasks: fid ? readyTasks(state, plan, fid).map((t) => t.id) : [] };
    });
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ task workspaces & integration

  async createTaskWorkspace(taskId: string) {
    const out = await this.store.mutate(async (ctx) => {
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(ctx.state, plan, taskId);
      const fs = ctx.state.features[featureId];
      if (ctx.state.active_feature_id !== featureId || !fs.branch) throw new FeatureflowError("inactive_feature", `feature ${featureId} is not active or has no workspace`);
      if (ts.workspace) throw new FeatureflowError("workspace_exists", `task ${taskId} already has workspace ${ts.workspace.branch}`);
      if (!["READY", "CLAIMED", "PENDING"].includes(ts.status)) throw new FeatureflowError("bad_status", `task ${taskId} is ${ts.status}`);
      const title = findTask(plan, taskId)!.task.title;
      const slug = `${taskId}-${slugify(title, 30)}`;
      const branch = `task/${slug}`;
      const wt = await this.git.addWorktree(branch, path.join(this.git.worktreesDir, slug), fs.branch);
      ts.workspace = { kind: "task", branch, path: wt.path, base_sha: wt.sha };
      ctx.emit({ type: "task_workspace_created", feature_id: featureId, task_id: taskId, message: `task worktree ${branch} created from ${fs.branch}@${wt.sha.slice(0, 10)}` });
      return { branch, worktree_path: wt.path, base_sha: wt.sha };
    });
    return out;
  }

  async integrateTask(taskId: string) {
    const out = await this.store.mutate(async (ctx) => {
      const plan = this.requirePlan(ctx);
      const { ts, featureId } = this.requireTask(ctx.state, plan, taskId);
      const fs = ctx.state.features[featureId];
      if (ts.status !== "COMPLETED") throw new FeatureflowError("not_completed", `task ${taskId} is ${ts.status}; only completed tasks are integrated`);
      if (ts.workspace?.kind !== "task") throw new FeatureflowError("no_task_branch", `task ${taskId} worked directly on the feature branch; nothing to integrate`);
      if (ts.workspace.integrated_sha) return { already_integrated: true, merge_sha: ts.workspace.integrated_sha };
      const dirty = await this.git.statusPorcelain(ts.workspace.path);
      if (dirty.length) throw new FeatureflowError("task_dirty", `task worktree has uncommitted changes; commit or discard them first`, dirty.slice(0, 20));
      ctx.emit({ type: "integration_started", feature_id: featureId, task_id: taskId, message: `merging ${ts.workspace.branch} into ${fs.branch}` });
      const m = await this.git.mergeNoFF(fs.branch!, ts.workspace.branch, `FeatureFlow: integrate ${taskId} into ${fs.branch}`);
      ts.workspace.integrated_sha = m.merge_sha;
      ts.workspace.integrated_at = nowIso();
      this.invalidateApproval(ctx, fs, `feature branch changed by integrating ${taskId}`);
      ctx.emit({ type: "task_integrated", feature_id: featureId, task_id: taskId, message: `${taskId} integrated into ${fs.branch} as ${m.merge_sha.slice(0, 10)}`, data: { method: m.method } });
      return { merge_sha: m.merge_sha, method: m.method };
    });
    this.renderArtifacts();
    return out;
  }

  async featureDiff(featureId: string) {
    const state = this.store.requireState();
    const fs = state.features[featureId];
    if (!fs?.branch || !fs.base_branch) throw new FeatureflowError("no_workspace", `feature ${featureId} has no workspace`);
    const head = await this.featureHead(fs);
    return { feature_id: featureId, branch: fs.branch, base: fs.base_branch, head_sha: head, ...(await this.git.diffStat(fs.base_branch, head)) };
  }

  // ------------------------------------------------------------------ quality & security

  async runQualityGates(featureId: string, profile = "default") {
    const state = this.store.requireState();
    const fs = state.features[featureId];
    if (!fs) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    if (state.active_feature_id !== featureId || !fs.worktree_path) throw new FeatureflowError("inactive_feature", `feature ${featureId} is not the active feature with a workspace`);
    const dirty = await this.git.statusPorcelain(fs.worktree_path);
    if (dirty.length) throw new FeatureflowError("workspace_dirty", "feature worktree has uncommitted changes; gates must run against a committed SHA", dirty.slice(0, 20));
    const head = await this.featureHead(fs);
    const started = nowIso();
    await this.store.mutate((ctx) => {
      const f = ctx.state.features[featureId];
      f.status = "QUALITY_CHECK";
      f.phase = "running quality gates";
      ctx.emit({ type: "quality_started", feature_id: featureId, message: `quality profile '${profile}' started at ${head.slice(0, 10)}` });
    });
    let outcome;
    try {
      outcome = await runQualityProfile(loadConfig(this.root), profile, fs.worktree_path);
    } catch (e) {
      await this.store.mutate((ctx) => {
        const f = ctx.state.features[featureId];
        f.status = "INTEGRATING";
        f.phase = "quality gates could not run";
        ctx.emit({ type: "quality_error", feature_id: featureId, message: `quality gates could not run: ${(e as Error).message}` });
      });
      throw e;
    }
    const dirtyAfter = await this.git.statusPorcelain(fs.worktree_path);
    const headAfter = await this.featureHead(fs);
    const out = await this.store.mutate((ctx) => {
      const f = ctx.state.features[featureId];
      const passed = outcome.passed && headAfter === head;
      f.quality_runs.push({ profile, head_sha: head, started_at: started, finished_at: nowIso(), passed, results: outcome.results, coverage: outcome.coverage, policy_failures: outcome.policy_failures });
      f.status = passed ? "SECURITY_REVIEW" : "INTEGRATING";
      f.phase = passed ? "quality passed; security review next" : "quality gates failed";
      ctx.emit({ type: passed ? "quality_passed" : "quality_failed", feature_id: featureId, message: `quality ${passed ? "passed" : "FAILED"} at ${head.slice(0, 10)}: ${outcome.results.map((r) => `${r.name}=${r.exit_code}`).join(", ")}${outcome.coverage ? `; coverage ${outcome.coverage.detail}` : ""}${outcome.policy_failures.length ? `; policy: ${outcome.policy_failures.join("; ")}` : ""}`, data: { results: outcome.results.map((r) => ({ name: r.name, exit_code: r.exit_code, timed_out: r.timed_out })) } });
      return {
        passed,
        head_sha: head,
        profile,
        results: outcome.results,
        skipped: outcome.skipped,
        test_commands_run: outcome.test_commands_run,
        coverage: outcome.coverage,
        policy_failures: outcome.policy_failures,
        warnings: [
          ...(headAfter !== head ? ["feature HEAD changed while gates were running; result not counted"] : []),
          ...(dirtyAfter.length ? [`worktree has uncommitted changes after the run (e.g. generated files): ${dirtyAfter.slice(0, 5).join(", ")}`] : []),
          ...(outcome.test_commands_run === 0 ? ["no test command ran, so the gate cannot pass"] : []),
        ],
      };
    });
    this.writeReport(featureId);
    this.renderArtifacts();
    return out;
  }

  async runSecurityReview(featureId: string, scope = "feature diff") {
    const state = this.store.requireState();
    const fs = state.features[featureId];
    if (!fs) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    if (state.active_feature_id !== featureId || !fs.worktree_path || !fs.base_branch) throw new FeatureflowError("inactive_feature", `feature ${featureId} is not active`);
    const dirty = await this.git.statusPorcelain(fs.worktree_path);
    if (dirty.length) throw new FeatureflowError("workspace_dirty", "feature worktree has uncommitted changes; review must target a committed SHA", dirty.slice(0, 20));
    const head = await this.featureHead(fs);
    await this.store.mutate((ctx) => {
      ctx.state.features[featureId].phase = "security review: automated checks running";
      ctx.emit({ type: "security_started", feature_id: featureId, message: `security review started at ${head.slice(0, 10)} (scope: ${scope})` });
    });
    const cfg = loadConfig(this.root);
    const changed = (await this.git.diffStat(fs.base_branch, head)).files.map((f) => f.path);
    const [semgrep, audit] = await Promise.all([runSemgrep(cfg, fs.worktree_path, changed), cfg.security.run_npm_audit ? runNpmAuditForChanges(fs.worktree_path, changed) : Promise.resolve({ run: { tool: "npm-audit", ran: false, summary: "disabled in config" }, findings: [] as RawFinding[] })]);
    const secrets = runSecretPatterns(fs.worktree_path, changed);
    const raw = [...semgrep.findings, ...audit.findings, ...secrets.findings];
    const out = await this.store.mutate((ctx) => {
      const f = ctx.state.features[featureId];
      const at = nowIso();
      const known = new Set(f.findings.map((x) => `${x.source}|${x.category}|${x.location}`));
      let added = 0;
      for (const r of raw) {
        const key = `${r.source}|${r.category}|${r.location}`;
        if (known.has(key)) continue;
        known.add(key);
        added++;
        f.findings.push({ id: `${featureId}-SEC-${String(f.findings.length + 1).padStart(3, "0")}`, severity: r.severity, category: r.category, location: r.location, description: r.description, evidence: r.evidence, remediation: r.remediation, status: "open", source: r.source, created_at: at, updated_at: at });
      }
      f.security = { head_sha: head, started_at: at, tools: [semgrep.run, audit.run, secrets.run], checklist: OWASP_CHECKLIST.map((c) => ({ ...c })), status: "in_progress" };
      f.status = "SECURITY_REVIEW";
      f.phase = "security review: manual checklist pending";
      ctx.emit({ type: "security_checks_completed", feature_id: featureId, message: `automated checks: ${f.security.tools.map((t) => `${t.tool}=${t.ran ? "ran" : "not run"}`).join(", ")}; ${added} new findings`, data: { tools: f.security.tools } });
      return {
        head_sha: head,
        tools_run: f.security.tools,
        new_findings: added,
        findings: f.findings,
        checklist: f.security.checklist,
        changed_files: changed,
        instructions:
          "Automated results above are the only checks the server ran. Now review the changed files against each checklist item, record any issues with security_record_finding, then call security_complete_review with a result for every item. This server does not perform an LLM review itself.",
      };
    });
    this.writeReport(featureId);
    return out;
  }

  async recordFinding(featureId: string, f: { severity: Severity; category: string; location: string; description: string; evidence: string; remediation: string; source?: string }) {
    const out = await this.store.mutate((ctx) => {
      const fs = ctx.state.features[featureId];
      if (!fs) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
      const at = nowIso();
      const finding: SecurityFinding = { id: `${featureId}-SEC-${String(fs.findings.length + 1).padStart(3, "0")}`, ...f, source: f.source ?? "manual-review", status: "open", created_at: at, updated_at: at };
      fs.findings.push(finding);
      ctx.emit({ type: "security_finding_recorded", feature_id: featureId, message: `${finding.id} (${finding.severity}) ${finding.category} at ${finding.location}` });
      return finding;
    });
    this.writeReport(featureId);
    return out;
  }

  async updateFinding(featureId: string, input: { finding_id: string; status: "resolved" | "accepted_risk" | "false_positive" | "open"; verification?: string; exception_rationale?: string; accepted_by?: string }) {
    const out = await this.store.mutate((ctx) => {
      const fs = ctx.state.features[featureId];
      const f = fs?.findings.find((x) => x.id === input.finding_id);
      if (!f) throw new FeatureflowError("unknown_finding", `unknown finding ${input.finding_id}`);
      if (input.status === "resolved" && !input.verification) throw new FeatureflowError("needs_verification", "resolving a finding requires verification evidence (e.g. the test or re-scan that proves the fix)");
      if (input.status === "accepted_risk" && (!input.exception_rationale || !input.accepted_by))
        throw new FeatureflowError("needs_user", "accepting a risk requires exception_rationale and accepted_by (the user who explicitly accepted it)");
      if (input.status === "false_positive" && !input.verification) throw new FeatureflowError("needs_verification", "false_positive requires an explanation in verification");
      Object.assign(f, { status: input.status, verification: input.verification, exception_rationale: input.exception_rationale, exception_accepted_by: input.accepted_by, updated_at: nowIso() });
      ctx.emit({ type: "security_finding_updated", feature_id: featureId, actor: input.status === "accepted_risk" ? "user" : "mcp", message: `${f.id} → ${f.status}` });
      return f;
    });
    this.writeReport(featureId);
    return out;
  }

  async completeSecurityReview(featureId: string, input: { reviewer: string; summary: string; checklist: { id: string; result: "pass" | "fail" | "not_applicable"; notes: string }[] }) {
    const state = this.store.requireState();
    const fs0 = state.features[featureId];
    if (!fs0?.security) throw new FeatureflowError("no_review", "run security_run_feature_review first");
    const head = await this.featureHead(fs0);
    const out = await this.store.mutate((ctx) => {
      const fs = ctx.state.features[featureId];
      const sec = fs.security!;
      if (sec.head_sha !== head) throw new FeatureflowError("stale_review", `automated checks ran at ${sec.head_sha.slice(0, 10)} but feature HEAD is ${head.slice(0, 10)}; rerun security_run_feature_review`);
      const byId = new Map(input.checklist.map((c) => [c.id, c]));
      const missing = sec.checklist.filter((c) => !byId.has(c.id)).map((c) => c.id);
      if (missing.length) throw new FeatureflowError("checklist_incomplete", `checklist items without a result: ${missing.join(", ")}`);
      for (const c of sec.checklist) {
        const r = byId.get(c.id)!;
        if (!r.notes.trim()) throw new FeatureflowError("checklist_notes", `item ${c.id} needs notes describing what was checked`);
        c.result = r.result;
        c.notes = r.notes;
      }
      sec.manual_review = { reviewer: input.reviewer, completed_at: nowIso(), summary: input.summary, head_sha: head };
      sec.status = "completed";
      const blocking = blockingFindings(fs.findings);
      fs.phase = blocking.length ? "security review complete: blocking findings open" : "ready for demo, feedback and acceptance";
      ctx.emit({ type: "security_review_completed", feature_id: featureId, message: `security review completed by ${input.reviewer} at ${head.slice(0, 10)}; failed items: ${sec.checklist.filter((c) => c.result === "fail").map((c) => c.id).join(", ") || "none"}; open critical/high: ${blocking.length}` });
      return { status: sec.status, head_sha: head, open_critical_or_high: blocking.map((b) => b.id), failed_items: sec.checklist.filter((c) => c.result === "fail").map((c) => c.id) };
    });
    this.writeReport(featureId);
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ feedback, plan updates, acceptance

  async recordUserFeedback(input: { feature_id: string; feedback: string; classification: FeedbackEntry["classification"]; decision: string; plan_changes?: string[] }) {
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      const { fs } = this.requireFeature(ctx.state, plan, input.feature_id);
      const entries = this.store.readFeedback();
      const entry: FeedbackEntry = { id: `FB-${String(entries.length + 1).padStart(3, "0")}`, at: nowIso(), feature_id: input.feature_id, classification: input.classification, feedback: input.feedback, decision: input.decision, plan_changes: input.plan_changes ?? [] };
      entries.push(entry);
      writeFileSync(this.store.feedbackJsonPath, JSON.stringify(entries, null, 2) + "\n");
      if (input.classification === "change_request" || input.classification === "bug") {
        this.invalidateAcceptance(ctx, fs, `${input.classification} ${entry.id}`);
        this.invalidateApproval(ctx, fs, `${input.classification} ${entry.id}`);
        if (["INTEGRATING", "QUALITY_CHECK", "SECURITY_REVIEW", "AWAITING_APPROVAL", "APPROVED"].includes(fs.status)) {
          fs.status = "IN_PROGRESS";
          fs.phase = `addressing feedback ${entry.id}`;
        }
      }
      ctx.emit({ type: "user_feedback_recorded", actor: "user", feature_id: input.feature_id, message: `${entry.id} (${input.classification}): ${input.decision}` });
      return { entry, next_step: input.classification === "change_request" || input.classification === "bug" ? "Update the feature with sdd_update_feature_plan (add remediation/change tasks), implement, re-run gates and demo again." : input.classification === "accepted" ? "Record explicit acceptance with sdd_record_feature_acceptance." : "Confirm the interpretation with the user; update the plan if behaviour changes." };
    });
    this.renderArtifacts();
    return out;
  }

  async updateFeaturePlan(featureId: string, featureRaw: unknown, changeSummary: string) {
    const feature = PlanFeatureSchema.parse(featureRaw);
    if (feature.id !== featureId) throw new FeatureflowError("id_mismatch", `feature.id ${feature.id} does not match ${featureId}`);
    const out = await this.store.mutate((ctx) => {
      const { state } = ctx;
      const plan = this.requirePlan(ctx);
      const { def: prev, fs } = this.requireFeature(state, plan, featureId);
      if (fs.status === "MERGED") throw new FeatureflowError("merged", `feature ${featureId} is merged; plan a new feature instead`);
      const newIds = new Set(feature.tasks.map((t) => t.id));
      for (const old of prev.tasks) {
        const ts = state.tasks[old.id];
        if (!newIds.has(old.id) && ts && !["PENDING", "READY", "CANCELLED"].includes(ts.status))
          throw new FeatureflowError("task_in_use", `task ${old.id} is ${ts.status} and cannot be removed; keep it (IDs are stable) or cancel it first`);
        const nt = feature.tasks.find((t) => t.id === old.id);
        if (nt && ts?.status === "COMPLETED" && JSON.stringify(nt.depends_on) !== JSON.stringify(old.depends_on))
          throw new FeatureflowError("task_in_use", `dependencies of completed task ${old.id} cannot change; add a new remediation task instead`);
      }
      const candidate = { project: plan.project, risks: plan.risks, features: plan.features.map((f) => (f.id === featureId ? feature : f)) };
      const v = validatePlan(candidate);
      if (!v.valid) throw new FeatureflowError("plan_invalid", "updated plan is invalid; nothing was changed", v.errors);
      const at = nowIso();
      const version = plan.version + 1;
      const next: Plan = { ...plan, ...(v.plan as PlanInput), version, updated_at: at, change_log: [...plan.change_log, { version, at, summary: `${featureId}: ${changeSummary}` }] };
      ctx.setPlan(next);
      state.plan_version = version;
      if (state.plan_approval) state.plan_approval.plan_version = version; // feature-level updates follow the user feedback loop
      const cfg = loadConfig(this.root);
      const added: string[] = [];
      const removed: string[] = [];
      for (const t of feature.tasks)
        if (!state.tasks[t.id]) {
          state.tasks[t.id] = { id: t.id, feature_id: featureId, status: "PENDING", max_attempts: t.max_attempts ?? cfg.default_max_attempts, attempts: [], updated_at: at };
          added.push(t.id);
        }
      for (const old of prev.tasks)
        if (!newIds.has(old.id)) {
          delete state.tasks[old.id];
          removed.push(old.id);
        }
      this.invalidateAcceptance(ctx, fs, `plan updated: ${changeSummary}`);
      this.invalidateApproval(ctx, fs, `plan updated: ${changeSummary}`);
      if (fs.status !== "PLANNED" && added.length) {
        fs.status = "IN_PROGRESS";
        fs.phase = "implementing plan changes";
      }
      ctx.emit({ type: "plan_updated", feature_id: featureId, message: `plan v${version}: ${featureId} updated — ${changeSummary} (added: ${added.join(", ") || "none"}; removed: ${removed.join(", ") || "none"})` });
      const promoted = state.active_feature_id === featureId ? this.emitReadiness(ctx, next) : [];
      return { plan_version: version, added_tasks: added, removed_tasks: removed, newly_ready: promoted, warnings: v.warnings };
    });
    this.renderArtifacts();
    return out;
  }

  getFeedbackHistory(featureId?: string) {
    const all = this.store.readFeedback();
    return { entries: featureId ? all.filter((e) => e.feature_id === featureId) : all, file: path.join(this.store.dir, "feedback.md") };
  }

  async recordFeatureAcceptance(featureId: string, acceptedBy: string, statement: string) {
    const state = this.store.requireState();
    const fs0 = state.features[featureId];
    if (!fs0) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    const head = await this.featureHead(fs0);
    const out = await this.store.mutate((ctx) => {
      const plan = this.requirePlan(ctx);
      const { fs } = this.requireFeature(ctx.state, plan, featureId);
      if (ctx.state.active_feature_id !== featureId) throw new FeatureflowError("inactive_feature", `feature ${featureId} is not active`);
      const incomplete = featureTasks(plan, featureId).filter((t) => ctx.state.tasks[t.id]?.status !== "COMPLETED");
      if (incomplete.length) throw new FeatureflowError("tasks_incomplete", `cannot accept: tasks not completed: ${incomplete.map((t) => t.id).join(", ")}`);
      fs.acceptance = { accepted_by: acceptedBy, statement, at: nowIso(), head_sha: head, valid: true };
      fs.phase = "accepted by user; final gates and SHA-bound approval next";
      ctx.emit({ type: "feature_accepted", actor: "user", feature_id: featureId, message: `${featureId} accepted by ${acceptedBy} at ${head.slice(0, 10)}: ${statement}` });
      return { feature_id: featureId, accepted_by: acceptedBy, head_sha: head };
    });
    this.writeReport(featureId);
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ approval & merge

  private async gateContext(state: FeatureflowState, fs: FeatureState) {
    const featureHeadSha = await this.featureHead(fs);
    const developSha = await this.git.revParse(state.base_branch);
    if (!developSha) throw new FeatureflowError("base_missing", `base branch ${state.base_branch} is missing`);
    return { featureHeadSha, developSha };
  }

  async requestFeatureApproval(featureId: string) {
    const state = this.store.requireState();
    const plan = this.store.readPlan()!;
    const fs0 = state.features[featureId];
    if (!fs0) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    const gctx = await this.gateContext(state, fs0);
    const checks = evaluatePreApprovalGates(state, plan, featureId, gctx);
    const failing = checks.filter((c) => !c.passed);
    if (failing.length) {
      await this.store.mutate((ctx) => ctx.emit({ type: "approval_request_refused", feature_id: featureId, message: `approval request refused: ${failing.map((c) => c.gate).join(", ")}` }));
      return { requested: false, checks, failing };
    }
    const diff = await this.git.diffStat(state.base_branch, gctx.featureHeadSha);
    const out = await this.store.mutate((ctx) => {
      const fs = ctx.state.features[featureId];
      const prev = latestApproval(fs.approvals);
      if (prev && (prev.status === "PENDING" || prev.status === "APPROVED") && prev.sha === gctx.featureHeadSha && prev.develop_sha === gctx.developSha)
        return { requested: true, already_pending: prev.status === "PENDING", approval: prev };
      if (prev) this.invalidateApproval(ctx, fs, "superseded by a new approval request");
      const approval = { status: "PENDING" as const, sha: gctx.featureHeadSha, develop_sha: gctx.developSha, requested_at: nowIso() };
      fs.approvals.push(approval);
      fs.status = "AWAITING_APPROVAL";
      fs.phase = "awaiting explicit SHA-bound merge approval";
      ctx.emit({ type: "approval_requested", feature_id: featureId, message: `merge approval requested for ${fs.branch}@${gctx.featureHeadSha} into ${ctx.state.base_branch}@${gctx.developSha.slice(0, 10)}` });
      return { requested: true, approval };
    });
    this.writeReport(featureId, diff.summary);
    this.renderArtifacts();
    return {
      ...out,
      checks,
      exact_sha_requiring_approval: gctx.featureHeadSha,
      target: `${state.base_branch}@${gctx.developSha}`,
      diff: diff.summary,
      report: path.join(this.store.dir, "reports", `${featureId}-report.md`),
      instructions: `Show the user the report and ask them to explicitly approve merging ${gctx.featureHeadSha} into ${state.base_branch}. Record their decision with sdd_record_feature_approval.`,
    };
  }

  async recordFeatureApproval(input: { feature_id: string; sha: string; decision: "approved" | "rejected"; approver: string; comment?: string }) {
    const state = this.store.requireState();
    const fs0 = state.features[input.feature_id];
    if (!fs0) throw new FeatureflowError("unknown_feature", `unknown feature ${input.feature_id}`);
    const head = await this.featureHead(fs0);
    const out = await this.store.mutate((ctx) => {
      const fs = ctx.state.features[input.feature_id];
      const a = latestApproval(fs.approvals);
      if (!a || a.status !== "PENDING") throw new FeatureflowError("no_pending_approval", "no pending approval request; call sdd_request_feature_approval first");
      if (input.sha !== a.sha) throw new FeatureflowError("sha_mismatch", `decision is for ${input.sha} but approval was requested for ${a.sha}`);
      if (head !== a.sha) {
        this.invalidateApproval(ctx, fs, `feature HEAD moved to ${head} before the decision`);
        return { recorded: false, reason: `feature HEAD changed to ${head}; approval invalidated — request a new approval` };
      }
      a.status = input.decision === "approved" ? "APPROVED" : "REJECTED";
      a.decided_at = nowIso();
      a.approver = input.approver;
      a.comment = input.comment;
      fs.status = input.decision === "approved" ? "APPROVED" : "IN_PROGRESS";
      fs.phase = input.decision === "approved" ? "approved; ready to merge" : "approval rejected; address feedback";
      ctx.emit({ type: input.decision === "approved" ? "approval_granted" : "approval_rejected", actor: "user", feature_id: input.feature_id, message: `${input.approver} ${input.decision} ${a.sha}${input.comment ? `: ${input.comment}` : ""}` });
      return { recorded: true, decision: a.status, sha: a.sha };
    });
    this.writeReport(input.feature_id);
    this.renderArtifacts();
    return out;
  }

  async mergeApprovedFeature(featureId: string, sha: string) {
    const state = this.store.requireState();
    const plan = this.store.readPlan()!;
    const fs0 = state.features[featureId];
    if (!fs0) throw new FeatureflowError("unknown_feature", `unknown feature ${featureId}`);
    if (fs0.status === "MERGED") return { merged: true, already_merged: true, merge: fs0.merge };
    const out = await this.store.mutate(async (ctx) => {
      const fs = ctx.state.features[featureId];
      const gctx = await this.gateContext(ctx.state, fs);
      const checks: GateCheck[] = evaluateMergeGates(ctx.state, plan, featureId, sha, gctx);
      const failing = checks.filter((c) => !c.passed);
      if (failing.length) {
        const appr = latestApproval(fs.approvals);
        if (appr?.status === "APPROVED" && appr.sha !== gctx.featureHeadSha) this.invalidateApproval(ctx, fs, `feature HEAD changed from approved ${appr.sha} to ${gctx.featureHeadSha}`);
        if (appr?.status === "APPROVED" && appr.develop_sha !== gctx.developSha) this.invalidateApproval(ctx, fs, `${ctx.state.base_branch} moved since approval was requested`);
        ctx.emit({ type: "merge_refused", feature_id: featureId, message: `merge refused: ${failing.map((c) => `${c.gate} (${c.detail})`).join("; ")}` });
        return { merged: false, checks, failing };
      }
      ctx.emit({ type: "merge_started", feature_id: featureId, message: `merging ${fs.branch}@${sha.slice(0, 10)} into ${ctx.state.base_branch}` });
      let m;
      try {
        m = await this.git.mergeNoFF(ctx.state.base_branch, sha, `Merge ${fs.branch} (${featureId}) into ${ctx.state.base_branch}\n\nApproved SHA: ${sha}\nFeatureFlow project: ${ctx.state.project_id}`);
      } catch (e) {
        ctx.emit({ type: "merge_failed", feature_id: featureId, message: `merge failed: ${(e as Error).message}` });
        fs.phase = "merge failed; see events";
        return { merged: false, error: (e as Error).message, details: (e as FeatureflowError).details };
      }
      // verify the merge actually landed as expected
      const developNow = await this.git.revParse(ctx.state.base_branch);
      const parents = await this.git.commitParents(m.merge_sha);
      const verified = developNow === m.merge_sha && parents[0] === gctx.developSha && parents[1] === sha;
      if (!verified) {
        ctx.emit({ type: "merge_failed", feature_id: featureId, message: `merge verification failed: develop=${developNow} parents=${parents.join(",")}` });
        return { merged: false, error: "post-merge verification failed", develop: developNow, parents };
      }
      fs.merge = { merge_sha: m.merge_sha, feature_sha: sha, develop_before: gctx.developSha, at: nowIso(), method: m.method };
      fs.status = "MERGED";
      fs.phase = "merged";
      delete ctx.state.active_feature_id;
      ctx.state.workflow_status = "IDLE";
      const allMerged = plan.features.every((f) => ctx.state.features[f.id]?.status === "MERGED");
      if (allMerged) ctx.state.project_status = "COMPLETED";
      ctx.emit({ type: "merge_succeeded", feature_id: featureId, message: `${featureId} merged into ${ctx.state.base_branch} as ${m.merge_sha} (parents ${parents.map((p) => p.slice(0, 10)).join(", ")})`, data: { method: m.method } });
      const nextFeature = plan.features.find((f) => ctx.state.features[f.id]?.status !== "MERGED");
      return { merged: true, merge_sha: m.merge_sha, develop_before: gctx.developSha, feature_sha: sha, parents, method: m.method, checks, next_feature: nextFeature ? { id: nextFeature.id, title: nextFeature.title, note: "Brief the user on this feature before starting it." } : undefined, branches_kept: "feature branch and worktree are kept; remove them manually once you no longer need them" };
    });
    this.writeReport(featureId);
    this.renderArtifacts();
    return out;
  }

  // ------------------------------------------------------------------ AI assistance (optional)

  /** AI settings are re-read on every call, so edits to .featureflow/ai.env apply without a restart. */
  get ai(): AiProvider {
    return new AiProvider(loadAiConfig(this.root));
  }

  async aiProviderStatus() {
    return this.ai.status();
  }

  /** Record the user's AI choice and create the credentials file they fill in themselves. Never reads secrets back. */
  async aiSetupProvider(provider: AiProviderName, model?: string) {
    const r = await setupAiEnv(this.root, provider, model);
    await this.git.ensureLocalExcludes();
    await this.store.mutate((ctx) => ctx.emit({ type: "ai_configured", actor: "user", message: `AI provider set to ${provider}${model ? ` (${model})` : ""}; credentials file ${AI_ENV_FILE}` }));
    return r;
  }

  async aiClassifyFeedback(featureId: string, feedback: string) {
    const plan = this.store.readPlan();
    const f = plan?.features.find((x) => x.id === featureId);
    const context = f ? `${f.id} ${f.title}: ${f.description}\nAcceptance: ${f.acceptance_criteria.join("; ")}` : featureId;
    const correlation = `ai-${randomUUID().slice(0, 8)}`;
    await this.store.mutate((ctx) => ctx.emit({ type: "ai_started", actor: "ai-provider", feature_id: featureId, message: `AI assistance: ${this.ai.cfg.provider} / ${this.ai.cfg.model ?? "no model"} — classifying feedback — running`, data: { correlation, operation: "classify_feedback" } }));
    const ai = this.ai;
    const r = await ai.classifyFeedback(feedback, context);
    await this.store.mutate((ctx) =>
      ctx.emit({ type: r.ok ? "ai_completed" : "ai_failed", actor: "ai-provider", feature_id: featureId, message: `AI assistance: ${r.provider} / ${r.model ?? "no model"} — classify_feedback — ${r.ok ? "succeeded (schema-valid)" : `failed: ${r.error}`} in ${r.duration_ms}ms`, data: { correlation, operation: r.operation, duration_ms: r.duration_ms, ok: r.ok } }),
    );
    return { ...r, original_feedback: feedback, note: r.ok ? "Suggestion only. Confirm with the user, then record the decision with sdd_record_user_feedback." : "AI classification unavailable; classify the feedback yourself (Claude) and confirm with the user. Nothing was changed." };
  }
}
