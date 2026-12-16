import { spawn } from "node:child_process";

export interface RunResult {
  argv: string[];
  cwd: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  spawn_error?: string;
}

const MAX_CAPTURE = 1_000_000;

/** Environment passed to child processes: drop obvious secret-bearing variables. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

/**
 * Run a program with an argument array (never through a shell), with a hard timeout.
 * Never throws for non-zero exits; callers inspect exit_code.
 */
export function runCommand(argv: string[], opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<RunResult> {
  const [cmd, ...args] = argv;
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? childEnv(), shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += d.toString("utf8");
    });
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ argv, cwd: opts.cwd, exit_code: code, timed_out: timedOut, duration_ms: Date.now() - started, stdout, stderr, spawn_error: spawnError });
    };
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));
  });
}

/** Keep the tail of long output (where test summaries usually are) and strip ANSI codes. */
export function excerpt(text: string, max = 2000): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return clean.length <= max ? clean : `…[truncated ${clean.length - max} chars]…\n` + clean.slice(-max);
}
