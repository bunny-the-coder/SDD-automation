import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

/** Executables the quality gate may run. Commands are argv arrays and never pass through a shell. */
export const ALLOWED_EXECUTABLES = [
  // JavaScript / TypeScript
  "npm", "npx", "node", "pnpm", "yarn", "bun", "tsc", "vitest", "jest",
  // Python
  "python3", "python", "pytest", "uv", "poetry", "pip", "pip3", "coverage", "tox",
  // Java / JVM
  "mvn", "./mvnw", "gradle", "./gradlew", "java", "javac",
  // Other
  "go", "cargo", "make", "dotnet",
];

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
  /** Read coverage produced by this command and optionally enforce minimums (percent). */
  coverage: z
    .object({
      /** stdout: the summary row printed by node --test --experimental-test-coverage, jest/vitest/c8 ("All files")
       *  or pytest-cov / coverage.py ("TOTAL").
       *  istanbul-summary: coverage/coverage-summary.json. lcov: coverage/lcov.info.
       *  cobertura: coverage.xml (pytest --cov-report=xml, coverage xml, many JVM tools).
       *  jacoco: target/site/jacoco/jacoco.xml (Maven) or build/reports/jacoco/test/jacocoTestReport.xml (Gradle). */
      source: z.enum(["stdout", "istanbul-summary", "lcov", "cobertura", "jacoco"]).default("stdout"),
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
      min_line_coverage: z.number().min(0).max(100).optional(),
    })
    .default({}),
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

/**
 * Starting quality profile, detected from the project's build files. Commands for stacks that are not
 * present are guarded by when_file_exists, so a repo that is still empty gets a working profile once
 * the first build file appears. Claude adjusts it with the user (coverage, extra checks).
 */
export function defaultConfigFor(root: string): FeatureflowConfig {
  const has = (f: string) => existsSync(path.join(root, f));
  const cmds: Record<string, unknown>[] = [
    // JavaScript / TypeScript
    { name: "install", argv: ["npm", "install", "--no-audit", "--no-fund"], when_file_exists: "package.json", timeout_ms: 300_000 },
    { name: "test", argv: ["npm", "test"], when_file_exists: "package.json", is_test: true },
    { name: "typecheck", argv: ["npm", "run", "--if-present", "typecheck"], when_file_exists: "package.json" },
    { name: "lint", argv: ["npm", "run", "--if-present", "lint"], when_file_exists: "package.json" },
    { name: "build", argv: ["npm", "run", "--if-present", "build"], when_file_exists: "package.json" },
  ];
  // Python
  if (has("requirements.txt")) cmds.push({ name: "py-install", argv: ["python3", "-m", "pip", "install", "-r", "requirements.txt"], when_file_exists: "requirements.txt", timeout_ms: 600_000 });
  cmds.push({ name: "py-test", argv: ["python3", "-m", "pytest", "-q"], when_file_exists: has("pyproject.toml") || !has("requirements.txt") ? "pyproject.toml" : "requirements.txt", is_test: true });
  // Java: prefer the project's wrapper when it has one
  cmds.push({ name: "maven-test", argv: [has("mvnw") ? "./mvnw" : "mvn", "-B", "verify"], when_file_exists: "pom.xml", is_test: true, timeout_ms: 1_200_000 });
  const gradleFile = has("build.gradle.kts") ? "build.gradle.kts" : "build.gradle";
  cmds.push({ name: "gradle-test", argv: [has("gradlew") ? "./gradlew" : "gradle", "test"], when_file_exists: gradleFile, is_test: true, timeout_ms: 1_200_000 });
  return ConfigSchema.parse({ quality_profiles: { default: cmds } });
}

export const DEFAULT_CONFIG: FeatureflowConfig = defaultConfigFor("/nonexistent-featureflow-root");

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

export const AI_PROVIDERS = ["none", "anthropic", "ollama"] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

/** Credentials file the user fills in by hand. FeatureFlow reads it; it is never echoed in tool output. */
export const AI_ENV_FILE = ".featureflow/ai.env";
/** Keys FeatureFlow reads from ai.env. Anything else in the file is ignored. */
export const AI_ENV_KEYS = ["AI_PROVIDER", "AI_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OLLAMA_BASE_URL", "OLLAMA_MODEL", "AI_TIMEOUT_MS"] as const;
export const AI_SECRET_KEYS = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

export interface AiConfig {
  provider: AiProviderName;
  model?: string;
  /** Ollama endpoint, or a custom Anthropic base URL. */
  baseUrl?: string;
  timeoutMs: number;
  /** Anthropic credentials (only when they come from ai.env; otherwise the SDK uses the process environment). */
  apiKey?: string;
  authToken?: string;
  /** Where each setting came from, by key name only (never values). */
  sources: Record<string, "ai.env" | "environment">;
}

/** Parse KEY=VALUE lines (# comments, optional quotes). Only known keys are kept. */
export function parseAiEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m || !(AI_ENV_KEYS as readonly string[]).includes(m[1])) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) out[m[1]] = v;
  }
  return out;
}

/**
 * AI settings: .featureflow/ai.env (if present) overrides the process environment.
 * Read on every call, so edits to the file apply without restarting the server.
 */
export function loadAiConfig(root?: string, env: NodeJS.ProcessEnv = process.env): AiConfig {
  const file = root && existsSync(path.join(root, AI_ENV_FILE)) ? parseAiEnv(readFileSync(path.join(root, AI_ENV_FILE), "utf8")) : {};
  const sources: Record<string, "ai.env" | "environment"> = {};
  const get = (k: string): string | undefined => {
    if (file[k]) {
      sources[k] = "ai.env";
      return file[k];
    }
    if (env[k]) {
      sources[k] = "environment";
      return env[k];
    }
    return undefined;
  };
  const p = get("AI_PROVIDER");
  const provider: AiProviderName = p === "anthropic" || p === "ollama" ? p : "none";
  const timeoutMs = Number(get("AI_TIMEOUT_MS") ?? get("OLLAMA_TIMEOUT_MS")) || 60_000;
  if (provider === "ollama")
    return { provider, model: get("AI_MODEL") ?? get("OLLAMA_MODEL"), baseUrl: get("OLLAMA_BASE_URL") ?? "http://localhost:11434", timeoutMs, sources };
  if (provider === "anthropic") {
    const cfg: AiConfig = { provider, model: get("AI_MODEL") ?? DEFAULT_ANTHROPIC_MODEL, baseUrl: get("ANTHROPIC_BASE_URL"), timeoutMs, sources };
    // Only pass credentials explicitly when they come from ai.env; environment credentials are resolved by the SDK.
    const apiKey = get("ANTHROPIC_API_KEY");
    const authToken = get("ANTHROPIC_AUTH_TOKEN");
    if (sources.ANTHROPIC_API_KEY === "ai.env") cfg.apiKey = apiKey;
    if (sources.ANTHROPIC_AUTH_TOKEN === "ai.env") cfg.authToken = authToken;
    return cfg;
  }
  return { provider: "none", timeoutMs, sources };
}
