# FeatureFlow MCP — build status

_Last updated: 2026-12-16_

## Environment (inspected)
- macOS (Darwin 25.6), Node v26.5.0, npm 12.0.1, Git 2.46.2, Claude Code 2.1.350
- Repository: `SDD-automation`, originally only `main` (README plus an empty `.qodo/`). Work happens on
  branch `feat/featureflow-mcp`. FeatureFlow creates `develop` from `main` when initialised.
- Optional tools found: semgrep 1.127.1, ollama (model `llama3-groq-tool-use:8b`), uv. No existing MCP
  server or Spec Kit installation.

## Decisions
- TypeScript, `@modelcontextprotocol/sdk` 1.32 (stdio), zod 4, vitest 5. The server lives in
  `featureflow-mcp/`.
- FeatureFlow manages this repository itself. State lives in `.featureflow/` and worktrees in
  `.featureflow/worktrees/` (locally excluded).
- A single deterministic `Workflow` service (`src/workflow.ts`) enforces every rule. The MCP tools are
  thin wrappers around it.
- Merges into develop use `git merge-tree` + `commit-tree` + a compare-and-swap `update-ref` when develop
  is not checked out. When it is, they use `git merge --no-ff` in that clean worktree.

## Completed
- [x] MCP server with 35 tools and 2 resources (`featureflow-mcp/src/server.ts`)
- [x] Plan validation (schema, duplicates, unknown, self and cross-feature dependencies, cycles,
  acceptance criteria, feature order)
- [x] Persistence: atomic writes, cross-process lock file, versioned state, `events.jsonl`, generated
  `plan.md`, `feedback.md` and reports
- [x] DAG scheduler with per-task readiness, atomic claims, pause/resume, cooperative stop
- [x] Per-task attempt history, retry with a reason, BLOCKED at the limit, user-authorised limit raise
- [x] Git feature/task worktrees, task integration, diff stats, guarded SHA-bound merge
- [x] Quality gates: allowlisted argv commands, timeouts, clean-tree requirement, bound to the HEAD SHA
- [x] Security: semgrep, npm audit and regex secret patterns, with honest ran/not-ran reporting; OWASP
  checklist; findings lifecycle
- [x] Human in the loop: briefing, feedback log, feature plan update, acceptance, approval and its
  invalidation
- [x] Live activity view (`display` text in the requested format) with an event cursor
- [x] Optional Ollama provider (status plus schema-validated feedback classification)
- [x] `.mcp.json` for Claude Code, `CLAUDE.md` workflow rules, README

## Commands run and evidence
| Command | Result |
|---|---|
| `npm run build` (tsc 5.9.3, strict) | exit 0, no errors |
| `npx vitest run` | **6 files, 36 tests passed** (validator 6, DAG 3, git/quality/MCP 5, end-to-end workflow 11) |
| `node dist/scripts/ff-call.js --list` | 35 tools listed over real MCP stdio |
| `claude -p ... --mcp-config .mcp.json --allowedTools mcp__featureflow__sdd_health` | Claude Code called `sdd_health` and returned the server JSON (`initialised: false`) |
| `ai_get_provider_status` / `ai_classify_feedback` (AI_PROVIDER=ollama, llama3-groq-tool-use:8b) | reachable; classified "should also let me filter by status" as `change_request` in 4.9 s; a missing model returned `ok:false, HTTP 404` and changed no state |
| `semgrep scan --config p/owasp-top-ten --config p/secrets` on a sample | ran (registry rules downloaded); found `direct-response-write`; did **not** flag an `exec()` command injection, so the manual checklist is still required |

The end-to-end test (`tests/workflow.test.ts`) uses a disposable repository and covers:
- develop is created from main;
- an invalid plan is not saved;
- a feature cannot start before plan approval and a briefing, or out of order;
- duplicate claims race and only one wins;
- pause blocks claims, and resume continues without duplicates;
- COMPLETED is refused without evidence, and results from a non-owner are refused;
- a failed attempt leads to a retry (attempt 2 of 3) with history kept and other tasks unaffected;
- a dependent task unlocks only when its own dependencies complete;
- the attempt limit sets BLOCKED, and the limit is raised only with user authorisation;
- a task branch is integrated;
- quality gates run with real `node --test`;
- security review: an incomplete checklist is rejected, and an open high finding blocks approval until
  it is resolved with verification;
