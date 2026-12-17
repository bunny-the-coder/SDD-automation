import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCoverageTable, parseIstanbulSummary, parseLcov } from "../src/services/coverage.js";
import { runQualityProfile } from "../src/services/quality-service.js";
import { ConfigSchema } from "../src/config.js";
import { validatePlan } from "../src/domain/plan-validator.js";
import { clonePlan } from "./helpers.js";

const NODE_TABLE = `ℹ start of coverage report
ℹ file           | line % | branch % | funcs % | uncovered lines
ℹ  app.js        |  94.64 |    82.22 |   90.91 | 48-51
ℹ all files      |  97.28 |    88.12 |   95.45 |
ℹ end of coverage report`;
const ISTANBUL_TABLE = `----------|---------|----------|---------|---------|
File      | % Stmts | % Branch | % Funcs | % Lines |
----------|---------|----------|---------|---------|
All files |   81.5  |    70    |   90    |   80.25 |
 app.ts   |   81.5  |    70    |   90    |   80.25 |`;

describe("coverage parsers", () => {
  it("reads node --test coverage and istanbul text tables by header", () => {
    expect(parseCoverageTable(NODE_TABLE)).toEqual({ lines: 97.28, branches: 88.12, functions: 95.45, statements: undefined });
    expect(parseCoverageTable(ISTANBUL_TABLE)).toEqual({ lines: 80.25, branches: 70, functions: 90, statements: 81.5 });
    expect(parseCoverageTable("no table here")).toBeUndefined();
  });
  it("reads istanbul json-summary and lcov", () => {
    expect(parseIstanbulSummary(JSON.stringify({ total: { lines: { pct: 91 }, branches: { pct: 75 }, functions: { pct: 88 }, statements: { pct: 90 } } }))).toEqual({ lines: 91, branches: 75, functions: 88, statements: 90 });
    expect(parseLcov("SF:a\nLF:10\nLH:9\nBRF:4\nBRH:2\nend_of_record\nSF:b\nLF:10\nLH:10\nend_of_record\n")).toEqual({ lines: 95, branches: 50, functions: undefined });
  });
});

function project(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ff-cov-"));
  mkdirSync(path.join(dir, "test"));
  writeFileSync(path.join(dir, "lib.js"), "exports.used = (a) => a + 1;\nexports.unused = (a) => {\n  if (a) {\n    return 1;\n  }\n  return 2;\n};\n");
  writeFileSync(path.join(dir, "test", "lib.test.js"), "const t=require('node:test');const a=require('node:assert');const l=require('../lib.js');t('used',()=>a.strictEqual(l.used(1),2));\n");
  writeFileSync(path.join(dir, "test", "flow.e2e.test.js"), "const t=require('node:test');t('e2e flow',()=>{});\n");
  return dir;
}

describe("quality gates with coverage and E2E policy", () => {
  it("measures real node coverage and fails below the threshold", async () => {
    const dir = project();
    const cmd = (min: number) => ({ name: "unit", argv: ["node", "--test", "--experimental-test-coverage", "test/lib.test.js"], is_test: true, coverage: { source: "stdout", min_lines: min } });
    const ok = await runQualityProfile(ConfigSchema.parse({ quality_profiles: { p: [cmd(40)] } }), "p", dir);
    expect(ok.passed).toBe(true);
    expect(ok.coverage!.lines).toBeGreaterThan(40);
    expect(ok.coverage!.lines).toBeLessThan(100);
    const low = await runQualityProfile(ConfigSchema.parse({ quality_profiles: { p: [cmd(90)] } }), "p", dir);
    expect(low.passed).toBe(false);
    expect(low.results[0].coverage!.detail).toMatch(/below threshold/);
  });

  it("enforces require_e2e and min_line_coverage policies", async () => {
    const dir = project();
    const unit = { name: "unit", argv: ["node", "--test", "test/lib.test.js"], is_test: true };
    const noE2e = await runQualityProfile(ConfigSchema.parse({ policy: { require_e2e: true }, quality_profiles: { p: [unit] } }), "p", dir);
    expect(noE2e.passed).toBe(false);
    expect(noE2e.policy_failures[0]).toMatch(/end-to-end/);
    const withE2e = await runQualityProfile(
      ConfigSchema.parse({ policy: { require_e2e: true }, quality_profiles: { p: [unit, { name: "e2e", argv: ["node", "--test", "test/flow.e2e.test.js"], is_e2e: true }] } }),
      "p",
      dir,
    );
    expect(withE2e.passed).toBe(true);
    expect(withE2e.e2e).toEqual({ ran: 1, passed: true });
    expect(withE2e.results[1].kind).toBe("e2e");
    const noCov = await runQualityProfile(ConfigSchema.parse({ policy: { min_line_coverage: 80 }, quality_profiles: { p: [unit] } }), "p", dir);
    expect(noCov.policy_failures[0]).toMatch(/no command reports coverage/);
  });
});

describe("plan validator E2E warning", () => {
  it("warns when a feature has no e2e task and not when it has one", () => {
    const p = clonePlan();
    expect(validatePlan(p).warnings.filter((w) => w.code === "no_e2e_task").map((w) => w.path)).toEqual(["F01", "F02"]);
    p.features[0].tasks.push({ id: "F01-T04", title: "E2E", description: "user flows", kind: "e2e", depends_on: ["F01-T03"], acceptance_criteria: ["flows pass"], test_instructions: "npx playwright test" });
    const r = validatePlan(p);
    expect(r.valid).toBe(true);
    expect(r.warnings.filter((w) => w.code === "no_e2e_task").map((w) => w.path)).toEqual(["F02"]);
  });
});
