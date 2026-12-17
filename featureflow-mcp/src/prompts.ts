import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/** The workflow rules Claude must follow; shared by the prompts so every repo gets them without a CLAUDE.md. */
export const WORKFLOW_RULES = `
## FeatureFlow workflow rules (follow exactly)

FeatureFlow (the \`featureflow\` MCP tools) enforces the process; you do the reasoning, planning, coding and talking to the user.
Never skip a step, never decide on the user's behalf, and never report a command, test, scan or agent action that did not happen.

1. **Initialise:** call \`sdd_health\`. If not initialised, call \`sdd_init_project\` (base branch \`develop\`; if it does not exist pass \`create_base_branch_from\` = the repo's default branch, usually \`main\`).
2. **Plan:** inspect the repository (language, framework, existing code, test tooling). Analyse the problem, list assumptions and ask only about genuinely ambiguous, material points. Then call \`sdd_save_plan\` with:
   - at least two features (IDs F01, F02, …) in delivery order, each with description, user value, scope (included/excluded), acceptance criteria, contracts, security considerations, test strategy;
   - tasks per feature (IDs F01-T01, …) with \`depends_on\` (same feature only), acceptance criteria, \`file_scope\`, test instructions. Make independent tasks parallelisable.
   Fix any validation errors and save again.
3. **Configure quality gates:** after init, check \`.featureflow/config.json\` and set the \`default\` profile to the project's real install/test/build commands (allowlisted executables only, correct \`cwd\`, at least one \`is_test: true\`). Init detects JavaScript/TypeScript (package.json), Python (pyproject.toml / requirements.txt) and Java (pom.xml, build.gradle[.kts], using ./mvnw or ./gradlew when present); adjust what it guessed. Turn on coverage for the existing test command (no extra tests needed) with a \`coverage\` block:
   - JS/TS: \`node --test --experimental-test-coverage\`, or \`vitest run --coverage\` / \`jest --coverage\` → \`source: "stdout"\` (or \`"istanbul-summary"\` with the json-summary reporter);
   - Python: \`python3 -m pytest --cov=<package> --cov-report=term --cov-report=xml\` (needs pytest-cov) → \`source: "stdout"\` or \`"cobertura"\`;
   - Java: the JaCoCo plugin in Maven/Gradle → \`source: "jacoco"\` (report at target/site/jacoco/jacoco.xml or build/reports/jacoco/test/jacocoTestReport.xml).
   Propose \`policy.min_line_coverage\` to the user and set it only if they agree.
   **Optional AI assistance:** ask the user whether they want FeatureFlow's optional AI helper (feedback classification) and which provider: \`none\` (default), \`anthropic\`, or \`ollama\` (local). Call \`ai_setup_provider\` with their choice. It creates \`.featureflow/ai.env\`; if credentials are not already in the environment, tell the user to open that file in their own editor and fill in the key. Never ask for a key in chat, never read, print or edit \`ai.env\`, and never copy credentials anywhere. Then call \`ai_get_provider_status\`.
4. **Plan approval:** show the user a concise summary and the path to \`.featureflow/plan.md\`. Call \`sdd_approve_plan\` ONLY after the user explicitly approves. Record corrections first.
5. **Feature briefing:** call \`sdd_get_feature_briefing\` for the next feature and present: purpose, scope/exclusions, acceptance criteria, each task with its purpose, dependencies and which tasks run in parallel, contracts, tests, security, risks. Let the user correct it (\`sdd_record_user_feedback\` + \`sdd_update_feature_plan\`).
6. **Implement:** \`git_create_feature_workspace\`, then loop on \`sdd_get_ready_tasks\`. Spawn one subagent per ready task, in parallel when independent; use \`git_create_task_workspace\` for tasks that may touch the same files. Each subagent must: \`sdd_claim_task\` → write tests first → \`sdd_report_progress\` (TESTS_WRITTEN / IMPLEMENTING / TESTING) → run the tests and capture the failing run ('red') and passing run ('green') → commit on its workspace branch → \`sdd_record_task_result\` with the exact commands, exit codes, output excerpts, changed files, tests added and commit SHA. Failures are reported as FAILED with the real error; you decide \`sdd_retry_task\`. Raising an attempt limit needs the user's explicit OK.
7. **Integrate and verify:** \`git_integrate_task\` for task branches, \`quality_run_feature_gates\`, \`security_run_feature_review\`, review the diff against every checklist item, \`security_record_finding\` for real issues, \`security_complete_review\`.
8. **Demo and feedback:** run/show the feature (behaviour, changed files, test and security results) and ask the user for feedback. Do not treat silence as approval. Record feedback with \`sdd_record_user_feedback\`; for changes/bugs update the plan, implement, re-run gates and demo again.
9. **Acceptance, approval, merge:** \`sdd_record_feature_acceptance\` only with the user's explicit acceptance → \`sdd_request_feature_approval\` → show the exact SHA → \`sdd_record_feature_approval\` only after the user approves that SHA → \`git_merge_approved_feature\`.
10. **Next feature:** only after a verified merge, brief the user on the next feature (step 5).

Status: when the user asks what is happening, call \`sdd_get_live_activity\` and show its \`display\` text. The always-current file view is \`.featureflow/status.md\` (running tasks, loops/attempts per task and feature, coverage); point the user to it.
Never push to a remote, force-push, or delete branches/worktrees unless the user asks.
`.trim();

const userMsg = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "sdd",
    {
      title: "Start a Spec-Driven Development project",
      description: "Start FeatureFlow for this repository from a project description: plan → approval → feature briefing → TDD agents → gates → demo → approval → merge.",
      argsSchema: { description: z.string().describe("What you want to build (problem statement / project description)") },
    },
    ({ description }) =>
      userMsg(
        `Use FeatureFlow to build the following in this repository, following the workflow rules below.\n\n` +
          `## Project description\n\n${description}\n\n${WORKFLOW_RULES}\n\n` +
          `Start now with steps 1–4: initialise, inspect the repository, create and save the plan, then show it to me and wait for my approval.`,
      ),
  );

  server.registerPrompt(
    "sdd_continue",
    {
      title: "Continue the FeatureFlow workflow",
      description: "Resume work: read FeatureFlow status and carry on with the next step, respecting every user gate.",
    },
    () =>
      userMsg(
        `Continue the FeatureFlow workflow in this repository. First call \`sdd_get_live_activity\` and \`sdd_get_status\`, tell me where we are in two or three lines, then continue with the next step.\n\n${WORKFLOW_RULES}`,
      ),
  );

  server.registerPrompt(
    "sdd_status",
    {
      title: "FeatureFlow status",
      description: "Show the live FeatureFlow status (read-only).",
    },
    () =>
      userMsg(
        "Call the featureflow tool `sdd_get_live_activity` and show me its `display` text exactly as returned. Then, in one line, tell me what decision (if any) is needed from me. Do not change anything.",
      ),
  );
}
