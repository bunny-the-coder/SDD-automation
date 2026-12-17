import { z } from "zod";

/** Stable ID formats. Kept strict so IDs are safe to embed in branch names and paths. */
export const FEATURE_ID_RE = /^F\d{2,3}$/;
export const TASK_ID_RE = /^F\d{2,3}-T\d{2,3}$/;
export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;

export const FeatureId = z.string().regex(FEATURE_ID_RE, "feature id must look like F01");
export const TaskId = z.string().regex(TASK_ID_RE, "task id must look like F01-T01");
export const AgentId = z.string().regex(AGENT_ID_RE, "agent id must be 1-64 chars of [A-Za-z0-9._-]");
export const Sha = z.string().regex(SHA_RE, "must be a full 40-character lowercase commit SHA");

/** Repository-relative path: no absolute paths, no parent traversal. */
export const RelPath = z
  .string()
  .min(1)
  .max(400)
  .refine((p) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes(".."), {
    message: "must be a repository-relative path without '..'",
  });

// ---------------------------------------------------------------- plan (plan.json)

export const PlanTaskSchema = z.object({
  id: TaskId,
  title: z.string().min(1).max(200),
  description: z.string().min(1),
  depends_on: z.array(z.string()).default([]),
  acceptance_criteria: z.array(z.string().min(1)).default([]),
  file_scope: z.array(z.string()).default([]),
  test_instructions: z.string().default(""),
  expected_output: z.string().default(""),
  /** e2e = end-to-end test task (user-level flows through the real UI/API). */
  kind: z.enum(["implementation", "e2e", "test", "docs", "infra", "remediation"]).default("implementation"),
  max_attempts: z.number().int().min(1).max(10).optional(),
});
export type PlanTask = z.infer<typeof PlanTaskSchema>;

export const PlanFeatureSchema = z.object({
  id: FeatureId,
  title: z.string().min(1).max(200),
  description: z.string().min(1),
  user_value: z.string().default(""),
  scope: z
    .object({ included: z.array(z.string()).default([]), excluded: z.array(z.string()).default([]) })
    .default({ included: [], excluded: [] }),
  acceptance_criteria: z.array(z.string().min(1)).default([]),
  contracts: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  security_considerations: z.array(z.string()).default([]),
  test_strategy: z.string().default(""),
  test_commands: z.array(z.string()).default([]),
  depends_on_features: z.array(z.string()).default([]),
  tasks: z.array(PlanTaskSchema).default([]),
});
export type PlanFeature = z.infer<typeof PlanFeatureSchema>;

export const PlanInputSchema = z.object({
  project: z.object({
    name: z.string().min(1).max(200),
    problem_statement: z.string().min(1),
    summary: z.string().default(""),
    goals: z.array(z.string()).default([]),
    non_goals: z.array(z.string()).default([]),
    architecture: z.string().default(""),
    key_decisions: z.array(z.string()).default([]),
  }),
  features: z.array(PlanFeatureSchema).min(1),
  risks: z.array(z.string()).default([]),
});
export type PlanInput = z.infer<typeof PlanInputSchema>;

export interface PlanChange {
  version: number;
  at: string;
  summary: string;
}

export interface Plan extends PlanInput {
  plan_id: string;
  version: number;
  created_at: string;
  updated_at: string;
  change_log: PlanChange[];
}

// ---------------------------------------------------------------- execution state (state.json)

