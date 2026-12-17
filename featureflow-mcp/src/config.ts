import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

/** Executables the quality gate may run. Commands are argv arrays and never pass through a shell. */
export const ALLOWED_EXECUTABLES = ["npm", "npx", "node", "pnpm", "yarn", "tsc", "vitest", "jest", "pytest", "python3", "go", "cargo", "make"];

export const QualityCommandSchema = z.object({
  name: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  argv: z.array(z.string().min(1).max(200)).min(1).max(30),
  cwd: z.string().default("."),
  timeout_ms: z.number().int().min(1000).max(1_800_000).default(300_000),
  required: z.boolean().default(true),
  /** Only run if this file exists in the feature worktree (relative path). */
  when_file_exists: z.string().optional(),
  /** Counts as a test command: at least one must actually run for the gate to pass. */
  is_test: z.boolean().default(false),
  /** End-to-end test command (e.g. Playwright, or HTTP flows against a started app). Also counts as a test. */
  is_e2e: z.boolean().default(false),
  /** Read coverage produced by this command and optionally enforce minimums (percent). */
  coverage: z
    .object({
      /** stdout: parse the "all files" row printed by node --test --experimental-test-coverage, jest/vitest/c8 text reporters.
       *  istanbul-summary: coverage-summary.json (json-summary reporter). lcov: an lcov.info file. */
      source: z.enum(["stdout", "istanbul-summary", "lcov"]).default("stdout"),
      file: z.string().optional(),
      min_lines: z.number().min(0).max(100).optional(),
      min_branches: z.number().min(0).max(100).optional(),
    })
    .optional(),
});
export type QualityCommand = z.infer<typeof QualityCommandSchema>;

export const ConfigSchema = z.object({
  schema_version: z.literal(1).default(1),
  default_max_attempts: z.number().int().min(1).max(10).default(3),
  quality_profiles: z.record(z.string(), z.array(QualityCommandSchema)).default({}),
  /** Project-wide quality policy applied to every profile run. */
  policy: z
    .object({
      require_e2e: z.boolean().default(false),
      min_line_coverage: z.number().min(0).max(100).optional(),
    })
    .default({ require_e2e: false }),
  security: z
    .object({
      run_semgrep: z.boolean().default(true),
      semgrep_configs: z.array(z.string()).default(["p/owasp-top-ten", "p/secrets"]),
      semgrep_timeout_ms: z.number().int().default(300_000),
      run_npm_audit: z.boolean().default(true),
    })
    .default({ run_semgrep: true, semgrep_configs: ["p/owasp-top-ten", "p/secrets"], semgrep_timeout_ms: 300_000, run_npm_audit: true }),
});
export type FeatureflowConfig = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: FeatureflowConfig = ConfigSchema.parse({
  quality_profiles: {
    default: [
      { name: "install", argv: ["npm", "install", "--no-audit", "--no-fund"], when_file_exists: "package.json", timeout_ms: 300_000 },
      { name: "test", argv: ["npm", "test"], when_file_exists: "package.json", is_test: true },
      { name: "typecheck", argv: ["npm", "run", "--if-present", "typecheck"], when_file_exists: "package.json" },
      { name: "lint", argv: ["npm", "run", "--if-present", "lint"], when_file_exists: "package.json" },
      { name: "build", argv: ["npm", "run", "--if-present", "build"], when_file_exists: "package.json" },
    ],
  },
});

export function configPath(root: string): string {
  return path.join(root, ".featureflow", "config.json");
}

export function loadConfig(root: string): FeatureflowConfig {
  const p = configPath(root);
  if (!existsSync(p)) return DEFAULT_CONFIG;
  return ConfigSchema.parse(JSON.parse(readFileSync(p, "utf8")));
}

export function validateCommand(cmd: QualityCommand): string | undefined {
  const exe = cmd.argv[0];
  if (!ALLOWED_EXECUTABLES.includes(exe)) return `executable '${exe}' is not in the allowlist (${ALLOWED_EXECUTABLES.join(", ")})`;
  if (cmd.cwd.startsWith("/") || cmd.cwd.split(/[\\/]/).includes("..")) return `cwd '${cmd.cwd}' must be relative and inside the workspace`;
  return undefined;
}

export interface AiConfig {
  provider: "none" | "ollama";
  baseUrl: string;
  model?: string;
  timeoutMs: number;
}

export function loadAiConfig(env = process.env): AiConfig {
  const provider = env.AI_PROVIDER === "ollama" ? "ollama" : "none";
  return {
    provider,
    baseUrl: env.OLLAMA_BASE_URL || "http://localhost:11434",
    model: env.OLLAMA_MODEL || undefined,
    timeoutMs: Number(env.OLLAMA_TIMEOUT_MS) || 60_000,
  };
}
