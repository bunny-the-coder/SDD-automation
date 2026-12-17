import { taskCounts } from "../domain/dag-scheduler.js";
import { latestApproval, latestQualityRun, blockingFindings } from "../domain/merge-guard.js";
import type { FeatureflowEvent, FeatureflowState, FeedbackEntry, Plan, PlanFeature } from "../domain/types.js";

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
          q.results.map((r) => `| \`${esc(r.argv.join(" "))}\`${r.kind === "e2e" ? " (e2e)" : ""} | ${r.exit_code}${r.timed_out ? " (timeout)" : ""} | ${r.duration_ms}ms | ${r.passed ? "pass" : "FAIL"} |`).join("\n") +
          `\n\n- **E2E tests:** ${q.e2e?.ran ? (q.e2e.passed ? `passed (${q.e2e.ran} command(s))` : "FAILED") : "none ran"}` +
          `\n- **Coverage:** ${q.coverage ? `${q.coverage.detail}${q.coverage.thresholds.lines !== undefined ? ` (min lines ${q.coverage.thresholds.lines}%)` : ""}` : "not measured"}` +
          (q.policy_failures?.length ? `\n- **Policy failures:** ${q.policy_failures.join("; ")}` : "")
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

const ICON: Record<string, string> = { COMPLETED: "✅", FAILED: "❌", BLOCKED: "⛔", CANCELLED: "🚫" };

/**
 * Live status view (.featureflow/status.md): what is running now, how many loops (attempts,
 * retries, feedback rounds, gate runs) each task and feature went through, and what needs the user.
 * Regenerated after every state change.
 */
