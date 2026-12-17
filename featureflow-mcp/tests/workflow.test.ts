import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Workflow } from "../src/workflow.js";
import { clonePlan, commitFile, git, makeRepo, passingTest, writeTestConfig } from "./helpers.js";

const green = (cmd: string) => ({ command: cmd, exit_code: 0, output_excerpt: "# pass 1\n# fail 0", phase: "green" as const });
const red = (cmd: string) => ({ command: cmd, exit_code: 1, output_excerpt: "# fail 1", phase: "red" as const });

async function rejects(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

describe("FeatureFlow end-to-end workflow (disposable repo)", () => {
  let repo: string;
  let wf: Workflow;
  let wt: string;

  beforeAll(async () => {
    repo = makeRepo();
    writeTestConfig(repo);
    wf = await Workflow.open(repo);
  });

  it("initialises, creating develop from main and refusing a foreign repository root", async () => {
    await rejects(wf.initProject({ project_name: "x", repository_root: "/tmp" }), "root_mismatch");
    await rejects(wf.initProject({ project_name: "Task API" }), "base_missing");
    const r = await wf.initProject({ project_name: "Task API", create_base_branch_from: "main" });
    expect(r.created_base_branch).toBe(true);
    expect(git(repo, "rev-parse", "develop")).toBe(git(repo, "rev-parse", "main"));
    expect(readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")).toContain(".featureflow/worktrees/");
  });

  it("rejects an invalid plan without saving, then saves a valid one with plan.md", async () => {
    const bad = clonePlan();
    bad.features[0].tasks[0].depends_on = ["F01-T03"];
    const r1 = await wf.savePlan(bad, "bad");
    expect(r1.saved).toBe(false);
    expect(existsSync(wf.store.planPath)).toBe(false);
    const r2 = await wf.savePlan(clonePlan(), "initial plan");
    expect(r2.saved).toBe(true);
    const md = readFileSync(path.join(repo, ".featureflow", "plan.md"), "utf8");
    expect(md).toContain("| F01-T03 | HTTP API for create and list | F01-T01, F01-T02 | Pending |");
    expect(wf.validateStoredPlan().valid).toBe(true);
  });

  it("refuses to start a feature before plan approval, briefing, or out of order", async () => {
    await rejects(wf.createFeatureWorkspace("F01"), "plan_not_approved");
    await wf.approvePlan("demo-user", "looks good");
    await rejects(wf.createFeatureWorkspace("F01"), "not_briefed");
    await wf.getFeatureBriefing("F02");
    await rejects(wf.createFeatureWorkspace("F02"), "order");
    const b = await wf.getFeatureBriefing("F01");
    expect(b.parallel_waves[0].tasks).toEqual(["F01-T01", "F01-T02"]);
    const ws = await wf.createFeatureWorkspace("F01");
    wt = ws.worktree_path;
    expect(ws.branch).toBe("feature/F01-create-and-list-own-tasks");
    expect(ws.starting_sha).toBe(git(repo, "rev-parse", "develop"));
    expect(ws.ready_tasks).toEqual(["F01-T01", "F01-T02"]);
    expect(git(repo, "status", "--porcelain")).not.toContain("worktrees");
  });

  it("resolves the main repository root when opened from inside a feature worktree", async () => {
    const inside = await Workflow.open(wt);
    expect(inside.root).toBe(repo);
    expect(inside.store.readState()?.active_feature_id).toBe("F01");
  });

  it("claims atomically, rejects duplicate claims and claims while paused", async () => {
    const [a, b] = await Promise.allSettled([wf.claimTask("F01-T01", "agent-1"), wf.claimTask("F01-T01", "agent-9")]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    await rejects(wf.claimTask("F01-T03", "agent-3"), "not_ready");
    const p = await wf.pauseWorkflow("user wants to look");
    expect(p.workflow_status).toBe("PAUSING");
    await rejects(wf.claimTask("F01-T02", "agent-2"), "not_ready");
    const r = await wf.resumeWorkflow();
    expect(r.workflow_status).toBe("RUNNING");
    expect(r.still_running).toEqual(["F01-T01"]);
    const c = await wf.claimTask("F01-T02", "agent-2");
    expect(c.attempt).toBe("1 of 3");
    const running = readFileSync(path.join(repo, ".featureflow", "status.md"), "utf8");
    expect(running).toContain("| F01-T02 | In-memory task repository | agent-2 | CLAIMED | 1 of 3 |");
    const live = await wf.getLiveActivity();
    expect(live.active_tasks.map((t) => [t.id, t.agent, t.attempt])).toEqual([
      ["F01-T01", "agent-1", "1 of 3"],
      ["F01-T02", "agent-2", "1 of 3"],
    ]);
  });

  it("requires real evidence for completion and tracks failed attempts and retries", async () => {
    await wf.reportProgress({ task_id: "F01-T01", agent_id: "agent-1", status: "TESTS_WRITTEN", current_action: "wrote validation tests" });
    await rejects(wf.recordTaskResult({ task_id: "F01-T01", agent_id: "agent-1", status: "COMPLETED", summary: "done", commands: [] }), "missing_evidence");
    await rejects(wf.recordTaskResult({ task_id: "F01-T01", agent_id: "agent-2", status: "FAILED", summary: "x" }), "not_owner");
    // attempt 1 fails with a deliberately failing test
    const f = await wf.recordTaskResult({ task_id: "F01-T01", agent_id: "agent-1", status: "FAILED", summary: "validation rejected valid titles", commands: [red("node --test test/validation.test.js")] });
    expect(f.recorded_status).toBe("FAILED");
    await rejects(wf.claimTask("F01-T01", "agent-1"), "not_ready");
    await wf.retryTask({ task_id: "F01-T01", reason: "length check was off by one", intended_change: ["fix boundary", "add regression test"] });
    const c2 = await wf.claimTask("F01-T01", "agent-1b");
    expect(c2.attempt).toBe("2 of 3");
    expect(c2.previous_attempt?.outcome).toBe("FAILED");
    expect(c2.retry_reason).toBe("length check was off by one");
    // retry incremented only this task's attempts
    expect(wf.store.requireState().tasks["F01-T02"].attempts.length).toBe(1);

    const sha1 = commitFile(wt, "test/validation.test.js", passingTest("validation"), "F01-T01 validation");
    const r1 = await wf.recordTaskResult({ task_id: "F01-T01", agent_id: "agent-1b", status: "COMPLETED", summary: "validation done", changed_files: ["test/validation.test.js"], tests_added: ["test/validation.test.js"], commands: [red("node --test"), green("node --test")], commit_sha: sha1 });
    expect(r1.recorded_status).toBe("COMPLETED");
    expect(r1.newly_ready_tasks).toEqual([]); // T03 still waits on T02

    const sha2 = commitFile(wt, "test/repository.test.js", passingTest("repo"), "F01-T02 repository");
    const r2 = await wf.recordTaskResult({ task_id: "F01-T02", agent_id: "agent-2", status: "COMPLETED", summary: "repo done", changed_files: ["test/repository.test.js"], tests_added: ["test/repository.test.js"], commands: [green("node --test")], commit_sha: sha2 });
    expect(r2.newly_ready_tasks).toEqual(["F01-T03"]);
    expect(r2.warnings[0]).toContain("red");

    const status = readFileSync(path.join(repo, ".featureflow", "status.md"), "utf8");
    expect(status).toContain("## Running now");
    expect(status).toMatch(/\| F01-T01 Task validation module \| implementation \| COMPLETED \| 2 of 3 \| #1 agent-1: ❌ FAILED — validation rejected valid titles<br>#2 agent-1b: ✅ COMPLETED \(retry: length check was off by one\) \|/);
    expect(status).toMatch(/\| F01 Create and list own tasks \| IN_PROGRESS \| 2\/3 \| 3 \| 1 \|/);

    const h = wf.getTaskHistory("F01-T01");
    expect(h.attempt_summary.map((a) => a.outcome)).toEqual(["FAILED", "COMPLETED"]);
  });

  it("blocks a task at its attempt limit and only raises it with user authorisation", async () => {
    await wf.createTaskWorkspace("F01-T03");
    for (let i = 1; i <= 3; i++) {
      await wf.claimTask("F01-T03", "agent-3");
      const r = await wf.recordTaskResult({ task_id: "F01-T03", agent_id: "agent-3", status: "FAILED", summary: `api test failure ${i}`, commands: [red("node --test")] });
      if (i < 3) {
        expect(r.recorded_status).toBe("FAILED");
        await wf.retryTask({ task_id: "F01-T03", reason: `retry ${i}`, intended_change: [] });
      } else expect(r.recorded_status).toBe("BLOCKED");
    }
    await rejects(wf.retryTask({ task_id: "F01-T03", reason: "again", intended_change: [] }), "attempt_limit");
    await rejects(wf.retryTask({ task_id: "F01-T03", reason: "again", intended_change: [], raise_max_attempts_to: 4 }), "needs_user");
    await wf.retryTask({ task_id: "F01-T03", reason: "user approved one more try", intended_change: ["fix route"], raise_max_attempts_to: 4, user_authorised: true });
    const c = await wf.claimTask("F01-T03", "agent-3");
    expect(c.attempt).toBe("4 of 4");
    const taskWt = wf.store.requireState().tasks["F01-T03"].workspace!.path;
    const sha = commitFile(taskWt, "test/api.test.js", passingTest("api"), "F01-T03 api");
    await wf.recordTaskResult({ task_id: "F01-T03", agent_id: "agent-3", status: "COMPLETED", summary: "api done", changed_files: ["test/api.test.js"], tests_added: ["test/api.test.js"], commands: [red("node --test"), green("node --test")], commit_sha: sha });
  });

  it("refuses approval before integration/gates/acceptance, then runs gates", async () => {
    const req0 = await wf.requestFeatureApproval("F01");
    expect(req0.requested).toBe(false);
    expect(req0.failing!.map((c) => c.gate)).toEqual(expect.arrayContaining(["integration_complete", "quality_gates", "security_review", "user_acceptance"]));
    await wf.integrateTask("F01-T03");
    expect(existsSync(path.join(wt, "test/api.test.js"))).toBe(true);
    const q = await wf.runQualityGates("F01");
    expect(q.passed).toBe(true);
    expect(q.results[0].output_excerpt).toMatch(/pass 3/);
    const s = await wf.runSecurityReview("F01");
    expect(s.tools_run.find((t) => t.tool === "semgrep")!.ran).toBe(false);
    expect(s.tools_run.find((t) => t.tool === "builtin-secret-patterns")!.ran).toBe(true);
    await rejects(wf.completeSecurityReview("F01", { reviewer: "claude", summary: "x", checklist: [] }), "checklist_incomplete");
    const fnd = await wf.recordFinding("F01", { severity: "high", category: "access-control", location: "src/app.js", description: "missing owner check", evidence: "manual read", remediation: "filter by owner" });
    await wf.completeSecurityReview("F01", { reviewer: "claude", summary: "reviewed", checklist: s.checklist.map((c) => ({ id: c.id, result: "pass" as const, notes: "checked" })) });
    await wf.recordFeatureAcceptance("F01", "demo-user", "Looks right");
    const req1 = await wf.requestFeatureApproval("F01");
    expect(req1.failing!.map((c) => c.gate)).toEqual(["no_open_high_findings"]);
    await rejects(wf.updateFinding("F01", { finding_id: fnd.id, status: "resolved" }), "needs_verification");
    await wf.updateFinding("F01", { finding_id: fnd.id, status: "resolved", verification: "api test asserts other users' tasks are hidden" });
  });

  it("binds approval to the exact SHA, refuses merge before approval and after a SHA change", async () => {
    const head = git(repo, "rev-parse", "feature/F01-create-and-list-own-tasks");
    const before = await wf.mergeApprovedFeature("F01", head);
    expect(before.merged).toBe(false);
    const req = await wf.requestFeatureApproval("F01");
    expect(req.requested).toBe(true);
    expect(req.exact_sha_requiring_approval).toBe(head);
    const notYet = await wf.mergeApprovedFeature("F01", head);
    expect(notYet.merged).toBe(false);
    expect((notYet as { failing: { gate: string }[] }).failing.map((c) => c.gate)).toContain("approval_recorded");
    await rejects(wf.recordFeatureApproval({ feature_id: "F01", sha: "0".repeat(40), decision: "approved", approver: "demo-user" }), "sha_mismatch");
    await wf.recordFeatureApproval({ feature_id: "F01", sha: head, decision: "approved", approver: "demo-user" });

    // code changes after approval → merge refused, approval invalidated
    const moved = commitFile(wt, "NOTES.md", "late change\n", "late change");
    const refused = await wf.mergeApprovedFeature("F01", head);
    expect(refused.merged).toBe(false);
    expect((refused as { failing: { gate: string }[] }).failing.map((c) => c.gate)).toEqual(expect.arrayContaining(["feature_head_unchanged", "quality_gates", "security_review"]));
    expect(wf.store.requireState().features.F01.approvals.at(-1)!.status).toBe("INVALIDATED");
    expect(git(repo, "rev-parse", "develop")).toBe(git(repo, "rev-parse", "main"));

    // redo gates at the new SHA, re-approve, merge
    await wf.runQualityGates("F01");
    const s = await wf.runSecurityReview("F01");
    await wf.completeSecurityReview("F01", { reviewer: "claude", summary: "re-reviewed", checklist: s.checklist.map((c) => ({ id: c.id, result: "pass" as const, notes: "checked" })) });
    await wf.requestFeatureApproval("F01");
    await wf.recordFeatureApproval({ feature_id: "F01", sha: moved, decision: "approved", approver: "demo-user" });
    const developBefore = git(repo, "rev-parse", "develop");
    const m = await wf.mergeApprovedFeature("F01", moved);
    expect(m.merged).toBe(true);
    const mergeSha = (m as { merge_sha: string }).merge_sha;
    expect(git(repo, "rev-parse", "develop")).toBe(mergeSha);
    expect(git(repo, "rev-list", "--parents", "-n", "1", mergeSha).split(" ").slice(1)).toEqual([developBefore, moved]);
    expect(git(repo, "rev-parse", "main")).toBe(developBefore); // main untouched
    expect(existsSync(path.join(repo, ".featureflow", "reports", "F01-report.md"))).toBe(true);
  });

  it("reconstructs status from persisted state after a restart (new server instance)", async () => {
    const wf2 = await Workflow.open(repo);
    const st = await wf2.getStatus();
    expect(st.features[0].status).toBe("MERGED");
    expect(st.features[0].merge?.merge_sha).toBe(git(repo, "rev-parse", "develop"));
    expect(st.active_feature).toBeUndefined();
    const live = await wf2.getLiveActivity(0, 500);
    expect(live.events.some((e) => e.type === "merge_refused")).toBe(true);
    expect(live.events.some((e) => e.type === "attempt_failed" && e.attempt === 1)).toBe(true);
    const seqs = live.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // status reads are read-only
    const before = readFileSync(wf2.store.statePath, "utf8");
    await wf2.getStatus();
    await wf2.getLiveActivity();
    expect(readFileSync(wf2.store.statePath, "utf8")).toBe(before);
  });

  it("feedback loop: change request invalidates acceptance, adds tasks with stable IDs", async () => {
    await wf.getFeatureBriefing("F02");
    await wf.createFeatureWorkspace("F02");
    const fb = await wf.recordUserFeedback({ feature_id: "F02", feedback: "Also allow renaming a task", classification: "change_request", decision: "add rename task F02-T03", plan_changes: ["add F02-T03"] });
    expect(fb.entry.id).toBe("FB-001");
    const plan = wf.store.readPlan()!;
    const f2 = JSON.parse(JSON.stringify(plan.features[1]));
    f2.tasks.push({ id: "F02-T03", title: "Rename task", description: "PATCH title", depends_on: ["F02-T01"], acceptance_criteria: ["owner can rename"], test_instructions: "node --test" });
    const u = await wf.updateFeaturePlan("F02", f2, "add rename per FB-001");
    expect(u.added_tasks).toEqual(["F02-T03"]);
    const bad = JSON.parse(JSON.stringify(f2));
    bad.tasks[2].depends_on = ["F02-T03"];
    await rejects(wf.updateFeaturePlan("F02", bad, "bad"), "plan_invalid");
    expect(readFileSync(path.join(repo, ".featureflow", "feedback.md"), "utf8")).toContain("Also allow renaming a task");
    expect(wf.validateStoredPlan().valid).toBe(true);
  });

  it("detects plan.md / plan.json disagreement", async () => {
    await wf.pauseWorkflow("inspect plan");
    const md = path.join(repo, ".featureflow", "plan.md");
    writeFileSync(md, readFileSync(md, "utf8").replace("| F02-T03 |", "| F02-TXX |"));
    const v = wf.validateStoredPlan();
    expect(v.valid).toBe(false);
    expect(v.reconciliation.join(" ")).toContain("F02-T03");
    await rejects(wf.resumeWorkflow(), "resume_blocked");
    await rejects(wf.claimTask("F02-T01", "agent-x"), "plan_out_of_sync");
    wf.renderArtifacts();
    expect(wf.validateStoredPlan().valid).toBe(true);
    expect((await wf.resumeWorkflow()).workflow_status).toBe("RUNNING");
  });
});
