import { AI_PROVIDERS } from "./config.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Workflow, TaskResultInputSchema } from "./workflow.js";
import { registerPrompts } from "./prompts.js";
import { FeatureflowError } from "./persistence/state-store.js";
import { AgentId, CommandEvidenceSchema, FeatureId, PlanFeatureSchema, PlanInputSchema, SEVERITIES, TaskId } from "./domain/types.js";

type Shape = Record<string, z.ZodType>;

export function buildServer(wf: Workflow): McpServer {
  const server = new McpServer({ name: "featureflow", version: "0.1.0" }, { capabilities: { logging: {} } });

  const tool = <S extends Shape>(name: string, description: string, shape: S, handler: (args: z.infer<z.ZodObject<S>>) => unknown, readOnly = false) => {
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, openWorldHint: false } }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        const result = await handler(args);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        const err = e instanceof FeatureflowError ? { error: e.code, message: e.message, details: e.details } : { error: "internal_error", message: (e as Error).message };
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(err, null, 2) }] };
      }
    }) as never);
  };

  // ---- project & plan
  tool("sdd_health", "Health check: server version, confined repository root and whether FeatureFlow state exists.", {}, () => wf.health(), true);

  tool(
    "sdd_init_project",
    "Initialise FeatureFlow state in .featureflow/ for this repository. Verifies the Git root and the base (integration) branch, default 'develop'. Pass create_base_branch_from (e.g. 'main') to create a missing base branch.",
    {
      project_name: z.string().min(1).max(200),
      repository_root: z.string().optional().describe("Must resolve to the repository this server is confined to"),
      base_branch: z.string().default("develop"),
      create_base_branch_from: z.string().optional(),
    },
    (a) => wf.initProject(a),
  );

  tool(
    "sdd_save_plan",
    "Validate and persist the structured project plan (features, tasks, dependencies, acceptance criteria, test commands, security considerations). Writes .featureflow/plan.json and regenerates plan.md. Invalid plans are not saved.",
    { plan: PlanInputSchema.describe("Structured plan"), change_summary: z.string().min(1).max(500).default("initial plan") },
    (a) => wf.savePlan(a.plan, a.change_summary),
  );

  tool(
    "sdd_validate_plan",
    "Validate the stored plan: IDs, references, unknown/self/cross-feature dependencies, cycles, acceptance criteria, feature order, and plan.json/plan.md/state.json agreement. regenerate_markdown=true rewrites plan.md from plan.json (the source of truth) first.",
    { regenerate_markdown: z.boolean().default(false) },
    (a) => {
      if (a.regenerate_markdown) wf.renderArtifacts();
      return wf.validateStoredPlan();
    },
  );

  tool(
    "sdd_approve_plan",
    "Record the user's explicit approval of the current overall plan version. Only call after the user has reviewed plan.md and said they approve.",
    { approver: z.string().min(1).max(100), comment: z.string().max(1000).default("") },
    (a) => wf.approvePlan(a.approver, a.comment),
  );

  tool("sdd_get_status", "Read-only project status: project/workflow state, active feature, every feature/task state, gate results, approval staleness, recent events and artefact paths.", { recent_events: z.number().int().min(0).max(200).default(10) }, (a) => wf.getStatus(a), true);

  tool(
    "sdd_get_live_activity",
    "Read-only live snapshot: workflow state, active tasks with agent/attempt/current action, task counts, checks, blockers, next action, plus events since `since_seq` (cursor). Includes a ready-to-show `display` text.",
    { since_seq: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(30) },
    (a) => wf.getLiveActivity(a.since_seq, a.limit),
    true,
  );

  // ---- features
  tool("sdd_get_feature_briefing", "Full briefing for a feature (purpose, scope, acceptance criteria, contracts, tasks, dependencies, parallel waves, tests, security, feedback). Must be shown to the user before the feature starts.", { feature_id: FeatureId }, (a) => wf.getFeatureBriefing(a.feature_id));

  tool(
    "git_create_feature_workspace",
    "Activate a feature: create branch feature/<id>-<slug> and a worktree under .featureflow/worktrees from the latest base branch. Requires an approved plan, a briefing, and all earlier features merged.",
    { feature_id: FeatureId, base_branch: z.string().optional() },
    (a) => wf.createFeatureWorkspace(a.feature_id, a.base_branch),
  );

  tool("git_feature_diff", "Read-only changed-file summary and diff stats for the feature branch versus the base branch.", { feature_id: FeatureId }, (a) => wf.featureDiff(a.feature_id), true);

  // ---- tasks
  tool("sdd_get_ready_tasks", "Read-only: tasks of a feature whose own dependencies are complete and that can be claimed now, plus why others are waiting.", { feature_id: FeatureId, limit: z.number().int().min(1).max(50).default(10) }, (a) => wf.getReadyTasks(a.feature_id, a.limit), true);

  tool(
    "sdd_claim_task",
    "Atomically claim a ready task for an agent and start a new attempt. Rejects duplicate claims, paused workflows and exhausted attempt limits. Returns task context, acceptance criteria, dependency results, workspace and the TDD contract.",
    { task_id: TaskId, agent_id: AgentId },
    (a) => wf.claimTask(a.task_id, a.agent_id),
  );

  tool(
    "sdd_report_progress",
    "Agent progress at a TDD phase boundary (TESTS_WRITTEN, IMPLEMENTING, TESTING) with the current action. The response may contain directives (stop/pause) the agent must follow.",
    { task_id: TaskId, agent_id: AgentId, status: z.enum(["TESTS_WRITTEN", "IMPLEMENTING", "TESTING"]), current_action: z.string().min(1).max(300) },
    (a) => wf.reportProgress(a),
  );

  tool(
    "sdd_record_task_result",
    "Record an agent's task result with real evidence. COMPLETED requires: tests_added, changed_files, a final passing 'green' test command, and commit_sha on the workspace branch. FAILED counts against the attempt limit; at the limit the task becomes BLOCKED. Returns newly ready tasks.",
    {
      task_id: TaskId,
      agent_id: AgentId,
      status: z.enum(["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"]),
      summary: z.string().min(1).max(4000),
      changed_files: z.array(z.string()).default([]),
      tests_added: z.array(z.string()).default([]),
      commands: z.array(CommandEvidenceSchema).default([]).describe("Exact commands actually run, with exit codes; phase 'red' for the failing-first run, 'green' for the passing run"),
      unresolved_issues: z.array(z.string()).default([]),
      commit_sha: z.string().optional(),
    },
    (a) => wf.recordTaskResult(TaskResultInputSchema.parse(a)),
  );

  tool(
    "sdd_retry_task",
    "Schedule a retry of a FAILED/BLOCKED/CANCELLED task, recording the reason and intended change; history is kept. Raising the attempt limit requires raise_max_attempts_to and user_authorised=true (ask the user first).",
    { task_id: TaskId, reason: z.string().min(1).max(1000), intended_change: z.array(z.string()).default([]), raise_max_attempts_to: z.number().int().optional(), user_authorised: z.boolean().default(false) },
    (a) => wf.retryTask(a),
  );

  tool("sdd_stop_task", "Request cooperative cancellation of a task. Running agents are told to stop at their next report; unstarted tasks are cancelled. Never deletes worktrees or changes.", { task_id: TaskId, reason: z.string().min(1).max(500) }, (a) => wf.stopTask(a.task_id, a.reason));

  tool("sdd_get_task_history", "Read-only complete attempt and event history for a task: attempts, errors, retry reasons, commands, results.", { task_id: TaskId }, (a) => wf.getTaskHistory(a.task_id), true);

  tool("sdd_pause_workflow", "Pause the workflow: no new claims or attempts. Running tasks are asked to checkpoint (PAUSING until they report).", { reason: z.string().min(1).max(500) }, (a) => wf.pauseWorkflow(a.reason));

  tool("sdd_resume_workflow", "Resume after validating the plan, plan.md/plan.json agreement, worktrees and task claims. Does not duplicate running/completed tasks.", {}, () => wf.resumeWorkflow());

  tool("git_create_task_workspace", "Create an isolated task branch task/<id>-<slug> and worktree from the active feature branch, for tasks that may overlap files.", { task_id: TaskId }, (a) => wf.createTaskWorkspace(a.task_id));

  tool("git_integrate_task", "Merge a completed task branch into its feature branch (never into develop). Conflicts abort and are reported.", { task_id: TaskId }, (a) => wf.integrateTask(a.task_id));

  // ---- quality & security
  tool(
    "quality_run_feature_gates",
    "Run the configured, allowlisted command profile (.featureflow/config.json; no shell) in the feature worktree with timeouts, bound to the current feature HEAD SHA. Requires a clean worktree.",
    { feature_id: FeatureId, profile: z.string().default("default") },
    (a) => wf.runQualityGates(a.feature_id, a.profile),
  );

  tool(
    "security_run_feature_review",
    "Run the security checks that are actually available (semgrep, npm audit, regex secret patterns over changed files), record their findings, and return an OWASP checklist for Claude to complete. Reports exactly which tools ran.",
    { feature_id: FeatureId, scope: z.string().max(300).default("feature diff") },
    (a) => wf.runSecurityReview(a.feature_id, a.scope),
  );

  tool(
    "security_record_finding",
    "Record a security finding from the manual review (or another tool).",
    { feature_id: FeatureId, severity: z.enum(SEVERITIES), category: z.string().min(1).max(200), location: z.string().min(1).max(300), description: z.string().min(1).max(2000), evidence: z.string().min(1).max(2000), remediation: z.string().min(1).max(2000), source: z.string().max(100).optional() },
    (a) => {
      const { feature_id, ...f } = a;
      return wf.recordFinding(feature_id, f);
    },
  );

  tool(
    "security_update_finding",
    "Update a finding: resolved (needs verification evidence), false_positive (needs explanation), accepted_risk (needs rationale and the accepting user), or reopen.",
    { feature_id: FeatureId, finding_id: z.string(), status: z.enum(["resolved", "accepted_risk", "false_positive", "open"]), verification: z.string().max(2000).optional(), exception_rationale: z.string().max(2000).optional(), accepted_by: z.string().max(100).optional() },
    (a) => {
      const { feature_id, ...rest } = a;
      return wf.updateFinding(feature_id, rest);
    },
  );

  tool(
    "security_complete_review",
    "Complete the manual OWASP checklist for the reviewed SHA: a result (pass/fail/not_applicable) and notes for every item.",
    { feature_id: FeatureId, reviewer: z.string().min(1).max(100), summary: z.string().min(1).max(4000), checklist: z.array(z.object({ id: z.string(), result: z.enum(["pass", "fail", "not_applicable"]), notes: z.string().max(1000) })) },
    (a) => wf.completeSecurityReview(a.feature_id, a),
  );

  // ---- human in the loop
  tool(
    "sdd_record_user_feedback",
    "Append user feedback and its classification to feedback.md. change_request/bug invalidates acceptance and any approval and returns the feature to IN_PROGRESS.",
    { feature_id: FeatureId, feedback: z.string().min(1).max(4000), classification: z.enum(["change_request", "bug", "clarification", "accepted", "deferred"]), decision: z.string().min(1).max(2000), plan_changes: z.array(z.string()).default([]) },
    (a) => wf.recordUserFeedback(a),
  );

  tool(
    "sdd_update_feature_plan",
    "Replace one feature's definition (scope, acceptance criteria, tasks) after feedback. Task IDs are stable; started tasks cannot be removed. The whole plan is revalidated; acceptance/approval are invalidated.",
    { feature_id: FeatureId, feature: PlanFeatureSchema, change_summary: z.string().min(1).max(500) },
    (a) => wf.updateFeaturePlan(a.feature_id, a.feature, a.change_summary),
  );

  tool("sdd_get_feedback_history", "Read-only feedback and decision history, optionally for one feature.", { feature_id: FeatureId.optional() }, (a) => wf.getFeedbackHistory(a.feature_id), true);

  tool(
    "sdd_record_feature_acceptance",
    "Record that the user explicitly accepted the demonstrated feature (distinct from merge approval). Only after the user says so.",
    { feature_id: FeatureId, accepted_by: z.string().min(1).max(100), statement: z.string().min(1).max(1000).describe("The user's words of acceptance") },
    (a) => wf.recordFeatureAcceptance(a.feature_id, a.accepted_by, a.statement),
  );

  tool("sdd_request_feature_approval", "Verify every pre-approval gate at the current feature HEAD, then open an approval request bound to that exact SHA (and the current develop SHA). Writes the feature report.", { feature_id: FeatureId }, (a) => wf.requestFeatureApproval(a.feature_id));

  tool(
    "sdd_record_feature_approval",
    "Record the user's explicit merge decision for the exact SHA shown to them. Rejected if the SHA does not match or the feature HEAD moved.",
    { feature_id: FeatureId, sha: z.string().regex(/^[0-9a-f]{40}$/), decision: z.enum(["approved", "rejected"]), approver: z.string().min(1).max(100), comment: z.string().max(1000).optional() },
    (a) => wf.recordFeatureApproval(a),
  );

  tool(
    "git_merge_approved_feature",
    "Enforce every merge precondition server-side (tasks, integration, quality, security, acceptance, SHA-bound approval, unchanged develop) and only then merge the feature into develop with a merge commit. Never pushes.",
    { feature_id: FeatureId, sha: z.string().regex(/^[0-9a-f]{40}$/) },
    (a) => wf.mergeApprovedFeature(a.feature_id, a.sha),
  );

  // ---- optional AI
  tool(
    "ai_setup_provider",
    "Record the user's choice of optional AI assistance (none | anthropic | ollama) and create .featureflow/ai.env for them to fill in themselves. The file is mode 600, excluded from git, and Claude Code is denied Read/Edit on it. Only call after asking the user which provider they want. Never ask for keys in chat and never read the file.",
    { provider: z.enum(AI_PROVIDERS), model: z.string().min(1).max(100).optional().describe("Model id; anthropic defaults to claude-opus-5-5") },
    (a) => wf.aiSetupProvider(a.provider, a.model),
  );
  tool("ai_get_provider_status", "Report the optional AI provider (none | anthropic | ollama), endpoint reachability, configured model and where each setting came from (key names only, never values).", {}, () => wf.aiProviderStatus(), true);
  tool("ai_classify_feedback", "Optional: ask the configured AI provider (Anthropic or Ollama) to suggest a feedback classification (schema-validated suggestion only; never changes state). Falls back with a clear error when unavailable.", { feature_id: FeatureId, feedback: z.string().min(1).max(4000) }, (a) => wf.aiClassifyFeedback(a.feature_id, a.feedback));

  // ---- read-only resources
  server.registerResource("plan-md", "featureflow://project/plan", { mimeType: "text/markdown", description: "Human-readable plan (plan.md)" }, async (uri) => {
    const { readFileSync, existsSync } = await import("node:fs");
    const p = `${wf.store.dir}/plan.md`;
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: existsSync(p) ? readFileSync(p, "utf8") : "No plan yet." }] };
  });
  server.registerResource("state", "featureflow://project/state", { mimeType: "application/json", description: "Execution state (state.json)" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(wf.store.readState() ?? {}, null, 2) }],
  }));

  registerPrompts(server);

  return server;
}
