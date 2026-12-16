# FeatureFlow MCP

A reusable MCP server (TypeScript, official MCP SDK, stdio) that turns a problem statement into a
dependency-aware development plan, coordinates Claude Code agents through test-first implementation,
validates quality and security, and gates feature merges behind explicit, SHA-bound human approval.

FeatureFlow does **not** spawn agents. Claude Code spawns subagents, and FeatureFlow coordinates them
(claims, attempts, evidence, readiness) and enforces every gate on the server.

## Install and build

```bash
cd featureflow-mcp
npm install
npm run build        # → dist/src/index.js
npm test             # vitest: unit + end-to-end workflow on disposable git repos + MCP stdio test
```

Requires Node ≥ 20 and Git ≥ 2.38 (uses `git merge-tree --write-tree`). Optional: `semgrep`, `ollama`.

## Connect to Claude Code

The repository root already has `.mcp.json`:

```json
{ "mcpServers": { "featureflow": { "type": "stdio", "command": "node", "args": ["featureflow-mcp/dist/src/index.js"] } } }
```

Start `claude` in the repository root and approve the `featureflow` project server when prompted
(or check it with `claude mcp list`). The server is confined to the Git repository containing
`FEATUREFLOW_PROJECT_ROOT`, which defaults to the working directory.

Without Claude Code you can call tools over real MCP stdio:

```bash
node featureflow-mcp/dist/scripts/ff-call.js --list
node featureflow-mcp/dist/scripts/ff-call.js sdd_health '{}'
```

### Optional local AI (Ollama)

```bash
export AI_PROVIDER=ollama OLLAMA_MODEL=llama3-groq-tool-use:8b   # any installed model
# OLLAMA_BASE_URL defaults to http://localhost:11434, OLLAMA_TIMEOUT_MS to 60000
```

`ai_get_provider_status` reports reachability and the model. `ai_classify_feedback` returns a
schema-validated suggestion and never changes workflow state. With `AI_PROVIDER` unset, everything else
works the same.

## State and artefacts (`.featureflow/` in the managed repository)

| File | Purpose |
|---|---|
| `plan.json` | Structured plan, the source of truth for scheduling |
| `plan.md` | Human-readable plan (features, task tables, status, feedback, merge), regenerated on every change |
| `feedback.md` / `feedback.json` | Append-only feedback and decision log |
| `state.json` | Execution state: tasks, attempts, evidence, gates, approvals, merges. Written atomically under a lock |
| `events.jsonl` | Append-only audit events with sequence numbers |
| `reports/Fxx-report.md` | Per-feature report: tasks, attempts, tests, security, acceptance, approval, merge |
| `config.json` | Allowlisted quality command profiles, attempt limit and security tool settings |
| `worktrees/` | Feature and task worktrees (excluded locally via `.git/info/exclude`) |

## Tools

| Group | Tools |
|---|---|
| Project/plan | `sdd_health`, `sdd_init_project`, `sdd_save_plan`, `sdd_validate_plan`, `sdd_approve_plan`, `sdd_get_status`*, `sdd_get_live_activity`* |
| Feature | `sdd_get_feature_briefing`, `git_create_feature_workspace`, `git_feature_diff`* |
| Tasks | `sdd_get_ready_tasks`*, `sdd_claim_task`, `sdd_report_progress`, `sdd_record_task_result`, `sdd_retry_task`, `sdd_stop_task`, `sdd_get_task_history`*, `git_create_task_workspace`, `git_integrate_task` |
| Control | `sdd_pause_workflow`, `sdd_resume_workflow` |
| Quality/security | `quality_run_feature_gates`, `security_run_feature_review`, `security_record_finding`, `security_update_finding`, `security_complete_review` |
| Human in the loop | `sdd_record_user_feedback`, `sdd_update_feature_plan`, `sdd_get_feedback_history`*, `sdd_record_feature_acceptance`, `sdd_request_feature_approval`, `sdd_record_feature_approval`, `git_merge_approved_feature` |
| AI (optional) | `ai_get_provider_status`*, `ai_classify_feedback` |

\* read-only. Resources: `featureflow://project/plan`, `featureflow://project/state`.

## Enforced rules (server-side)

- **Plan:** schema, duplicate IDs, unknown, self and cross-feature dependencies, cycles (Kahn), missing
  acceptance criteria and feature order are checked. Invalid plans are never saved. The original problem
  statement cannot be overwritten.
- **Scheduling:** one active feature at a time, merged in plan order. It starts only after plan approval
  and a briefing. A task is ready as soon as *its own* dependencies are COMPLETED. Claims are atomic and
  duplicate claims are rejected. Pausing blocks claims. Scheduling stops if `plan.md`, `plan.json` and
  `state.json` disagree.
- **Attempts:** tracked per task (default limit 3). Failures are kept with their evidence and retry
  reason. When the limit is reached the task becomes BLOCKED, and the limit can only be raised with
  `user_authorised: true`.
- **Evidence:** COMPLETED requires `tests_added`, `changed_files`, a final `green` test command with exit
  code 0, and a commit SHA that exists on the workspace branch.
- **Git:** argument arrays only (no shell) and timeouts. Branches use the `feature/` and `task/` prefixes,
  worktrees go under `.featureflow/worktrees`, and paths outside the repository are refused. Task
  branches merge only into feature branches. Conflicts abort and are reported. Nothing is ever pushed.
- **Quality:** only allowlisted executables from `config.json`, with no shell and per-command timeouts.
  Runs against a clean worktree and is bound to the HEAD SHA. At least one test command must run.
- **Security:** reports exactly which tools ran (semgrep, npm audit, regex secret patterns) and which did
  not. The OWASP checklist must be completed with notes for every item. Open critical or high findings
  block approval; accepting a risk needs a rationale and the name of the accepting user.
- **Approval and merge:** approval requires every gate to pass at the current HEAD plus explicit user
  acceptance. Approval is bound to the exact feature SHA and to the develop SHA. Any code change, feedback
  or develop move invalidates it. The merge re-checks everything, creates a merge commit, and verifies
  its parents before recording it.

## Demo script

See `../CLAUDE.md` for the full lifecycle. In Claude Code, from the repository root:

> Use FeatureFlow. Problem: *Build a simple task management API. Users can create tasks, list their
> tasks, update task status and delete their own tasks. Include input validation, tests and appropriate
> access control.* Create the plan, show it to me, and after I approve, brief me on F01.

`examples/sample-plan.json` is a ready-made plan for that problem.

## Known limitations

See `../BUILD_STATUS.md`.
