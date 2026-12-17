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
  return undefined;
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

export function readCoverage(source: "stdout" | "istanbul-summary" | "lcov", stdout: string, cwd: string, file?: string): CoverageNumbers | undefined {
  if (source === "stdout") return parseCoverageTable(stdout);
  const rel = file ?? (source === "lcov" ? "coverage/lcov.info" : "coverage/coverage-summary.json");
  const abs = path.resolve(cwd, rel);
  if (!abs.startsWith(path.resolve(cwd)) || !existsSync(abs)) return undefined;
  const text = readFileSync(abs, "utf8");
  return source === "lcov" ? parseLcov(text) : parseIstanbulSummary(text);
}
