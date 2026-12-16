import { taskCounts } from "../domain/dag-scheduler.js";
import { latestApproval, latestQualityRun, blockingFindings } from "../domain/merge-guard.js";
import type { FeatureflowState, FeedbackEntry, Plan, PlanFeature } from "../domain/types.js";

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const list = (items: string[], empty = "_None recorded._") => (items.length ? items.map((i) => `- ${i}`).join("\n") : empty);
const titleCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");

/** Machine-checkable marker so plan.md can be reconciled against plan.json. */
export function planMarker(plan: Plan): string {
  return `<!-- featureflow:plan_id=${plan.plan_id} version=${plan.version} -->`;
}

export function renderPlanMd(plan: Plan, state: FeatureflowState, feedback: FeedbackEntry[]): string {
  const out: string[] = [];
  const allTasks = Object.values(state.tasks);
  const c = taskCounts(allTasks);
  out.push(planMarker(plan));
  out.push(`# ${plan.project.name} — FeatureFlow plan`);
  out.push(
    `> Generated from \`.featureflow/plan.json\` (source of truth). Do not edit by hand; use the FeatureFlow MCP tools.\n` +
      `> Plan version ${plan.version} · updated ${plan.updated_at} · project status **${state.project_status}** · workflow **${state.workflow_status}**`,
  );
  out.push(`## 1. Problem statement\n\n${state.original_problem_statement ?? plan.project.problem_statement}`);
  if (plan.project.summary) out.push(`**Summary:** ${plan.project.summary}`);
  out.push(`## 2. Goals and non-goals\n\n**Goals**\n\n${list(plan.project.goals)}\n\n**Non-goals**\n\n${list(plan.project.non_goals)}`);
  out.push(`## 3. Architecture and key decisions\n\n${plan.project.architecture || "_Not specified._"}\n\n${list(plan.project.key_decisions, "")}`);

  out.push(`## 4. Feature index\n\n| Feature | Title | Status | Tasks done |\n|---|---|---|---|`);
  for (const f of plan.features) {
    const fs = state.features[f.id];
    const done = f.tasks.filter((t) => state.tasks[t.id]?.status === "COMPLETED").length;
    const active = state.active_feature_id === f.id ? " (active)" : "";
    out[out.length - 1] += `\n| ${f.id} | ${esc(f.title)} | ${fs?.status ?? "PLANNED"}${active} | ${done}/${f.tasks.length} |`;
  }

  out.push(`## 5. Features`);
  for (const f of plan.features) out.push(renderFeatureSection(f, state, feedback));

  out.push(
    `## 6. Overall progress and risks\n\n` +
      `Task completion: ${c.completed}/${c.total} tasks completed (${c.total ? Math.round((c.completed / c.total) * 100) : 0}% of tasks — a task count, not an effort estimate).\n\n` +
      `Running: ${c.running} · Ready: ${c.ready} · Pending: ${c.pending} · Failed: ${c.failed} · Blocked: ${c.blocked}\n\n**Risks**\n\n${list(plan.risks)}`,
  );
  out.push(`## 7. Plan change log\n\n${plan.change_log.map((ch) => `- v${ch.version} (${ch.at}): ${ch.summary}`).join("\n")}`);
  return out.join("\n\n") + "\n";
}

