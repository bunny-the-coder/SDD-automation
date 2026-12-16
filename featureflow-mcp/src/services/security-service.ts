import path from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { runCommand, excerpt } from "./command-runner.js";
import type { ChecklistItem, SecurityToolRun, Severity } from "../domain/types.js";
import type { FeatureflowConfig } from "../config.js";

export interface RawFinding {
  severity: Severity;
  category: string;
  location: string;
  description: string;
  evidence: string;
  remediation: string;
  source: string;
  fingerprint: string;
}

/** OWASP-derived checklist that Claude (or a human) must complete; the server does not pretend to have reviewed code. */
export const OWASP_CHECKLIST: Omit<ChecklistItem, "result" | "notes">[] = [
  { id: "SEC-01", area: "Authentication & authorisation (OWASP A01/A07, API1/API2/API5)", question: "Are all endpoints/resources protected, and is ownership enforced per object?" },
  { id: "SEC-02", area: "Input validation & injection (A03, API8)", question: "Is every input validated (type, length, format) and are queries/commands parameterised?" },
  { id: "SEC-03", area: "Sensitive data & secrets (A02)", question: "Are secrets kept out of code/logs, and is sensitive data excluded from responses?" },
  { id: "SEC-04", area: "Insecure defaults & configuration (A05, API8)", question: "Are defaults safe (debug off, restrictive CORS, limits on body size)?" },
  { id: "SEC-05", area: "Vulnerable dependencies (A06)", question: "Were dependencies audited and are there no known critical/high vulnerabilities?" },
  { id: "SEC-06", area: "Access control at API boundaries (A01, API1, API3, API5)", question: "Can a user read or modify another user's resources or hidden fields (mass assignment)?" },
  { id: "SEC-07", area: "Error handling & logging (A09)", question: "Do errors avoid leaking stack traces/internals, and are security-relevant events loggable?" },
  { id: "SEC-08", area: "File/path handling", question: "Is any file path derived from user input, and if so is traversal prevented?" },
  { id: "SEC-09", area: "Command execution", question: "Is any shell/child process invoked with user-controlled input?" },
  { id: "SEC-10", area: "SSRF (A10, API7)", question: "Does the code fetch URLs supplied by users, and if so are destinations restricted?" },
  { id: "SEC-11", area: "Resource consumption (API4)", question: "Are there limits (pagination, payload size, rate) that prevent resource exhaustion?" },
];

const SECRET_PATTERNS: { name: string; re: RegExp; severity: Severity }[] = [
  { name: "private-key", re: /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, severity: "critical" },
  { name: "aws-access-key-id", re: /\bAKIA[0-9A-Z]{16}\b/, severity: "high" },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, severity: "high" },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, severity: "high" },
  { name: "hardcoded-credential", re: /(password|passwd|secret|api[_-]?key)\s*[:=]\s*["'][^"'\s]{8,}["']/i, severity: "medium" },
];

function semgrepSeverity(s: string): Severity {
  if (s === "ERROR") return "high";
  if (s === "WARNING") return "medium";
  return "low";
}

export async function runSemgrep(config: FeatureflowConfig, workspace: string, targets: string[]): Promise<{ run: SecurityToolRun; findings: RawFinding[] }> {
  if (!config.security.run_semgrep) return { run: { tool: "semgrep", ran: false, summary: "semgrep disabled in .featureflow/config.json" }, findings: [] };
  targets = targets.filter((t) => existsSync(path.join(workspace, t)) && !t.includes("node_modules/"));
  if (!targets.length) return { run: { tool: "semgrep", ran: false, summary: "no changed files to scan" }, findings: [] };
  const which = await runCommand(["semgrep", "--version"], { cwd: workspace, timeoutMs: 30_000 });
  if (which.exit_code !== 0) return { run: { tool: "semgrep", ran: false, summary: `semgrep not available: ${which.spawn_error ?? excerpt(which.stderr, 200)}` }, findings: [] };
  const argv = ["semgrep", "scan", "--json", "--metrics=off", "--disable-version-check", "--quiet", "--exclude", "node_modules", "--exclude", "dist"];
  for (const c of config.security.semgrep_configs) argv.push("--config", c);
  argv.push("--", ...targets);
  const r = await runCommand(argv, { cwd: workspace, timeoutMs: config.security.semgrep_timeout_ms });
  const cmd = argv.join(" ");
  let parsed: { results?: any[]; errors?: any[] } | undefined;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    parsed = undefined;
  }
  if (!parsed || r.timed_out || (r.exit_code !== 0 && r.exit_code !== 1)) {
    return {
      run: {
        tool: "semgrep",
        ran: false,
        command: cmd,
        exit_code: r.exit_code,
        summary: `semgrep did not complete (exit ${r.exit_code}${r.timed_out ? ", timed out" : ""}): ${excerpt(r.stderr || r.stdout, 400)}`,
      },
      findings: [],
    };
  }
  const findings: RawFinding[] = (parsed.results ?? []).map((x) => ({
    severity: semgrepSeverity(x.extra?.severity),
    category: String(x.check_id ?? "semgrep"),
    location: `${x.path}:${x.start?.line ?? "?"}`,
    description: String(x.extra?.message ?? "").slice(0, 600),
    evidence: `semgrep rule ${x.check_id} matched at ${x.path}:${x.start?.line}`,
    remediation: "Review the matched code; see the semgrep rule documentation.",
    source: "semgrep",
    fingerprint: `semgrep:${x.check_id}:${x.path}:${x.start?.line}`,
  }));
  const errs = (parsed.errors ?? []).length;
  return {
    run: {
      tool: "semgrep",
      ran: true,
      command: cmd,
      exit_code: r.exit_code,
      findings_count: findings.length,
      summary: `semgrep ran on ${targets.length} changed files with configs ${config.security.semgrep_configs.join(", ")}: ${findings.length} findings${errs ? `, ${errs} scan errors` : ""}`,
    },
    findings,
  };
}

