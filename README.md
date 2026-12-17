# FeatureFlow: spec-driven development for Claude Code

FeatureFlow is an **MCP server** for Claude Code. You describe what you want to build, and Claude
plans it as features and tasks, builds it with test-first agents, checks quality and security, and
shows you the result. FeatureFlow tracks every step and **refuses to merge anything into `develop`
until you approve the exact code**.

You stay in control. Claude stops and asks you at every decision: the plan, each feature's scope,
feedback after each demo, and the final merge.

---

## 1. What you need

- **Claude Code**, installed and signed in (`claude --version`)
- **Node.js 22 or newer** (`node --version`); tested on 22 and 26
- **Git 2.38 or newer** (`git --version`)
- A **Git repository** to work in: an existing project, or an empty repo with one commit
- Optional: **semgrep**, for automated security scanning
- Optional: an **Anthropic API key**, or **Ollama** on your machine, for the AI helper (see below)

- **Access to this GitHub repository.** It is private, so you must be a collaborator and Git must be
  able to sign in to GitHub. Check with `git ls-remote https://github.com/bunny-the-coder/SDD-automation`:
  if it lists branches, you are set. If it asks for a password or fails, sign in first, for example
  with `gh auth login` or a Git credential helper.

You don't need to clone this repository. Claude Code downloads and builds FeatureFlow automatically,
using your Git login.

## 2. Set it up (once)

### Step 1: Add the FeatureFlow server

Pick one option.

**For yourself, in all your projects (recommended):**

```bash
claude mcp add featureflow --scope user -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation
```

**For one project and everyone who works on it:** run this inside that project, then commit the
`.mcp.json` file it creates:

```bash
claude mcp add featureflow --scope project -- npx -y --allow-git=root github:bunny-the-coder/SDD-automation
git add .mcp.json && git commit -m "Add FeatureFlow MCP server"
```

Teammates who clone the project approve the server once when Claude Code asks, or through `/mcp`.

### Step 2 (optional): Add the short `/sdd` command

```bash
npx -y --allow-git=root github:bunny-the-coder/SDD-automation install-commands
```

This copies the `/sdd` command into `~/.claude/commands/sdd.md`; if a different `sdd.md` is already
there, it is backed up first. Without this step you can still use the longer `/mcp__featureflow__sdd`
command (see step 4).

### Step 3: Check that it works

```bash
cd /path/to/your/project
claude
```

Inside Claude Code, type `/mcp`. You should see **featureflow** marked as connected. The first start
takes a few seconds while it downloads and builds. From the terminal, `claude mcp list` should show
`featureflow … ✔ Connected`.

## 3. Use it

### Step 4: Describe what you want to build

Inside Claude Code, in your project:

```
/sdd Build a small expense-splitting app: friends create groups, add shared expenses, and see who owes whom. SQLite database, REST API and a web UI.
```

If you skipped step 2, use `/mcp__featureflow__sdd <description>` instead. It does the same thing.

### Step 5: Work through the steps with Claude

| # | What Claude does | What you do |
|---|---|---|
| 1 | Sets up FeatureFlow in your repo and creates a `develop` branch | — |
| 2 | Looks at your repo and writes a plan: features, tasks, dependencies, acceptance criteria, tests | **Review** `.featureflow/plan.md`, then approve it or ask for changes |
| 3 | Briefs you on the first feature: what it does, its tasks, which run in parallel | **Confirm** or correct the scope |
| 4 | Creates a feature branch and starts agents on the tasks. Each writes tests first, then the code | Wait, or ask for status |
| 5 | Runs the tests, quality checks and a security review | — |
| 6 | **Demos** the feature and asks for your feedback | Say what to change, or that you're happy |
| 7 | If you asked for changes: updates the plan, implements them, re-tests and demos again | Repeat until you're satisfied |
| 8 | Asks you to accept the feature, then to approve merging one exact commit | **Accept**, then **approve** |
| 9 | Merges the feature into `develop`, then briefs you on the next feature | — |

