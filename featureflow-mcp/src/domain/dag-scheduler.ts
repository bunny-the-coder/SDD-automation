import type { FeatureflowState, Plan, PlanTask, TaskState } from "./types.js";

export function findTask(plan: Plan, taskId: string): { task: PlanTask; featureId: string } | undefined {
  for (const f of plan.features) {
    const task = f.tasks.find((t) => t.id === taskId);
    if (task) return { task, featureId: f.id };
  }
  return undefined;
}

export function featureTasks(plan: Plan, featureId: string): PlanTask[] {
  return plan.features.find((f) => f.id === featureId)?.tasks ?? [];
}

/** Why a task is (not) ready. Deterministic; no I/O. */
export function readinessOf(state: FeatureflowState, plan: Plan, taskId: string): { ready: boolean; reasons: string[] } {
  const found = findTask(plan, taskId);
  if (!found) return { ready: false, reasons: [`unknown task ${taskId}`] };
  const ts = state.tasks[taskId];
  const reasons: string[] = [];
  if (state.active_feature_id !== found.featureId) reasons.push(`feature ${found.featureId} is not the active feature`);
  const fs = state.features[found.featureId];
  if (fs && !["IN_PROGRESS", "INTEGRATING"].includes(fs.status)) reasons.push(`feature status is ${fs?.status}`);
  if (state.workflow_status === "PAUSED" || state.workflow_status === "PAUSING" || state.workflow_status === "STOPPED")
    reasons.push(`workflow is ${state.workflow_status}`);
  if (!ts) reasons.push("task has no state");
  else {
    if (!["PENDING", "READY"].includes(ts.status)) reasons.push(`task status is ${ts.status}`);
    if (ts.agent_id && ["CLAIMED", "TESTS_WRITTEN", "IMPLEMENTING", "TESTING"].includes(ts.status))
      reasons.push(`already claimed by ${ts.agent_id}`);
  }
  for (const dep of found.task.depends_on) {
    const d = state.tasks[dep];
    if (!d || d.status !== "COMPLETED") reasons.push(`dependency ${dep} is ${d?.status ?? "missing"}`);
  }
  return { ready: reasons.length === 0, reasons };
}

/** Tasks of a feature whose *own* dependencies are complete and that are claimable. */
export function readyTasks(state: FeatureflowState, plan: Plan, featureId: string): PlanTask[] {
  return featureTasks(plan, featureId).filter((t) => readinessOf(state, plan, t.id).ready);
}

/**
 * Promote PENDING tasks whose dependencies are complete to READY (only for the
 * active feature). Returns the IDs that changed so callers can emit events.
 */
export function refreshReadiness(state: FeatureflowState, plan: Plan): string[] {
  const promoted: string[] = [];
  const fid = state.active_feature_id;
  if (!fid) return promoted;
  for (const t of featureTasks(plan, fid)) {
    const ts = state.tasks[t.id];
    if (!ts || ts.status !== "PENDING") continue;
    const depsDone = t.depends_on.every((d) => state.tasks[d]?.status === "COMPLETED");
    if (depsDone) {
      ts.status = "READY";
      promoted.push(t.id);
    }
  }
  return promoted;
}

export function taskCounts(tasks: TaskState[]) {
  const c = { total: tasks.length, completed: 0, running: 0, ready: 0, pending: 0, failed: 0, blocked: 0, cancelled: 0 };
  for (const t of tasks) {
    if (t.status === "COMPLETED") c.completed++;
    else if (["CLAIMED", "TESTS_WRITTEN", "IMPLEMENTING", "TESTING"].includes(t.status)) c.running++;
    else if (t.status === "READY") c.ready++;
    else if (t.status === "PENDING") c.pending++;
    else if (t.status === "FAILED") c.failed++;
    else if (t.status === "BLOCKED") c.blocked++;
    else if (t.status === "CANCELLED") c.cancelled++;
  }
  return c;
}
