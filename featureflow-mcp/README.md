# FeatureFlow MCP

FeatureFlow is an MCP server that runs a **Spec-Driven Development** workflow for Claude Code.
Claude turns a problem statement into a plan of features and tasks. FeatureFlow then enforces the
process on the server, so Claude cannot skip steps:

- The plan is validated: dependencies, cycles and acceptance criteria are checked.
- A task can be claimed only when its own dependencies are done, and each task has an attempt limit.
- Completing a task requires real test evidence and a real commit.
- Quality and security gates are tied to the exact commit SHA they ran against.
- A feature merges into `develop` only after the user explicitly approves that exact SHA.

Claude Code does the reasoning and coding and spawns subagents. FeatureFlow holds the state and
enforces the rules. It never spawns agents, runs arbitrary shell commands, or pushes to a remote.

---

## 1. Requirements

| | Version | Notes |
|---|---|---|
| Node.js | ≥ 22 | tested on 22 and 26 |
| Git | ≥ 2.38 | needs `git merge-tree --write-tree` |
| Claude Code | recent | the MCP client |
| semgrep | optional | used by the security review if installed; registry rules need network access |
| Anthropic API or Ollama | optional | AI suggestions; see [Optional: AI helper](#9-optional-ai-helper) |

## 2. Install and build (only to develop FeatureFlow)

You don't need this to *use* FeatureFlow (see section 3). It's only for changing the code.

```bash
cd featureflow-mcp
npm install
npm run build      # compiles to dist/; dist/ is not committed, so build after every checkout
npm test           # optional: unit, end-to-end workflow and MCP stdio tests
```

## 3. Add it to Claude Code (any repository)

FeatureFlow installs straight from GitHub. Nothing needs to be cloned or built: `npx` fetches it,
compiles it and caches it. The server always manages **the Git repository you start `claude` in**,
and keeps its files in that repository's `.featureflow/` folder.

### Option A: for yourself, in every repository

```bash
claude mcp add featureflow --scope user -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation
```

### Option B: for a whole team, in one repository

Commit this `.mcp.json` to the repository's root. Everyone who clones it gets the server. They type
`/mcp` (or start `claude`) and approve **featureflow** once.

```json
{
  "mcpServers": {
    "featureflow": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--allow-git=root", "github:bunny-the-coder/SDD-automation"]
    }
  }
}
```

The same entry can be added from the CLI. This writes `.mcp.json` for you:
`claude mcp add featureflow --scope project -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation`

### Check that it works

Run `claude mcp list`, which should show `featureflow … ✔ Connected`. Inside Claude Code, `/mcp`
shows the server and its tools. You can also ask Claude to "call sdd_health": its `repo_root` should
be the current repository.

### Notes

- **Why `--allow-git=root`:** npm 12 refuses packages fetched from Git unless you opt in. This flag
  allows only the FeatureFlow package itself. Older npm versions ignore the flag.
- **Pinning a version:** append a branch, tag or commit SHA, for example
  `github:bunny-the-coder/SDD-automation#v0.1.0`. Without one you get the default branch (`main`).
- **Updating:** npx caches the package. To pick up a newer `main`, pin a new tag or SHA, or clear the
  cache with `npm cache clean --force`.
- **First start is slow:** the first start takes a few seconds while npm downloads dependencies and
  compiles TypeScript. Later starts use the cache.
- **First run in a repository:** have Claude call `sdd_init_project` with
  `create_base_branch_from: "main"`, then set your real test command in `.featureflow/config.json`
  (see section 5).
- **Workflow rules:** copy `CLAUDE.md` from this repository into yours, or merge it into your own, so
  Claude follows the workflow rules there.

### Working on FeatureFlow itself (this repository)

This repository's own `.mcp.json` runs the local build (`node featureflow-mcp/dist/src/index.js`) so
changes can be tested before pushing. Run `npm install && npm run build` in `featureflow-mcp/` first,
then start `claude` here and approve the server.

> Running the server by hand (`npm start` or `node dist/src/index.js`) does not open anything. It is a
> stdio server: it prints one "ready" line and waits for an MCP client. Press Ctrl+C to stop it.

## 4. Start a project: `/sdd <description>`

Once the server is added, start a project from any repository with a slash command:

| Command | Available | What it does |
|---|---|---|
| `/mcp__featureflow__sdd <description>` | everywhere FeatureFlow is installed (built into the server) | Starts the whole workflow: initialise → plan → your approval → feature briefing → … |
| `/mcp__featureflow__sdd_continue` | same | Picks up where you left off (reads the status, then does the next step) |
| `/mcp__featureflow__sdd_status` | same | Shows the live status, read-only |
| `/sdd <description>` | after a one-time install (below) | Short alias for `/mcp__featureflow__sdd` |

Example:

```
/sdd Build an expense-splitting app for friends: groups, shared expenses, balances, a SQLite database, a REST API and a web UI.
```

To install the short `/sdd` command for yourself (it works in every repository):

```bash
npx -y --allow-git=root github:bunny-the-coder/SDD-automation install-commands
```

Restart `claude` after adding the server or the command. The prompts carry the full workflow rules, so
the target repository does not need its own `CLAUDE.md`.

## 4b. How to use it (the workflow)

You talk to Claude normally, and Claude calls the tools. For example:

> Use FeatureFlow. Problem: *<your problem statement>*. Create a plan with features and tasks, show it
> to me, and after I approve it, brief me on the first feature.

The table shows what happens, and which tool runs, at each step.

| # | Step | Tool(s) | Who decides |
|---|---|---|---|
| 1 | Initialise state in `.featureflow/`, create `develop` if missing | `sdd_init_project` (`create_base_branch_from: "main"` the first time) | — |
| 2 | Claude writes the plan: features, tasks, `depends_on`, acceptance criteria, tests, security | `sdd_save_plan`, `sdd_validate_plan` | Claude |
| 3 | You review `.featureflow/plan.md` and approve it | `sdd_approve_plan` | **You** |
| 4 | Claude briefs you on the next feature: scope, tasks, dependencies, tests, risks | `sdd_get_feature_briefing` | **You** can correct it |
| 5 | Feature branch and worktree are created from `develop` | `git_create_feature_workspace` | — |
| 6 | Ready tasks are handed out, one subagent each (in parallel where possible) | `sdd_get_ready_tasks`, `git_create_task_workspace` | Claude |
| 7 | Each agent: claim, write tests first, then implement, test, commit and report | `sdd_claim_task`, `sdd_report_progress`, `sdd_record_task_result` | agents |
| 8 | Task branches are merged into the feature branch | `git_integrate_task` | — |
| 9 | Quality gates (allowlisted commands) and security review | `quality_run_feature_gates`, `security_run_feature_review`, `security_record_finding`, `security_complete_review` | Claude |
| 10 | Demo, then your feedback. A change request adds tasks and goes back to step 6 | `sdd_record_user_feedback`, `sdd_update_feature_plan` | **You** |
| 11 | You accept the feature | `sdd_record_feature_acceptance` | **You** |
| 12 | Approval is requested for the exact feature SHA, and you approve it | `sdd_request_feature_approval`, `sdd_record_feature_approval` | **You** |
| 13 | Every condition is re-checked on the server, then the feature merges into `develop` | `git_merge_approved_feature` | — |
| 14 | Next feature (back to step 4) | | |

Steps 4 and 10–12 always need you. Silence is never treated as approval. If the code changes after you
approve, the approval is invalidated and you are asked again.

**Useful things to ask Claude at any time:**

| Ask | Tool |
|---|---|
| "What are you working on?" / "status" | `sdd_get_live_activity` (read-only; returns a ready-to-show summary) |
| "Show the plan / task table" | `.featureflow/plan.md`, `sdd_get_status` |
| "Which try is this for F01-T02? Why did it fail?" | `sdd_get_task_history` |
| "Pause" / "Resume" | `sdd_pause_workflow` / `sdd_resume_workflow` |
| "Stop task F01-T03" | `sdd_stop_task` (cooperative: the agent stops at its next report) |
| "Retry F01-T03" / "allow one more attempt" | `sdd_retry_task` (raising the limit needs your explicit OK) |
| "What changed in this feature?" | `git_feature_diff` |

The repository's `CLAUDE.md` gives Claude these rules and a prompt template for subagents.

## 5. Configure the quality gates (important)

`sdd_init_project` writes `.featureflow/config.json`. Quality gates run **only** the commands listed
there, as argument arrays with no shell, each with a timeout. The first word of each command must be
in the allowlist:

- **JavaScript/TypeScript:** `npm`, `npx`, `node`, `pnpm`, `yarn`, `bun`, `tsc`, `vitest`, `jest`
- **Python:** `python3`, `python`, `pytest`, `uv`, `poetry`, `pip`, `pip3`, `coverage`, `tox`
- **Java:** `mvn`, `./mvnw`, `gradle`, `./gradlew`, `java`, `javac`
- **Other:** `go`, `cargo`, `make`, `dotnet`

The default profile is detected from the build files, and each command only runs if its file exists:

| File | Commands |
|---|---|
| `package.json` | `npm install`, `npm test`, then `typecheck`, `lint` and `build` if those scripts exist |
| `pyproject.toml` or `requirements.txt` | `python3 -m pip install -r requirements.txt` (if that file exists), then `python3 -m pytest -q` |
| `pom.xml` | `./mvnw -B verify`, or `mvn` if there is no wrapper |
| `build.gradle` or `build.gradle.kts` | `./gradlew test`, or `gradle` if there is no wrapper |

If your project lives in a subfolder or uses other tools, edit the profile:

```json
{
  "schema_version": 1,
  "default_max_attempts": 3,
  "quality_profiles": {
    "default": [
      { "name": "install", "argv": ["npm", "ci"], "cwd": "web", "timeout_ms": 300000 },
      { "name": "tests",   "argv": ["npm", "test"], "cwd": "web", "is_test": true },
      { "name": "build",   "argv": ["npm", "run", "build"], "cwd": "web", "required": true }
    ]
  },
  "security": {
    "run_semgrep": true,
    "semgrep_configs": ["p/owasp-top-ten", "p/javascript", "p/secrets"],
    "semgrep_timeout_ms": 300000,
    "run_npm_audit": true
  }
}
```

Each command in a profile accepts these fields:

| Field | Meaning |
|---|---|
| `cwd` | Folder to run in, relative to the feature worktree |
| `is_test` | At least one command marked as a test must run, or the gate fails |
| `required` | If true, a failure fails the gate |
| `when_file_exists` | Skip the command if this file is missing |
| `timeout_ms` | Per-command timeout |

**Coverage.** Add a `coverage` block to a test command:
`{ "source": ..., "file"?: "...", "min_lines"?: 80, "min_branches"?: 70 }`. The gate reads the
coverage that command produces and fails if it's below a minimum. `file` overrides the default report
path.

| `source` | Reads | Typical command |
|---|---|---|
| `stdout` | The summary row in the command output: `All files` (Node, Jest, Vitest, c8) or `TOTAL` (pytest-cov, coverage.py) | `node --test --experimental-test-coverage`; `python3 -m pytest --cov=pkg --cov-report=term` |
| `istanbul-summary` | `coverage/coverage-summary.json` | Jest or Vitest with the `json-summary` reporter |
| `lcov` | `coverage/lcov.info` | most JavaScript tools; `coverage lcov` |
| `cobertura` | `coverage.xml` | `pytest --cov-report=xml`, `coverage xml`, JVM Cobertura plugins |
| `jacoco` | `target/site/jacoco/jacoco.xml` (Maven) or `build/reports/jacoco/test/jacocoTestReport.xml` (Gradle) | Maven or Gradle with the JaCoCo plugin |

At the top level of `config.json`, `"policy": { "min_line_coverage": 80 }` fails the gate unless the
measured line coverage is at least 80%. If no command reports coverage, the gate fails too.

To run a non-default profile, ask Claude to run the gates with `profile: "<name>"`.

## 6. What the server enforces

- **Plan:** the schema is checked, along with duplicate IDs, unknown, self and cross-feature
  dependencies, cycles, missing acceptance criteria and feature order. Invalid plans are not saved, and
  the original problem statement cannot be overwritten.
- **Scheduling:** one active feature at a time, merged in plan order. A feature starts only after plan
  approval and a briefing. A task is ready the moment *its own* dependencies are complete. Claims are
  atomic, so a duplicate claim is rejected. Nothing is claimed while the workflow is paused, or while
  `plan.md`, `plan.json` and `state.json` disagree.
- **Attempts:** every task keeps its full attempt history (default limit 3). At the limit the task
  becomes `BLOCKED`, and the limit can only be raised with `user_authorised: true`.
- **Evidence:** a task can be marked COMPLETED only with:
  - `tests_added`;
  - `changed_files`;
  - a final `green` test command with exit code 0;
  - a commit that exists on the task's branch.
- **Git:** argument arrays only, with timeouts. Branches are prefixed `feature/` and `task/`, worktrees
  live under `.featureflow/worktrees/`, and paths outside the repository are refused. Task branches
  merge only into their feature branch. Conflicts abort and are reported. Nothing is ever pushed or
  deleted.
- **Quality:** only allowlisted commands, run on a clean worktree, with results tied to the HEAD SHA.
- **Security:** each run reports exactly which tools ran and which did not. The OWASP checklist must be
  completed with notes for every item. Open critical or high findings block approval.
  - Resolving a finding requires verification.
  - Accepting a risk requires a rationale and the name of the person accepting it.
- **Approval and merge:** approval requires every gate to pass at the current HEAD and your explicit
  acceptance. Approval is tied to the exact feature SHA and the current `develop` SHA. The merge
  re-checks everything, creates a merge commit, and verifies its parents.

## 7. Files it creates (`.featureflow/` in your repository)

| File | Purpose |
|---|---|
| `status.md` | Live view, regenerated after every change: running tasks with agent, attempt and action; loops per task (each attempt's outcome and retry reason); loops per feature (attempts, retries, feedback rounds, quality runs, security reviews, approval requests); latest coverage; attention items; recent events |
| `plan.json` | Structured plan; the source of truth |
| `plan.md` | Readable plan: features, task tables with status, agent and attempt, feedback, merges. Regenerated after every change |
| `feedback.md` / `feedback.json` | Append-only feedback and decision log |
| `state.json` | Execution state: tasks, attempts, evidence, gates, approvals, merges. Written atomically under a lock |
| `events.jsonl` | Append-only audit trail with sequence numbers |
| `reports/Fxx-report.md` | Per-feature report: tasks, attempts, tests, security, acceptance, approval, merge |
| `config.json` | Quality profiles, attempt limit, security tool settings |
| `worktrees/` | Feature and task worktrees, excluded locally through `.git/info/exclude` |

Feature and task branches and worktrees are kept after a merge. Remove them yourself when you no longer
need them:

```bash
git worktree remove .featureflow/worktrees/<name>
git branch -d <branch>
```

## 8. Calling tools without Claude Code (`ff-call`)

`ff-call` is a small MCP client that starts the server over stdio and calls one tool. It is useful for
scripting, debugging, or subagents that cannot load MCP tools:

```bash
node featureflow-mcp/dist/scripts/ff-call.js --list                       # list tools
node featureflow-mcp/dist/scripts/ff-call.js sdd_health                   # no arguments
node featureflow-mcp/dist/scripts/ff-call.js sdd_get_ready_tasks '{"feature_id":"F01"}'
node featureflow-mcp/dist/scripts/ff-call.js sdd_save_plan @plan-args.json   # arguments from a file
echo '{"since_seq":0}' | node featureflow-mcp/dist/scripts/ff-call.js sdd_get_live_activity -   # from stdin
```

Pass large JSON arguments with `@file` or stdin; some sandboxed shells kill processes that are given
very long command lines. A minimal `sdd_save_plan` argument file looks like this:

```json
{
  "change_summary": "initial plan",
  "plan": {
    "project": { "name": "My App", "problem_statement": "…" },
    "features": [
      {
        "id": "F01", "title": "…", "description": "…",
        "acceptance_criteria": ["…"],
        "security_considerations": ["…"],
        "test_strategy": "…",
        "tasks": [
          { "id": "F01-T01", "title": "…", "description": "…", "depends_on": [],
            "acceptance_criteria": ["…"], "file_scope": ["src/…"], "test_instructions": "…" },
          { "id": "F01-T02", "title": "…", "description": "…", "depends_on": ["F01-T01"],
            "acceptance_criteria": ["…"], "test_instructions": "…" }
        ]
      }
    ]
  }
}
```

Feature IDs look like `F01`, and task IDs like `F01-T01`. A task may depend only on tasks in the same
feature; express dependencies between features with `depends_on_features`.

## 9. Optional: AI helper

During setup, Claude asks which AI provider you want: `none` (the default), `anthropic`, or `ollama`.
It then calls `ai_setup_provider`, which:

- creates `.featureflow/ai.env` from a template, with mode 600 (readable only by you);
- adds the file to `.git/info/exclude`, so Git ignores it;
- adds deny rules to `.claude/settings.local.json` that stop Claude Code's `Read` and `Edit` tools
  from opening the file.

**You** open `ai.env` in your editor and fill in the credentials:

```bash
AI_PROVIDER=anthropic
AI_MODEL=claude-opus-5-5            # the default; any model id works
ANTHROPIC_API_KEY=                  # or ANTHROPIC_AUTH_TOKEN=
ANTHROPIC_BASE_URL=                 # optional gateway
```

How settings are resolved:

- Values in `ai.env` override environment variables.
- If the credentials are already in the environment (`ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN`
  and `ANTHROPIC_BASE_URL`), leave those lines empty. The Anthropic SDK picks them up.
- For Ollama, set `AI_PROVIDER=ollama`, `AI_MODEL` and `OLLAMA_BASE_URL` (default
  `http://localhost:11434`).
- `AI_TIMEOUT_MS` defaults to 60000.
- The file is re-read on every call, so edits apply without a restart.

What the tools do:

- `ai_get_provider_status` checks the credentials and the model. For Anthropic this is a model
  lookup, which costs nothing. It reports where each setting came from, by name only, never the value.
- `ai_classify_feedback` suggests a classification for your feedback: `change_request`, `bug`,
  `clarification`, `accepted` or `deferred`. For Anthropic it uses structured outputs at low effort.

**Limits:**
- The deny rules stop Claude Code's file tools. They don't stop a shell command such as `cat`, so
  never approve one that reads `ai.env`.
- Claude Code loads new deny rules when it starts, so restart it after setup.

The model's output is validated against a schema and is only a suggestion. It never changes state,
approves anything or affects a merge. With `AI_PROVIDER=none`, everything else works unchanged.

## 10. Tool reference

\* = read-only

| Group | Tools |
|---|---|
| Project and plan | `sdd_health`*, `sdd_init_project`, `sdd_save_plan`, `sdd_validate_plan`* (`regenerate_markdown` option), `sdd_approve_plan`, `sdd_get_status`*, `sdd_get_live_activity`* |
| Feature | `sdd_get_feature_briefing`, `git_create_feature_workspace`, `git_feature_diff`* |
| Tasks | `sdd_get_ready_tasks`*, `sdd_claim_task`, `sdd_report_progress`, `sdd_record_task_result`, `sdd_retry_task`, `sdd_stop_task`, `sdd_get_task_history`*, `git_create_task_workspace`, `git_integrate_task` |
| Control | `sdd_pause_workflow`, `sdd_resume_workflow` |
| Quality and security | `quality_run_feature_gates`, `security_run_feature_review`, `security_record_finding`, `security_update_finding`, `security_complete_review` |
| Human in the loop | `sdd_record_user_feedback`, `sdd_update_feature_plan`, `sdd_get_feedback_history`*, `sdd_record_feature_acceptance`, `sdd_request_feature_approval`, `sdd_record_feature_approval`, `git_merge_approved_feature` |
| AI (optional) | `ai_get_provider_status`*, `ai_classify_feedback` |

Resources: `featureflow://project/plan` (`plan.md`) and `featureflow://project/state` (`state.json`).

Errors come back as `{ "error": "<code>", "message": "…", "details": … }`. For example, `not_ready`
includes the reasons a task is still waiting.

## 11. Troubleshooting

| Symptom | Fix |
|---|---|
| `claude mcp list` shows `Pending approval` | Start `claude` in the repository root (or type `/mcp`) and approve **featureflow** |
| `EALLOWGIT` / "Fetching packages of type git have been disabled" | Add `--allow-git=root` to the npx arguments (npm 12+) |
| `featureflow-mcp: command not found` after npx | Clear the stale cache (`npm cache clean --force`) and retry |
| `Failed to connect` / `Cannot find module …/dist/src/index.js` | Run `npm install && npm run build` in `featureflow-mcp/` |
| `npm start` "hangs" | This is expected for a stdio server; use it through Claude Code or `ff-call` |
| `not_initialised` | Call `sdd_init_project` first |
| `base_missing` | Pass `create_base_branch_from: "main"` to `sdd_init_project` |
| `plan_not_approved` / `not_briefed` | Approve the plan, or fetch the feature briefing, before starting a feature |
| `plan_out_of_sync` | `plan.md` was edited by hand. Call `sdd_validate_plan` with `regenerate_markdown: true` (`plan.json` wins) |
| Quality gate: "no test command ran" | Edit `.featureflow/config.json` so at least one command has `is_test: true` and the right `cwd` |
| `workspace_dirty` | Commit or remove uncommitted changes in the feature worktree; gates run only on committed code |
| Approval refused: gates are stale | The code changed since the gates ran. Rerun the quality gates and the security review |
| semgrep "did not complete" | It needs network access for registry rules. The review records this; complete the manual checklist |
| `ff-call` exits with 137 | Pass the arguments with `@file` or stdin instead of on the command line |

## 12. Known limitations

- **Approver identity:** the server records the approver name that Claude passes in. It cannot prove a
  human typed it; `CLAUDE.md` tells Claude to use only your explicit words.
- **Agent control:** stop and pause are cooperative. The server cannot kill a Claude Code subagent.
- **No push notifications:** clients poll `sdd_get_live_activity` with `since_seq`.
- **Commands from your project:** `config.json` is a local file you control. `npm test` runs whatever
  your project's scripts define.
- **Secret scanning:** the built-in check is a regex pattern match, not a full scanner.
- **One repository per server process.**

## Development

```bash
npm run build && npm test      # tsc (strict) + vitest
npm run coverage               # vitest with v8 coverage (text + coverage/coverage-summary.json)
```

Source layout:

| Path | Contents |
|---|---|
| `src/workflow.ts` | All workflow rules |
| `src/server.ts` | MCP tool definitions |
| `src/domain/` | Plan validator, DAG scheduler, merge guard, types |
| `src/persistence/` | State store, lock, events |
| `src/services/` | Git, command runner, quality, security, AI |
| `src/render/` | `plan.md`, `feedback.md` and report generation |
| `scripts/ff-call.ts` | CLI client |
