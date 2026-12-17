# SDD-automation — working rules for Claude Code

This repository contains **FeatureFlow MCP** (`featureflow-mcp/`), an MCP server that enforces a
Spec-Driven Development workflow. When the `featureflow` MCP tools are available, drive all SDD work
through them. The server enforces state; these rules describe how Claude should behave around it.

## Roles
- Claude Code: understand requirements, write the plan, brief the user, spawn subagents, implement, explain.
- FeatureFlow MCP: plan validation, DAG readiness, claims, attempts, evidence, gates, approval, merge guard.
- Ollama (optional, `ai_*` tools): suggestions only. Never let it decide scheduling, approvals or merges.

## Lifecycle (never skip a step)
1. `sdd_init_project` (base branch `develop`; pass `create_base_branch_from: "main"` the first time).
2. Analyse the problem → `sdd_save_plan` (≥2 features, tasks with deps, acceptance criteria, tests, security,
   and one `kind: "e2e"` end-to-end test task per feature). Configure `.featureflow/config.json`: real test
   commands, `is_e2e` for the E2E command, a `coverage` block, and the `policy` (require_e2e, min_line_coverage)
   the user agrees to.
3. Show `.featureflow/plan.md` to the user → `sdd_approve_plan` only after they approve.
4. For the next feature: `sdd_get_feature_briefing` → present the briefing (purpose, scope/exclusions,
   acceptance criteria, tasks + purpose, dependencies/parallel waves, contracts, tests, security, risks).
   Capture corrections with `sdd_record_user_feedback` / `sdd_update_feature_plan`.
5. `git_create_feature_workspace` → loop: `sdd_get_ready_tasks` → spawn one subagent per ready task
   (in parallel when independent). Use `git_create_task_workspace` when tasks may touch the same files.
6. Each subagent: `sdd_claim_task` → TDD with `sdd_report_progress` at TESTS_WRITTEN / IMPLEMENTING /
   TESTING → commit → `sdd_record_task_result` with the exact commands, exit codes and output excerpts.
   On failure: report FAILED with evidence; the orchestrator decides `sdd_retry_task` (never loop forever;
   raising the attempt limit needs the user's explicit OK).
7. `git_integrate_task` for task branches → `quality_run_feature_gates` → `security_run_feature_review`
   → review the diff against the checklist, `security_record_finding` for issues →
   `security_complete_review`.
8. Demo the feature (run it, show behaviour, changed files, test and security results). Ask for feedback.
   Do not treat silence as approval. Record feedback; for changes/bugs update the plan, implement, rerun
   gates and demo again.
9. `sdd_record_feature_acceptance` only with the user's explicit words → `sdd_request_feature_approval`
   → show the exact SHA → `sdd_record_feature_approval` only after the user approves that SHA →
   `git_merge_approved_feature`.
10. Only after a verified merge, brief the user on the next feature.

## Honesty rules
- Never report a command, test, scan or agent activity that did not happen. Use `not reported` for unknowns.
- When asked for status, call `sdd_get_live_activity` and show its `display` text (it is read-only).
  `.featureflow/status.md` is the always-current file view (running tasks, loops per task/feature, E2E, coverage).
- Never push to a remote, force-push, or delete branches/worktrees unless the user asks.

## Subagent prompt template
> You are agent `<agent-id>` working on FeatureFlow task `<task-id>`. Call `sdd_claim_task` with your agent
> id, then follow the returned `tdd_contract` exactly in the returned workspace path. Stay inside the task's
> `file_scope`. Report progress with `sdd_report_progress` at each phase and obey any `directives`
> (stop/pause). Commit your work on the workspace branch, then call `sdd_record_task_result` with the real
> commands you ran (phase `red` for the failing-first run, `green` for the passing run), exit codes,
> changed files, tests added and the commit SHA. If you cannot finish, report FAILED or BLOCKED with the
> real error. Never weaken tests.
