import { featureTasks } from "./dag-scheduler.js";
import type { Approval, FeatureflowState, Plan, QualityRun, SecurityFinding } from "./types.js";

export interface GateCheck {
  gate: string;
  passed: boolean;
  detail: string;
}

export interface GateContext {
  featureHeadSha: string;
  developSha: string;
}

export function latestQualityRun(runs: QualityRun[]): QualityRun | undefined {
  return runs[runs.length - 1];
}

export function blockingFindings(findings: SecurityFinding[]): SecurityFinding[] {
  return findings.filter(
    (f) => (f.severity === "critical" || f.severity === "high") && f.status === "open",
  );
}

export function latestApproval(approvals: Approval[]): Approval | undefined {
  return approvals[approvals.length - 1];
}

/**
 * Gates that must pass before an approval may be *requested*: everything except the approval itself.
 * Every evidence-based gate is bound to the current feature HEAD SHA, so code changes make it stale.
 */
export function evaluatePreApprovalGates(state: FeatureflowState, plan: Plan, featureId: string, ctx: GateContext): GateCheck[] {
  const checks: GateCheck[] = [];
  const fs = state.features[featureId];
  const push = (gate: string, passed: boolean, detail: string) => checks.push({ gate, passed, detail });

  push("active_feature", state.active_feature_id === featureId, `active feature is ${state.active_feature_id ?? "none"}`);
  if (!fs) {
    push("feature_state", false, "feature has no execution state");
    return checks;
  }

  const tasks = featureTasks(plan, featureId);
  const incomplete = tasks.filter((t) => state.tasks[t.id]?.status !== "COMPLETED").map((t) => `${t.id}:${state.tasks[t.id]?.status}`);
  push("tasks_completed", tasks.length > 0 && incomplete.length === 0, incomplete.length ? `incomplete: ${incomplete.join(", ")}` : `${tasks.length} tasks completed`);

  const notIntegrated = tasks
    .map((t) => state.tasks[t.id])
    .filter((t) => t?.workspace?.kind === "task" && !t.workspace.integrated_sha)
    .map((t) => t!.id);
  push(
    "integration_complete",
    notIntegrated.length === 0,
    notIntegrated.length ? `task branches not integrated: ${notIntegrated.join(", ")}` : "all task work is on the feature branch",
  );

  const q = latestQualityRun(fs.quality_runs);
  push(
    "quality_gates",
    !!q && q.passed && q.head_sha === ctx.featureHeadSha,
    !q
      ? "no quality run recorded"
      : q.head_sha !== ctx.featureHeadSha
        ? `latest quality run was for ${q.head_sha.slice(0, 10)}, feature HEAD is now ${ctx.featureHeadSha.slice(0, 10)}; rerun required`
        : q.passed
          ? `passed (${q.results.length} commands)`
          : `failed: ${q.results.filter((r) => !r.passed).map((r) => r.name).join(", ")}`,
  );

  const sec = fs.security;
  const reviewDone = !!sec && sec.status === "completed" && !!sec.manual_review && sec.manual_review.head_sha === ctx.featureHeadSha;
  push(
    "security_review",
    reviewDone,
    !sec
      ? "no security review started"
      : sec.status !== "completed"
        ? "security review started but not completed"
        : sec.manual_review?.head_sha !== ctx.featureHeadSha
          ? `security review was for ${sec.manual_review?.head_sha.slice(0, 10)}, feature HEAD is now ${ctx.featureHeadSha.slice(0, 10)}; re-review required`
          : `completed by ${sec.manual_review.reviewer}`,
  );

  const blocking = blockingFindings(fs.findings);
  push(
    "no_open_high_findings",
    blocking.length === 0,
    blocking.length ? `open critical/high findings: ${blocking.map((f) => f.id).join(", ")}` : "no open critical/high findings",
  );

  const acc = fs.acceptance;
  push(
    "user_acceptance",
    !!acc && acc.valid,
    !acc ? "user has not explicitly accepted the demonstrated feature" : acc.valid ? `accepted by ${acc.accepted_by}` : "acceptance was invalidated by later feedback/changes",
  );
  return checks;
}

/** Full merge preconditions: pre-approval gates plus SHA-bound approval and unchanged develop. */
export function evaluateMergeGates(
  state: FeatureflowState,
  plan: Plan,
  featureId: string,
  requestedSha: string,
  ctx: GateContext,
): GateCheck[] {
  const checks = evaluatePreApprovalGates(state, plan, featureId, ctx);
  const fs = state.features[featureId];
  const approval = fs ? latestApproval(fs.approvals) : undefined;
  checks.push({
    gate: "approval_recorded",
    passed: approval?.status === "APPROVED",
    detail: approval ? `latest approval status: ${approval.status}` : "no approval requested or recorded",
  });
  checks.push({
    gate: "approval_sha_matches_request",
    passed: !!approval && approval.sha === requestedSha,
    detail: approval ? `approved ${approval.sha}, merge requested for ${requestedSha}` : "no approval",
  });
  checks.push({
    gate: "feature_head_unchanged",
    passed: !!approval && approval.sha === ctx.featureHeadSha,
    detail: approval
      ? approval.sha === ctx.featureHeadSha
        ? "feature HEAD equals approved SHA"
        : `feature HEAD ${ctx.featureHeadSha} differs from approved ${approval.sha}`
      : "no approval",
  });
  checks.push({
    gate: "develop_unchanged",
    passed: !!approval && approval.develop_sha === ctx.developSha,
    detail: approval
      ? approval.develop_sha === ctx.developSha
        ? "develop has not moved since approval was requested"
        : `develop moved from ${approval.develop_sha.slice(0, 10)} to ${ctx.developSha.slice(0, 10)}; re-request approval`
      : "no approval",
  });
  return checks;
}