/** Run npm audit in every directory (of the changed files) that has a package-lock.json. */
export async function runNpmAuditForChanges(workspace: string, changedFiles: string[]): Promise<{ run: SecurityToolRun; findings: RawFinding[] }> {
  const dirs = [...new Set(changedFiles.map((f) => path.dirname(f)))].filter((d) => !d.includes("node_modules") && existsSync(path.join(workspace, d, "package-lock.json")));
  if (!dirs.length) return { run: { tool: "npm-audit", ran: false, summary: "no package-lock.json next to changed files; npm audit not run (nothing to audit or no lockfile)" }, findings: [] };
  const runs = await Promise.all(dirs.map((d) => runNpmAudit(path.join(workspace, d))));
  return {
    run: { tool: "npm-audit", ran: runs.every((r) => r.run.ran), command: `npm audit --json (in ${dirs.join(", ")})`, findings_count: runs.reduce((n, r) => n + r.findings.length, 0), summary: runs.map((r, i) => `${dirs[i]}: ${r.run.summary}`).join("; ") },
    findings: runs.flatMap((r, i) => r.findings.map((f) => ({ ...f, location: `${dirs[i]}: ${f.location}`, fingerprint: `${dirs[i]}:${f.fingerprint}` }))),
  };
}

export async function runNpmAudit(workspace: string): Promise<{ run: SecurityToolRun; findings: RawFinding[] }> {
  if (!existsSync(path.join(workspace, "package-lock.json")))
    return { run: { tool: "npm-audit", ran: false, summary: "no package-lock.json in workspace; npm audit not run" }, findings: [] };
  const argv = ["npm", "audit", "--json"];
  const r = await runCommand(argv, { cwd: workspace, timeoutMs: 120_000 });
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { run: { tool: "npm-audit", ran: false, command: argv.join(" "), exit_code: r.exit_code, summary: `npm audit output not parseable: ${excerpt(r.stderr || r.stdout, 300)}` }, findings: [] };
  }
  if (parsed.error)
    return { run: { tool: "npm-audit", ran: false, command: argv.join(" "), exit_code: r.exit_code, summary: `npm audit failed: ${JSON.stringify(parsed.error).slice(0, 300)}` }, findings: [] };
  const findings: RawFinding[] = [];
  for (const [name, v] of Object.entries<any>(parsed.vulnerabilities ?? {})) {
    const sev = (["critical", "high", "medium", "low", "info"].includes(v.severity) ? v.severity : v.severity === "moderate" ? "medium" : "info") as Severity;
    findings.push({
      severity: sev,
      category: "vulnerable-dependency",
      location: `dependency ${name}@${v.range ?? "?"}`,
      description: `npm audit reports a ${v.severity} vulnerability in ${name}`,
      evidence: `npm audit --json: ${name} severity=${v.severity} fixAvailable=${JSON.stringify(v.fixAvailable)}`,
      remediation: "Upgrade to a patched version (npm audit fix) or document an accepted risk.",
      source: "npm-audit",
      fingerprint: `npm-audit:${name}:${v.severity}`,
    });
  }
  const meta = parsed.metadata?.vulnerabilities ?? {};
  return { run: { tool: "npm-audit", ran: true, command: argv.join(" "), exit_code: r.exit_code, findings_count: findings.length, summary: `npm audit: ${JSON.stringify(meta)}` }, findings };
}

/** Regex secret patterns over the files changed on the feature branch. Not a full secret scanner. */
export function runSecretPatterns(workspace: string, changedFiles: string[]): { run: SecurityToolRun; findings: RawFinding[] } {
  const findings: RawFinding[] = [];
  let scanned = 0;
  for (const rel of changedFiles) {
    const abs = path.join(workspace, rel);
    if (!existsSync(abs) || rel.includes("node_modules/")) continue;
    try {
      if (statSync(abs).size > 1_000_000) continue;
    } catch {
      continue;
    }
    scanned++;
    const lines = readFileSync(abs, "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const p of SECRET_PATTERNS) {
        if (p.re.test(line))
          findings.push({
            severity: p.severity,
            category: `secret:${p.name}`,
            location: `${rel}:${i + 1}`,
            description: `possible ${p.name} committed in source`,
            evidence: `pattern ${p.name} matched at ${rel}:${i + 1} (value not logged)`,
            remediation: "Remove the secret, rotate it, and load it from the environment or a secret store.",
            source: "builtin-secret-patterns",
            fingerprint: `secret:${p.name}:${rel}:${i + 1}`,
          });
      }
    });
  }
  return {
    run: {
      tool: "builtin-secret-patterns",
      ran: true,
      findings_count: findings.length,
      summary: `regex secret patterns over ${scanned} changed files: ${findings.length} matches (a simple pattern check, not a full secret scanner)`,
    },
    findings,
  };
}
