import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseCoverageTable, parseCobertura, parseJacoco } from "../src/services/coverage.js";
import { runQualityProfile } from "../src/services/quality-service.js";
import { ConfigSchema, defaultConfigFor, loadAiConfig, parseAiEnv, validateCommand } from "../src/config.js";
import { setupAiEnv } from "../src/services/ai-env.js";
import { AiProvider } from "../src/services/ai-provider.js";

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const hasPytestCov = spawnSync("python3", ["-c", "import pytest, pytest_cov"]).status === 0;

describe("Python and Java support", () => {
  it("parses pytest-cov TOTAL rows, Cobertura and JaCoCo XML", () => {
    expect(parseCoverageTable("Name    Stmts   Miss  Cover\n---\ncalc.py     10      2    80%\nTOTAL       10      2    80%\n")).toEqual({ lines: 80 });
    expect(parseCobertura('<?xml version="1.0"?><coverage line-rate="0.8571" branch-rate="0.5" version="7"><packages/></coverage>')).toEqual({ lines: 85.71, branches: 50 });
    const jacoco = `<report name="demo"><package name="a"><counter type="LINE" missed="99" covered="1"/></package>
      <counter type="INSTRUCTION" missed="10" covered="30"/><counter type="BRANCH" missed="1" covered="3"/>
      <counter type="LINE" missed="2" covered="8"/><counter type="METHOD" missed="0" covered="4"/></report>`;
    expect(parseJacoco(jacoco)).toEqual({ lines: 80, branches: 75, functions: 100, statements: 75 });
  });

  it("allows Python and Java build tools and detects the stack for the default profile", () => {
    for (const exe of ["python3", "uv", "poetry", "mvn", "./mvnw", "gradle", "./gradlew"]) expect(validateCommand({ name: "x", argv: [exe, "test"], cwd: ".", timeout_ms: 1000, required: true, is_test: true })).toBeUndefined();
    expect(validateCommand({ name: "x", argv: ["bash", "-c", "x"], cwd: ".", timeout_ms: 1000, required: true, is_test: false })).toMatch(/allowlist/);
    const java = tmp("ff-java-");
    writeFileSync(path.join(java, "pom.xml"), "<project/>");
    writeFileSync(path.join(java, "mvnw"), "");
    const j = defaultConfigFor(java).quality_profiles.default.find((c) => c.name === "maven-test")!;
    expect(j.argv).toEqual(["./mvnw", "-B", "verify"]);
    const gradle = tmp("ff-gradle-");
    writeFileSync(path.join(gradle, "build.gradle.kts"), "");
    const g = defaultConfigFor(gradle).quality_profiles.default.find((c) => c.name === "gradle-test")!;
    expect([g.argv[0], g.when_file_exists]).toEqual(["gradle", "build.gradle.kts"]);
    const py = tmp("ff-pyreq-");
    writeFileSync(path.join(py, "requirements.txt"), "");
    const names = defaultConfigFor(py).quality_profiles.default.map((c) => `${c.name}:${c.when_file_exists}`);
    expect(names).toContain("py-install:requirements.txt");
    expect(names).toContain("py-test:requirements.txt");
  });

  it.skipIf(!hasPytestCov)("runs a real pytest suite with coverage through the default profile and a coverage gate", async () => {
    const dir = tmp("ff-py-");
    writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "calc"\nversion = "0.1.0"\n');
    writeFileSync(path.join(dir, "calc.py"), "def add(a, b):\n    return a + b\n\n\ndef unused(x):\n    if x:\n        return 1\n    return 2\n");
    mkdirSync(path.join(dir, "tests"));
    writeFileSync(path.join(dir, "tests", "test_calc.py"), "import sys, os\nsys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))\nfrom calc import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n");
    const def = await runQualityProfile(defaultConfigFor(dir), "default", dir);
    expect(def.results.map((r) => [r.name, r.exit_code])).toEqual([["py-test", 0]]);
    expect(def.passed).toBe(true);
    const cov = (source: string, min: number) =>
      ConfigSchema.parse({ quality_profiles: { p: [{ name: "pytest", argv: ["python3", "-m", "pytest", "-q", "--cov=calc", "--cov-report=term", "--cov-report=xml"], is_test: true, coverage: { source, min_lines: min } }] } });
    const stdout = await runQualityProfile(cov("stdout", 40), "p", dir);
    expect(stdout.coverage!.lines).toBe(50);
    expect(stdout.coverage!.lines).toBeLessThan(100);
    expect(stdout.passed).toBe(true);
    const xml = await runQualityProfile(cov("cobertura", 95), "p", dir);
    expect(existsSync(path.join(dir, "coverage.xml"))).toBe(true);
    expect(xml.passed).toBe(false);
    expect(xml.coverage!.detail).toMatch(/below threshold: lines/);
  });
});

