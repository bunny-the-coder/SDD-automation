import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

export interface CoverageNumbers {
  lines?: number;
  branches?: number;
  functions?: number;
  statements?: number;
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v.trim().replace("%", ""));
  return Number.isFinite(n) ? n : undefined;
};

// eslint-disable-next-line no-control-regex
const stripAnsi = (t: string) => t.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

/**
 * Parse a text coverage table. Works for node --test --experimental-test-coverage
 * ("file | line % | branch % | funcs %") and istanbul text reporters used by jest/vitest/c8
 * ("File | % Stmts | % Branch | % Funcs | % Lines"). Columns are located from the header row.
 */
export function parseCoverageTable(output: string): CoverageNumbers | undefined {
  const lines = stripAnsi(output)
    .split("\n")
    .map((l) => l.replace(/^[ℹ#\s]+/, ""));
  let cols: string[] | undefined;
  for (const line of lines) {
    if (!line.includes("|")) continue;
    const cells = line.split("|").map((c) => c.trim().toLowerCase());
    if (!cols && cells[0].startsWith("file") && cells.some((c) => c.includes("%"))) {
      cols = cells;
      continue;
    }
    if (cols && cells[0] === "all files") {
      const pick = (pred: (h: string) => boolean) => {
        const i = cols!.findIndex(pred);
        return i >= 0 ? num(cells[i]) : undefined;
      };
      const r: CoverageNumbers = {
        lines: pick((h) => h.includes("line") && !h.includes("uncovered")),
        branches: pick((h) => h.includes("branch")),
        functions: pick((h) => h.includes("func")),
        statements: pick((h) => h.includes("stmt") || h.includes("statement")),
      };
      return Object.values(r).some((v) => v !== undefined) ? r : undefined;
    }
  }
  // pytest-cov / coverage.py report: "TOTAL   120   10   92%" (the last percentage is the total).
  for (const line of lines.slice().reverse()) {
    const m = /^TOTAL\s+.*?(\d+(?:\.\d+)?)%\s*$/.exec(line.trim());
    if (m) return { lines: Number(m[1]) };
  }
  return undefined;
}

/** Cobertura XML (coverage.py, pytest-cov --cov-report=xml, JVM plugins): root line-rate / branch-rate (0..1). */
export function parseCobertura(xml: string): CoverageNumbers | undefined {
  const root = /<coverage\b[^>]*>/.exec(xml)?.[0];
  if (!root) return undefined;
  const attr = (n: string) => {
    const v = new RegExp(`\\b${n}="([0-9.]+)"`).exec(root)?.[1];
    return v === undefined ? undefined : Math.round(Number(v) * 10000) / 100;
  };
  const r = { lines: attr("line-rate"), branches: attr("branch-rate") };
  return r.lines === undefined ? undefined : r;
}

/** JaCoCo XML: the report-level <counter> elements (direct children of <report>, after all packages). */
export function parseJacoco(xml: string): CoverageNumbers | undefined {
  if (!/<report\b/.test(xml)) return undefined;
  const tail = xml.slice(xml.lastIndexOf("</package>") + 1);
  const counters = new Map<string, number>();
  for (const m of tail.matchAll(/<counter\s+type="([A-Z]+)"\s+missed="(\d+)"\s+covered="(\d+)"\s*\/>/g)) {
    const missed = Number(m[2]);
    const covered = Number(m[3]);
    if (missed + covered > 0) counters.set(m[1], Math.round((covered / (missed + covered)) * 10000) / 100);
  }
  if (!counters.size) return undefined;
  return { lines: counters.get("LINE"), branches: counters.get("BRANCH"), functions: counters.get("METHOD"), statements: counters.get("INSTRUCTION") };
}

/** coverage-summary.json from istanbul's json-summary reporter. */
export function parseIstanbulSummary(text: string): CoverageNumbers | undefined {
  try {
    const t = JSON.parse(text).total;
    if (!t) return undefined;
    return { lines: t.lines?.pct, branches: t.branches?.pct, functions: t.functions?.pct, statements: t.statements?.pct };
  } catch {
    return undefined;
  }
}

/** lcov.info: aggregate LF/LH, BRF/BRH, FNF/FNH across files. */
export function parseLcov(text: string): CoverageNumbers | undefined {
  const tot = { LF: 0, LH: 0, BRF: 0, BRH: 0, FNF: 0, FNH: 0 };
  let seen = false;
  for (const line of text.split("\n")) {
    const m = /^(LF|LH|BRF|BRH|FNF|FNH):(\d+)/.exec(line.trim());
    if (m) {
      tot[m[1] as keyof typeof tot] += Number(m[2]);
      seen = true;
    }
  }
  if (!seen) return undefined;
  const pct = (hit: number, found: number) => (found ? Math.round((hit / found) * 10000) / 100 : undefined);
  return { lines: pct(tot.LH, tot.LF), branches: pct(tot.BRH, tot.BRF), functions: pct(tot.FNH, tot.FNF) };
}

const DEFAULT_FILES: Record<string, string[]> = {
  "istanbul-summary": ["coverage/coverage-summary.json"],
  lcov: ["coverage/lcov.info"],
  cobertura: ["coverage.xml", "target/site/cobertura/coverage.xml", "build/reports/cobertura/coverage.xml"],
  jacoco: ["target/site/jacoco/jacoco.xml", "build/reports/jacoco/test/jacocoTestReport.xml"],
};

export function readCoverage(source: "stdout" | "istanbul-summary" | "lcov" | "cobertura" | "jacoco", stdout: string, cwd: string, file?: string): CoverageNumbers | undefined {
  if (source === "stdout") return parseCoverageTable(stdout);
  const rel = file ?? DEFAULT_FILES[source].find((f) => existsSync(path.resolve(cwd, f))) ?? DEFAULT_FILES[source][0];
  const abs = path.resolve(cwd, rel);
  if (!abs.startsWith(path.resolve(cwd)) || !existsSync(abs)) return undefined;
  const text = readFileSync(abs, "utf8");
  if (source === "lcov") return parseLcov(text);
  if (source === "cobertura") return parseCobertura(text);
  if (source === "jacoco") return parseJacoco(text);
  return parseIstanbulSummary(text);
}