- merge is refused before approval;
- an approval with the wrong SHA is rejected;
- a code change after approval leads to merge refusal, invalidates the approval, and leaves develop
  untouched;
- after re-approval the merge succeeds with verified parents and main is untouched;
- status is reconstructed by a fresh instance, and status reads leave the state file byte-identical;
- the feedback, plan update and stable-ID cycle works;
- a `plan.md`/`plan.json` mismatch stops resume and claims.

## Known limitations (honest)
- **Approver identity:** the server records the approver name Claude passes in. It cannot verify that a
  human typed it. The rules in `CLAUDE.md` require the user's explicit words.
- **Agent control:** FeatureFlow cannot spawn or kill Claude Code subagents. Stop and pause are
  cooperative and reach agents through `sdd_report_progress` directives.
- **No push notifications:** clients poll `sdd_get_live_activity` with `since_seq`.
- **Config editing:** `config.json` (the quality command allowlist profiles) is a plain file. Executables
  are restricted to an allowlist, but `npm test` runs whatever the project's scripts define.
- **Semgrep:** registry configs need network access, and open-source rules miss taint-style issues.
  Gitleaks and Trivy are not installed; the built-in secret check is regex only.
- **Status:** worktrees and branches are kept after merge on purpose, so remove them manually. A single
  repository root per server process.

## 2026-12-17: Python/Java, coverage formats, AI provider setup
- Reverted the E2E additions (task `kind`, `is_e2e`, `policy.require_e2e`, the missing-E2E warning). Coverage
  is now measured on the tests that already exist.
- Python and Java: allowlist extended (python, uv, poetry, pip, coverage, tox, mvn, ./mvnw, gradle,
  ./gradlew, java, javac, bun, dotnet). `sdd_init_project` writes a profile detected from package.json,
  pyproject.toml / requirements.txt, pom.xml, build.gradle[.kts].
- Coverage sources: pytest-cov/coverage.py `TOTAL` row, Cobertura XML and JaCoCo XML, next to the
  existing Node/istanbul/lcov sources.
- AI: an `anthropic` provider (official SDK, structured outputs) next to `ollama`; `ai_setup_provider` creates
  `.featureflow/ai.env` (mode 600, git-excluded, Claude Code Read/Edit denied); settings re-read per call.
- Evidence:
  - `npx vitest run`: 36 passed, including a real pytest + pytest-cov run (50% lines, gate fails a 95% minimum).
  - A real Maven + JaCoCo project run by hand: `mvn -B verify` exit 0. JaCoCo reported 25% lines
    (1 of 4), and the gate failed 50% and 90% minimums and passed a 20% one.
  - `claude -p` with Read allowed could not read `ai.env` (deny rule held).
  - Not tested: a live Anthropic API call, because no credentials were available on this machine
    (failure paths are tested and never show the key); a GitHub Codespace.

## Coverage of FeatureFlow itself
`npm run coverage` (vitest with v8 coverage, `src/` without the entry point) currently reports lines
81.57%, statements 76.01%, functions 74.1% and branches 64.45%.

## End-to-end trial (2026-12-16)
A full feature was run through the server over real MCP stdio with three parallel subagents. The trial
covered TDD evidence, a feedback change request, stale-gate refusal, SHA-bound approval and a verified
merge into develop. It surfaced and fixed three problems:
- the server now resolves the main repository root when it is called from a worktree;
- security scans are limited to the feature diff;
- `ff-call` accepts arguments from `@file` or stdin.

## Next steps
- Possible later work: MCP prompts for each phase, Gitleaks/Trivy adapters, `ai_analyse_problem`.