function renderFeatureSection(f: PlanFeature, state: FeatureflowState, feedback: FeedbackEntry[]): string {
  const fs = state.features[f.id];
  const o: string[] = [];
  o.push(`### ${f.id} — ${f.title}\n\n**Status:** ${fs?.status ?? "PLANNED"}${fs?.branch ? ` · branch \`${fs.branch}\`` : ""}`);
  o.push(`${f.description}${f.user_value ? `\n\n**User value:** ${f.user_value}` : ""}`);
  o.push(`**In scope**\n\n${list(f.scope.included)}\n\n**Out of scope**\n\n${list(f.scope.excluded)}`);
  o.push(`**Acceptance criteria**\n\n${f.acceptance_criteria.map((a, i) => `${i + 1}. ${a}`).join("\n")}`);
  o.push(`**Contracts and assumptions**\n\n${list([...f.contracts, ...f.assumptions.map((a) => `Assumption: ${a}`)])}`);
  o.push(`**Security considerations**\n\n${list(f.security_considerations)}`);
  let table = `**Tasks**\n\n| Task ID | Task | Depends on | Status | Agent | Attempt |\n|---|---|---|---|---|---|`;
  for (const t of f.tasks) {
    const ts = state.tasks[t.id];
    const attempt = ts && ts.attempts.length ? `${ts.attempts.length} of ${ts.max_attempts}` : "—";
    table += `\n| ${t.id} | ${esc(t.title)} | ${t.depends_on.join(", ") || "—"} | ${titleCase(ts?.status ?? "PENDING")} | ${ts?.agent_id ?? "—"} | ${attempt} |`;
  }
  o.push(table);
  o.push(`**Test strategy:** ${f.test_strategy || "_not specified_"}${f.test_commands.length ? `\n\nTest commands: ${f.test_commands.map((c) => `\`${c}\``).join(", ")}` : ""}`);
  const fb = feedback.filter((e) => e.feature_id === f.id);
  o.push(`**Feedback history**\n\n${list(fb.map((e) => `${e.at} · ${e.classification}: ${e.decision}`))}`);
  if (fs) {
    const acc = fs.acceptance;
    const appr = latestApproval(fs.approvals);
    o.push(
      `**Acceptance and merge**\n\n` +
        `- User acceptance: ${acc ? `${acc.valid ? "accepted" : "invalidated"} by ${acc.accepted_by} at ${acc.at} (HEAD ${acc.head_sha.slice(0, 10)})` : "not yet"}\n` +
        `- Merge approval: ${appr ? `${appr.status} for ${appr.sha}${appr.approver ? ` by ${appr.approver}` : ""}` : "not requested"}\n` +
        `- Merge: ${fs.merge ? `merged as ${fs.merge.merge_sha} at ${fs.merge.at}` : "not merged"}`,
    );
  }
  return o.join("\n\n");
}

export function renderFeedbackMd(entries: FeedbackEntry[]): string {
  const out = [`# Feedback and decision log`, `> Append-only history of user feedback and the resulting decisions. Source: \`.featureflow/feedback.json\`.`];
  if (!entries.length) out.push("_No feedback recorded yet._");
  for (const e of entries) {
    out.push(
      `## ${e.id} — ${e.feature_id} — ${e.classification}\n\n` +
        `- **When:** ${e.at}\n- **Feedback:** ${e.feedback}\n- **Decision:** ${e.decision}\n` +
        `- **Plan changes:** ${e.plan_changes.length ? e.plan_changes.join("; ") : "none"}`,
    );
  }
  return out.join("\n\n") + "\n";
}