Nothing is merged without your explicit approval. If the code changes after you approve, the approval
is cancelled and Claude asks you again. Nothing is ever pushed to GitHub unless you ask.

### Commands you can use any time

| Command | What it does |
|---|---|
| `/sdd <description>` or `/mcp__featureflow__sdd <description>` | Start a new project |
| `/mcp__featureflow__sdd_status` | Show what's happening right now: feature, tasks, agents, attempts, checks. Changes nothing |
| `/mcp__featureflow__sdd_continue` | Pick up where you left off, for example in a new Claude session |

You can also just ask in plain words: *"what are you working on?"*, *"pause"*, *"resume"*,
*"why did F01-T02 fail?"*, *"retry F01-T03"*, *"show me the plan"*.

## 4. Set your project's test command (important)

FeatureFlow only marks a feature as passing if your tests actually run. After the first `/sdd` run, open
`.featureflow/config.json` in your project. The default runs `npm install` and `npm test` at the
repository root. If your project is different, change it, or ask Claude to set it for you.

Example for an app in a `web/` folder:

```json
"quality_profiles": {
  "default": [
    { "name": "install", "argv": ["npm", "ci"], "cwd": "web" },
    { "name": "tests", "argv": ["npm", "test"], "cwd": "web", "is_test": true }
  ]
}
```

### Python and Java projects

When you start, FeatureFlow looks at the project's build files and sets up test commands:

| Project has | Test command |
|---|---|
| `package.json` | `npm install`, `npm test`, and `typecheck`, `lint` and `build` if those scripts exist |
| `pyproject.toml` or `requirements.txt` | `python3 -m pytest -q` (after `pip install -r requirements.txt` if that file exists) |
| `pom.xml` | `./mvnw -B verify`, or `mvn -B verify` if there is no `mvnw` |
| `build.gradle` or `build.gradle.kts` | `./gradlew test`, or `gradle test` if there is no `gradlew` |

Claude adjusts these with you, for example if the code lives in a subfolder.

### Coverage

Coverage is measured on the tests your features already have; no extra tests are added. Give the
test command a `coverage` block and the gate reads the coverage numbers. You can also set a
project-wide minimum:

```json
"policy": { "min_line_coverage": 80 },
"quality_profiles": {
  "default": [
    { "name": "tests", "argv": ["node", "--test", "--experimental-test-coverage"], "is_test": true,
      "coverage": { "source": "stdout" } }
  ]
}
```

| Language | Test command with coverage | `source` |
|---|---|---|
| JavaScript / TypeScript | `node --test --experimental-test-coverage`, `vitest run --coverage`, `jest --coverage` | `stdout` (or `istanbul-summary`, `lcov`) |
| Python | `python3 -m pytest --cov=<package> --cov-report=term --cov-report=xml` (needs `pytest-cov`) | `stdout` or `cobertura` |
| Java | Maven or Gradle with the JaCoCo plugin | `jacoco` |

If coverage is below the minimum, the gate fails and the feature can't be approved. The numbers
appear in `status.md`, in the feature report and in the live status (`/mcp__featureflow__sdd_status`).

Commands run without a shell, with timeouts. The first word must be an allowed tool:
- **JavaScript/TypeScript:** `npm`, `npx`, `node`, `pnpm`, `yarn`, `bun`, `tsc`, `vitest`, `jest`
- **Python:** `python3`, `python`, `pytest`, `uv`, `poetry`, `pip`, `pip3`, `coverage`, `tox`
- **Java:** `mvn`, `./mvnw`, `gradle`, `./gradlew`, `java`, `javac`
- **Other:** `go`, `cargo`, `make`, `dotnet`

### Optional AI helper