export function renderStatusMd(plan: Plan | undefined, state: FeatureflowState, feedback: FeedbackEntry[], events: FeatureflowEvent[]): string {
  const o: string[] = [];
  const all = Object.values(state.tasks);
  const c = taskCounts(all);
  const fid = state.active_feature_id;
  const fdef = fid ? plan?.features.find((f) => f.id === fid) : undefined;
  const fs = fid ? state.features[fid] : undefined;
  const title = (id: string) => plan?.features.flatMap((f) => f.tasks).find((t) => t.id === id)?.title ?? "";

  o.push(`# Live status — ${state.project_name}`);
  o.push(`> Auto-generated by FeatureFlow after every change. Last change: ${state.updated_at} · event #${state.last_event_seq}. Do not edit.`);
  o.push(
    `| | |\n|---|---|\n` +
      `| Workflow | **${state.workflow_status}**${state.workflow_reason ? ` (${esc(state.workflow_reason)})` : ""} |\n` +
      `| Project | ${state.project_status}${plan ? ` · plan v${plan.version}` : ""} |\n` +
      `| Active feature | ${fid ? `**${fid} — ${esc(fdef?.title ?? "")}** (${fs?.status})` : "none"} |\n` +
      `| Phase | ${fs?.phase ?? "—"} |\n` +
      `| Task completion | ${c.completed}/${c.total} tasks (running ${c.running}, ready ${c.ready}, pending ${c.pending}, failed ${c.failed}, blocked ${c.blocked}) |`,
  );

  const running = all.filter((t) => ["CLAIMED", "TESTS_WRITTEN", "IMPLEMENTING", "TESTING"].includes(t.status));
  o.push(`## Running now`);
  o.push(
    running.length
      ? `| Task | Title | Agent | Status | Attempt | Current action | Since |\n|---|---|---|---|---|---|---|\n` +
          running
            .map((t) => `| ${t.id} | ${esc(title(t.id))} | ${t.agent_id ?? "—"} | ${t.status} | ${t.attempts.length} of ${t.max_attempts} | ${esc(t.current_action ?? "not reported")} | ${t.attempts.at(-1)?.started_at ?? "—"} |`)
            .join("\n")
      : "_Nothing is running._",
  );

  const attention: string[] = [];
  for (const t of all) if (t.status === "BLOCKED" || t.status === "FAILED") attention.push(`${t.id} is ${t.status}: ${t.blocked_reason ?? t.attempts.at(-1)?.last_error ?? "see history"}`);
  for (const f of Object.values(state.features)) {
    const a = latestApproval(f.approvals);
    if (a?.status === "PENDING") attention.push(`${f.id}: merge approval pending for \`${a.sha}\``);
  }
  if (state.workflow_status === "PAUSED") attention.push("Workflow is paused");
  o.push(`## Needs your attention\n\n${attention.length ? attention.map((x) => `- ${esc(x)}`).join("\n") : "_Nothing right now._"}`);

  o.push(`## Loops per feature`);
  let ft = `| Feature | Status | Tasks done | Task attempts | Retries | Feedback rounds | Quality runs | Security reviews | Approval requests | E2E (latest) | Coverage (latest) |\n|---|---|---|---|---|---|---|---|---|---|---|`;
  for (const f of plan?.features ?? []) {
    const st = state.features[f.id];
    const ts = f.tasks.map((t) => state.tasks[t.id]).filter(Boolean);
    const attempts = ts.reduce((n, t) => n + t.attempts.length, 0);
    const retries = ts.reduce((n, t) => n + Math.max(0, t.attempts.length - 1), 0);
    const fb = feedback.filter((e) => e.feature_id === f.id);
    const changes = fb.filter((e) => e.classification === "change_request" || e.classification === "bug").length;
    const q = st?.quality_runs ?? [];
    const qp = q.filter((r) => r.passed).length;
    const sec = events.filter((e) => e.feature_id === f.id && e.type === "security_review_completed").length;
    const last = q.at(-1);
    ft += `\n| ${f.id} ${esc(f.title)} | ${st?.status ?? "PLANNED"} | ${ts.filter((t) => t.status === "COMPLETED").length}/${f.tasks.length} | ${attempts} | ${retries} | ${fb.length}${changes ? ` (${changes} change/bug)` : ""} | ${q.length}${q.length ? ` (${qp} passed, ${q.length - qp} failed)` : ""} | ${sec} | ${st?.approvals.length ?? 0} | ${last ? (last.e2e?.ran ? (last.e2e.passed ? "passed" : "FAILED") : "none ran") : "—"} | ${last?.coverage ? esc(last.coverage.detail) : last ? "not measured" : "—"} |`;
  }
  o.push(ft);

  o.push(`## Loops per task`);
  const started = (plan?.features ?? []).filter((f) => f.id === fid || f.tasks.some((t) => (state.tasks[t.id]?.attempts.length ?? 0) > 0));
  if (!started.length) o.push("_No task has started yet._");
  for (const f of started) {
    let t = `### ${f.id} — ${esc(f.title)}\n\n| Task | Kind | Status | Attempts | History (one entry per loop) |\n|---|---|---|---|---|`;
    for (const pt of f.tasks) {
      const ts = state.tasks[pt.id];
      if (!ts) continue;
      const hist = ts.attempts.length
        ? ts.attempts
            .map((a) => `#${a.attempt} ${a.agent_id}: ${a.outcome ? `${ICON[a.outcome] ?? ""} ${a.outcome}` : "⏳ running"}${a.retry_reason ? ` (retry: ${esc(a.retry_reason)})` : ""}${a.outcome && a.outcome !== "COMPLETED" && a.last_error ? ` — ${esc(a.last_error.slice(0, 120))}` : ""}`)
            .join("<br>")
        : ts.pending_retry
          ? `next attempt scheduled: ${esc(ts.pending_retry.reason)}`
          : "—";
      t += `\n| ${pt.id} ${esc(pt.title)} | ${pt.kind ?? "implementation"} | ${ts.status} | ${ts.attempts.length} of ${ts.max_attempts} | ${hist} |`;
    }
    o.push(t);
  }

  o.push(`## Recent activity\n\n${events.slice(-15).reverse().map((e) => `- \`#${e.seq}\` ${e.at.slice(11, 19)} **${e.type}**${e.task_id ? ` ${e.task_id}` : e.feature_id ? ` ${e.feature_id}` : ""}: ${esc(e.message.slice(0, 160))}`).join("\n") || "_No events yet._"}`);
  return o.join("\n\n") + "\n";
}