describe("AI provider setup and credentials file", () => {
  it("parses ai.env and lets it override the environment", () => {
    expect(parseAiEnv('# c\nAI_PROVIDER=anthropic\nexport AI_MODEL="claude-haiku-5-5"\nANTHROPIC_API_KEY=\nOTHER=x\n')).toEqual({ AI_PROVIDER: "anthropic", AI_MODEL: "claude-haiku-5-5" });
    const root = tmp("ff-ai-");
    mkdirSync(path.join(root, ".featureflow"));
    writeFileSync(path.join(root, ".featureflow", "ai.env"), "AI_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-file-secret\n");
    const cfg = loadAiConfig(root, { AI_PROVIDER: "ollama", ANTHROPIC_AUTH_TOKEN: "env-token" });
    expect(cfg.provider).toBe("anthropic");
    expect(cfg.model).toBe("claude-opus-5-5");
    expect(cfg.apiKey).toBe("sk-file-secret");
    expect(cfg.authToken).toBeUndefined(); // environment credentials are left to the SDK
    expect(cfg.sources).toMatchObject({ AI_PROVIDER: "ai.env", ANTHROPIC_API_KEY: "ai.env", ANTHROPIC_AUTH_TOKEN: "environment" });
    expect(loadAiConfig(tmp("ff-ai0-"), {}).provider).toBe("none");
  });

  it("creates a private ai.env, denies Claude access, and never overwrites filled-in credentials", async () => {
    const root = tmp("ff-aisetup-");
    mkdirSync(path.join(root, ".claude"));
    writeFileSync(path.join(root, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
    const r = await setupAiEnv(root, "anthropic");
    const file = path.join(root, ".featureflow", "ai.env");
    expect(r.action).toBe("created from template");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toMatch(/^AI_MODEL=claude-opus-5-5$/m);
    const settings = JSON.parse(readFileSync(path.join(root, ".claude", "settings.local.json"), "utf8"));
    expect(settings.permissions.allow).toEqual(["Bash(ls)"]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(./.featureflow/ai.env)", "Edit(./.featureflow/ai.env)"]));
    // user fills in a key, then switches model: the key must survive and never appear in output
    writeFileSync(file, readFileSync(file, "utf8").replace("ANTHROPIC_API_KEY=", "ANTHROPIC_API_KEY=sk-user-secret-123"));
    const r2 = await setupAiEnv(root, "anthropic", "claude-haiku-5-5");
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/^ANTHROPIC_API_KEY=sk-user-secret-123$/m);
    expect(text).toMatch(/^AI_MODEL=claude-haiku-5-5$/m);
    expect(JSON.stringify(r2)).not.toContain("sk-user-secret");
    expect(r2.action).toMatch(/left untouched/);
  });

  it("reports provider status by key name only and fails cleanly on a bad endpoint", async () => {
    const root = tmp("ff-aistatus-");
    mkdirSync(path.join(root, ".featureflow"));
    writeFileSync(path.join(root, ".featureflow", "ai.env"), "AI_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-never-shown\nANTHROPIC_BASE_URL=http://127.0.0.1:9\nAI_TIMEOUT_MS=3000\n");
    const ai = new AiProvider(loadAiConfig(root, {}));
    const st = await ai.status();
    expect(st.reachable).toBe(false);
    expect(st.credentials).toBe("ANTHROPIC_API_KEY set (ai.env)");
    expect(st.note).toMatch(/connect|timed out/);
    const cls = await ai.classifyFeedback("make the button blue", "F01 demo");
    expect(cls.ok).toBe(false);
    expect(JSON.stringify([st, cls])).not.toContain("sk-never-shown");
  });
});