During setup, Claude asks whether you want the optional AI helper, which suggests how to classify
your feedback. Your choices are `none` (the default), `anthropic`, or `ollama` (a model on your own
machine). FeatureFlow then creates **`.featureflow/ai.env`** for your credentials:

- **You fill it in yourself, in your editor.** Never paste a key into the chat.
- **Claude Code can't open it.** FeatureFlow adds deny rules for this file to
  `.claude/settings.local.json`. These block Claude Code's file tools, but not shell commands such as
  `cat`, so don't approve a shell command that reads it.
- **It stays private.** It's readable only by you (mode 600) and excluded from Git.
- **FeatureFlow re-reads it on every AI call,** so edits apply without a restart. Its output only
  ever says whether a value is set, never the value.
- **If your environment already provides `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` and
  `ANTHROPIC_BASE_URL`** (as a Codespace can), leave the credential lines empty.

The AI's answer is only a suggestion. It never approves, schedules or merges anything.

## 5. Where to see everything

FeatureFlow writes readable files into your project's `.featureflow/` folder:

| File | What's in it |
|---|---|
| `status.md` | **Live view, updated after every change:** what is running now, each task's attempts ("loops") with outcomes and retry reasons, per-feature counts of retries, feedback rounds, quality runs, security reviews and approval requests, latest coverage results, anything that needs you, and recent activity |
| `plan.md` | The full plan: features, task tables with status, which agent worked on each, attempts |
| `feedback.md` | Every piece of feedback you gave and what was decided |
| `reports/F01-report.md` | One per feature: tasks, test results, security findings, approval, merge commit |
| `config.json` | Your test and quality commands |
| `state.json`, `events.jsonl` | Machine state and the full audit log |
| `worktrees/` | Working copies of feature and task branches |

`.featureflow/` is not committed automatically; commit it yourself if your team wants to share it.

## 6. Updating and removing

- **Update to the latest version:** restart `claude`. npx checks GitHub for the newest commit each
  time it starts. If you still get an old version, run `npm cache clean --force`. Rerun the
  `install-commands` command to update `/sdd`.
- **Pin a version:** add `#<tag or commit>` to the end of `github:bunny-the-coder/SDD-automation`.
- **Remove it:** `claude mcp remove featureflow --scope user` (or `--scope project`), and delete
  `~/.claude/commands/sdd.md`.

## 7. If something goes wrong

| Problem | Fix |
|---|---|
| `/mcp` shows featureflow as *pending* | Approve it in the `/mcp` menu |
| `/mcp` shows *failed* | Check `node --version` (needs 20+) and that `git ls-remote https://github.com/bunny-the-coder/SDD-automation` works (repository access). Then run `npm cache clean --force` and restart `claude` |
| Install asks for a GitHub password, or says *repository not found* | You need access to the private repository and a Git login (`gh auth login`) |
| `EALLOWGIT` error | Keep `--allow-git=root` in the command; npm 12+ requires it |
| `/sdd` is not in the menu | Repeat step 2, then restart `claude`. Or use `/mcp__featureflow__sdd` |
| Claude says the tests didn't run | Fix your test command in `.featureflow/config.json` (section 4) |
| You edited `plan.md` and work stopped | `plan.md` is generated, so make changes by asking Claude. To reset it, ask Claude to "regenerate plan.md" |

---

## More documentation

- [`featureflow-mcp/README.md`](featureflow-mcp/README.md): full reference covering every tool, the rules
  the server enforces, configuration, the `ff-call` CLI and the optional Ollama setup
- [`CLAUDE.md`](CLAUDE.md): the workflow rules Claude follows
- [`BUILD_STATUS.md`](BUILD_STATUS.md): build history, test evidence and known limitations

### Developing FeatureFlow itself

```bash
git clone https://github.com/bunny-the-coder/SDD-automation.git
cd SDD-automation/featureflow-mcp
npm install && npm run build && npm test
```

Inside this repository, `.mcp.json` runs the local build, so you can test changes before pushing.
