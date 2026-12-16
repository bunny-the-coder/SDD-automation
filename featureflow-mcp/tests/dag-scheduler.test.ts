import { describe, it, expect } from "vitest";
import { readyTasks, readinessOf, refreshReadiness } from "../src/domain/dag-scheduler.js";
import type { FeatureflowState, Plan } from "../src/domain/types.js";
import { clonePlan } from "./helpers.js";

function setup(): { state: FeatureflowState; plan: Plan } {
  const plan = { ...clonePlan(), plan_id: "p", version: 1, created_at: "", updated_at: "", change_log: [] } as Plan;
  const state: FeatureflowState = {
    schema_version: 1, project_id: "x", project_name: "x", repo_root: "/", base_branch: "develop",
    project_status: "IN_PROGRESS", workflow_status: "RUNNING", active_feature_id: "F01",
    features: { F01: { id: "F01", status: "IN_PROGRESS", phase: "", quality_runs: [], findings: [], approvals: [], updated_at: "" } },
    tasks: {}, last_event_seq: 0, created_at: "", updated_at: "",
  };
  for (const f of plan.features) for (const t of f.tasks) state.tasks[t.id] = { id: t.id, feature_id: f.id, status: "PENDING", max_attempts: 3, attempts: [], updated_at: "" };
  return { state, plan };
}

describe("DAG scheduler", () => {
  it("returns only tasks whose own dependencies are complete", () => {
    const { state, plan } = setup();
    expect(readyTasks(state, plan, "F01").map((t) => t.id)).toEqual(["F01-T01", "F01-T02"]);
  });

  it("unlocks a dependent the moment its own prerequisites complete, regardless of unrelated tasks", () => {
    const { state, plan } = setup();
    // add an unrelated long-running task in the same feature
    plan.features[0].tasks.push({ id: "F01-T04", title: "docs", description: "d", depends_on: [], acceptance_criteria: ["x"], file_scope: [], test_instructions: "", expected_output: "" });
    state.tasks["F01-T04"] = { id: "F01-T04", feature_id: "F01", status: "IMPLEMENTING", agent_id: "a4", max_attempts: 3, attempts: [], updated_at: "" };
    state.tasks["F01-T01"].status = "COMPLETED";
    expect(readinessOf(state, plan, "F01-T03").ready).toBe(false);
    state.tasks["F01-T02"].status = "COMPLETED";
    expect(refreshReadiness(state, plan)).toContain("F01-T03");
    expect(readinessOf(state, plan, "F01-T03").ready).toBe(true);
  });

  it("does not offer claimed tasks, inactive features, or anything while paused", () => {
    const { state, plan } = setup();
    state.tasks["F01-T01"].status = "CLAIMED";
    state.tasks["F01-T01"].agent_id = "a1";
    expect(readyTasks(state, plan, "F01").map((t) => t.id)).toEqual(["F01-T02"]);
    expect(readyTasks(state, plan, "F02")).toEqual([]);
    state.workflow_status = "PAUSED";
    expect(readyTasks(state, plan, "F01")).toEqual([]);
  });
});