export function renderFeatureReport(plan: Plan, state: FeatureflowState, featureId: string, feedback: FeedbackEntry[], diffSummary?: string): string {
  const f = plan.features.find((x) => x.id === featureId)!;
  const fs = state.features[featureId];
  const o: string[] = [`# ${f.id} — ${f.title}: feature report`, `> Generated ${new Date().toISOString()} from FeatureFlow state. Status: **${fs?.status}**`];
  o.push(`## Summary\n\n${f.description}\n\nBranch: \`${fs?.branch ?? "—"}\` · base \`${fs?.base_sha?.slice(0, 10) ?? "—"}\`${diffSummary ? `\n\nDiff: ${diffSummary}` : ""}`);
  o.push(`## Acceptance criteria\n\n${f.acceptance_criteria.map((a, i) => `${i + 1}. ${a}`).join("\n")}`);
  let t = `## Tasks and evidence\n\n| Task | Status | Agent | Attempts | Commit | Tests (final) |\n|---|---|---|---|---|---|`;
  for (const pt of f.tasks) {
    const ts = state.tasks[pt.id];
    const last = ts?.attempts[ts.attempts.length - 1];
    const finalTests = last?.result?.commands.filter((c) => c.phase === "green").map((c) => `\`${esc(c.command)}\` → ${c.exit_code}`).join("<br>") ?? "—";
    t += `\n| ${pt.id} ${esc(pt.title)} | ${ts?.status} | ${ts?.agent_id ?? "—"} | ${ts?.attempts.length ?? 0}/${ts?.max_attempts ?? "—"} | ${last?.result?.commit_sha?.slice(0, 10) ?? "—"} | ${finalTests || "—"} |`;
  }
  o.push(t);
  const failed = f.tasks.flatMap((pt) => (state.tasks[pt.id]?.attempts ?? []).filter((a) => a.outcome && a.outcome !== "COMPLETED").map((a) => `${pt.id} attempt ${a.attempt}: ${a.outcome} — ${a.last_error ?? a.result?.summary ?? ""}`));
  o.push(`### Failed / retried attempts\n\n${list(failed)}`);
  const q = fs ? latestQualityRun(fs.quality_runs) : undefined;
  o.push(
    `## Quality gates\n\n` +
      (q
        ? `Profile \`${q.profile}\` at \`${q.head_sha.slice(0, 10)}\` — **${q.passed ? "PASSED" : "FAILED"}** (${q.finished_at})\n\n| Command | Exit | Duration | Result |\n|---|---|---|---|\n` +
          q.results.map((r) => `| \`${esc(r.argv.join(" "))}\` | ${r.exit_code}${r.timed_out ? " (timeout)" : ""} | ${r.duration_ms}ms | ${r.passed ? "pass" : "FAIL"} |`).join("\n")
        : "_No quality run recorded._"),
  );
  const sec = fs?.security;
  o.push(
    `## Security review\n\n` +
      (sec
        ? `Review at \`${sec.head_sha.slice(0, 10)}\` — status **${sec.status}**\n\n**Automated checks actually run**\n\n${list(sec.tools.map((x) => `${x.tool}: ${x.ran ? "ran" : "NOT run"} — ${x.summary}`))}\n\n` +
          `**Manual checklist**\n\n| ID | Area | Result | Notes |\n|---|---|---|---|\n${sec.checklist.map((c) => `| ${c.id} | ${esc(c.area)} | ${c.result ?? "pending"} | ${esc(c.notes ?? "")} |`).join("\n")}\n\n` +
          (sec.manual_review ? `Manual review by ${sec.manual_review.reviewer} at ${sec.manual_review.completed_at}: ${sec.manual_review.summary}` : "_Manual review not completed._")
        : "_No security review recorded._"),
  );
  const findings = fs?.findings ?? [];
  o.push(
    `### Findings\n\n` +
      (findings.length
        ? `| ID | Severity | Category | Location | Status | Source |\n|---|---|---|---|---|---|\n${findings.map((x) => `| ${x.id} | ${x.severity} | ${esc(x.category)} | ${esc(x.location)} | ${x.status} | ${x.source} |`).join("\n")}`
        : "_No findings recorded._") +
      `\n\nOpen critical/high findings: ${fs ? blockingFindings(fs.findings).length : 0}`,
  );
  o.push(`## Feedback\n\n${list(feedback.filter((e) => e.feature_id === featureId).map((e) => `${e.at} · ${e.classification}: ${e.feedback} → ${e.decision}`))}`);
  const appr = fs ? latestApproval(fs.approvals) : undefined;
  o.push(
    `## Acceptance, approval and merge\n\n- Acceptance: ${fs?.acceptance ? `${fs.acceptance.valid ? "valid" : "invalidated"} — ${fs.acceptance.accepted_by}: "${fs.acceptance.statement}"` : "not recorded"}\n` +
      `- Approval: ${appr ? `${appr.status} for \`${appr.sha}\`${appr.approver ? ` by ${appr.approver}` : ""}${appr.invalidated_reason ? ` (invalidated: ${appr.invalidated_reason})` : ""}` : "not requested"}\n` +
      `- Merge: ${fs?.merge ? `\`${fs.merge.merge_sha}\` into develop at ${fs.merge.at} via ${fs.merge.method}` : "not merged"}`,
  );
  return o.join("\n\n") + "\n";
}