export const PROJECT_STATUSES = ["INITIALISED", "PLANNED", "PLAN_APPROVED", "IN_PROGRESS", "COMPLETED"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const WORKFLOW_STATUSES = ["IDLE", "RUNNING", "PAUSING", "PAUSED", "STOPPING", "STOPPED", "BLOCKED"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const FEATURE_STATUSES = [
  "PLANNED",
  "READY",
  "IN_PROGRESS",
  "INTEGRATING",
  "QUALITY_CHECK",
  "SECURITY_REVIEW",
  "AWAITING_APPROVAL",
  "APPROVED",
  "MERGED",
  "BLOCKED",
  "FAILED",
] as const;
export type FeatureStatus = (typeof FEATURE_STATUSES)[number];

export const TASK_STATUSES = [
  "PENDING",
  "READY",
  "CLAIMED",
  "TESTS_WRITTEN",
  "IMPLEMENTING",
  "TESTING",
  "COMPLETED",
  "BLOCKED",
  "FAILED",
  "CANCELLED",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const ACTIVE_TASK_STATUSES: TaskStatus[] = ["CLAIMED", "TESTS_WRITTEN", "IMPLEMENTING", "TESTING"];

export const CommandEvidenceSchema = z.object({
  command: z.string().min(1).max(500),
  exit_code: z.number().int(),
  output_excerpt: z.string().max(4000).default(""),
  phase: z.enum(["red", "green", "refactor", "lint", "typecheck", "build", "other"]).default("other"),
});
export type CommandEvidence = z.infer<typeof CommandEvidenceSchema>;

export interface TaskResult {
  status: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED";
  summary: string;
  changed_files: string[];
  tests_added: string[];
  commands: CommandEvidence[];
  unresolved_issues: string[];
  commit_sha?: string;
  recorded_at: string;
}

export interface Attempt {
  attempt: number;
  agent_id: string;
  started_at: string;
  ended_at?: string;
  outcome?: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED";
  retry_reason?: string;
  changes_since_previous_attempt?: string[];
  last_error?: string;
  progress: { at: string; status: TaskStatus; action: string }[];
  result?: TaskResult;
}

export interface TaskWorkspace {
  kind: "feature" | "task";
  branch: string;
  path: string;
  base_sha: string;
  integrated_sha?: string;
  integrated_at?: string;
}

export interface TaskState {
  id: string;
  feature_id: string;
  status: TaskStatus;
  agent_id?: string;
  claimed_at?: string;
  current_action?: string;
  max_attempts: number;
  attempts: Attempt[];
  /** Set by sdd_retry_task: the next claim starts this attempt with the recorded reason. */
  pending_retry?: { reason: string; intended_change: string[]; requested_at: string };
  workspace?: TaskWorkspace;
  stop_requested?: { reason: string; at: string };
  blocked_reason?: string;
  updated_at: string;
}

export interface CoverageResult {
  source: string;
  lines?: number;
  branches?: number;
  functions?: number;
  statements?: number;
  thresholds: { lines?: number; branches?: number };
  passed: boolean;
  detail: string;
}

export interface QualityCommandResult {
  name: string;
  kind?: "test" | "e2e" | "other";
  coverage?: CoverageResult;
  argv: string[];
  cwd: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  output_excerpt: string;
  passed: boolean;
}

export interface QualityRun {
  profile: string;
  head_sha: string;
  started_at: string;
  finished_at: string;
  passed: boolean;
  results: QualityCommandResult[];
  coverage?: CoverageResult;
  e2e?: { ran: number; passed: boolean };
  policy_failures?: string[];
}

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface SecurityFinding {
  id: string;
  severity: Severity;
  category: string;
  location: string;
  description: string;
  evidence: string;
  remediation: string;
  status: "open" | "resolved" | "accepted_risk" | "false_positive";
  source: string;
  created_at: string;
  updated_at: string;
  verification?: string;
  exception_rationale?: string;
  exception_accepted_by?: string;
}

export interface SecurityToolRun {
  tool: string;
  ran: boolean;
  command?: string;
  exit_code?: number | null;
  summary: string;
  findings_count?: number;
}

export interface ChecklistItem {
  id: string;
  area: string;
  question: string;
  result?: "pass" | "fail" | "not_applicable";
  notes?: string;
}

export interface SecurityReview {
  head_sha: string;
  started_at: string;
  tools: SecurityToolRun[];
  checklist: ChecklistItem[];
  manual_review?: { reviewer: string; completed_at: string; summary: string; head_sha: string };
  status: "in_progress" | "completed";
}

export interface Approval {
  status: "PENDING" | "APPROVED" | "REJECTED" | "INVALIDATED";
  sha: string;
  develop_sha: string;
  requested_at: string;
  decided_at?: string;
  approver?: string;
  comment?: string;
  invalidated_reason?: string;
}

export interface FeatureState {
  id: string;
  status: FeatureStatus;
  phase: string;
  branch?: string;
  worktree_path?: string;
  base_branch?: string;
  base_sha?: string;
  briefed_at?: string;
  quality_runs: QualityRun[];
  security?: SecurityReview;
  findings: SecurityFinding[];
  acceptance?: { accepted_by: string; statement: string; at: string; head_sha: string; valid: boolean };
  approvals: Approval[];
  merge?: { merge_sha: string; feature_sha: string; develop_before: string; at: string; method: string };
  updated_at: string;
}

export interface FeatureflowState {
  schema_version: 1;
  project_id: string;
  project_name: string;
  repo_root: string;
  base_branch: string;
  project_status: ProjectStatus;
  workflow_status: WorkflowStatus;
  workflow_reason?: string;
  original_problem_statement?: string;
  plan_id?: string;
  plan_version?: number;
  plan_approval?: { approved_by: string; comment: string; at: string; plan_version: number };
  active_feature_id?: string;
  features: Record<string, FeatureState>;
  tasks: Record<string, TaskState>;
  last_event_seq: number;
  created_at: string;
  updated_at: string;
}

export interface FeatureflowEvent {
  seq: number;
  at: string;
  project_id: string;
  type: string;
  message: string;
  feature_id?: string;
  task_id?: string;
  agent_id?: string;
  attempt?: number;
  actor?: "mcp" | "claude-agent" | "user" | "ai-provider";
  data?: Record<string, unknown>;
}

export interface FeedbackEntry {
  id: string;
  at: string;
  feature_id: string;
  classification: "change_request" | "bug" | "clarification" | "accepted" | "deferred";
  feedback: string;
  decision: string;
  plan_changes: string[];
}
