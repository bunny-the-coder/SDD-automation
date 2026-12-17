import path from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AI_ENV_FILE, DEFAULT_ANTHROPIC_MODEL, type AiProviderName } from "../config.js";

/**
 * Deny rules that stop Claude Code's own file tools from opening the credentials file.
 * They cover Read/Edit; a determined shell command could still print it, so the file also
 * carries a warning and FeatureFlow never returns its values.
 */
export const AI_ENV_DENY_RULES = ["Read(./.featureflow/ai.env)", "Read(**/.featureflow/ai.env)", "Edit(./.featureflow/ai.env)", "Edit(**/.featureflow/ai.env)"];

const HEADER = `# FeatureFlow AI settings and credentials.
# You fill this file in yourself, in your editor. Do not paste keys into the chat.
# FeatureFlow reads it on every AI call; tool output only ever says whether a value is set.
# Claude Code is denied Read/Edit access to this file (.claude/settings.local.json),
# and the file is excluded from git (.git/info/exclude). Never commit it.
`;

function template(provider: AiProviderName, model?: string): string {
  const lines = [HEADER, `AI_PROVIDER=${provider}`];
  if (provider === "anthropic") {
    lines.push(
      `AI_MODEL=${model ?? DEFAULT_ANTHROPIC_MODEL}`,
      "",
      "# Credentials: set ONE of these. Leave both empty if they are already in your environment",
      "# (for example a Codespace that provides ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL).",
      "ANTHROPIC_API_KEY=",
      "ANTHROPIC_AUTH_TOKEN=",
      "# Optional: a gateway/proxy base URL.",
      "ANTHROPIC_BASE_URL=",
    );
  } else if (provider === "ollama") {
    lines.push(`AI_MODEL=${model ?? ""}`, "OLLAMA_BASE_URL=http://localhost:11434");
  } else {
    lines.push("# AI assistance is off. Every workflow feature works without it.");
  }
  return lines.join("\n") + "\n";
}

/** Replace or append KEY=value lines, leaving every other line (including secrets) untouched. */
function setKeys(text: string, values: Record<string, string>): string {
  const lines = text.split("\n");
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*(export\\s+)?${k}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.splice(lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length, 0, `${k}=${v}`);
  }
  return lines.join("\n");
}

/** Add deny rules to <root>/.claude/settings.local.json (a personal, uncommitted settings file). */
export function denyClaudeAccess(root: string): { file: string; added: string[]; error?: string } {
  const file = path.join(root, ".claude", "settings.local.json");
  let settings: { permissions?: { deny?: string[] } } & Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      return { file, added: [], error: `could not parse ${file} (${(e as Error).message}); add these deny rules by hand: ${AI_ENV_DENY_RULES.join(", ")}` };
    }
  }
  settings.permissions ??= {};
  settings.permissions.deny ??= [];
  const added = AI_ENV_DENY_RULES.filter((r) => !settings.permissions!.deny!.includes(r));
  if (added.length) {
    settings.permissions.deny.push(...added);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  }
  return { file, added };
}

export async function setupAiEnv(root: string, provider: AiProviderName, model?: string) {
  const file = path.join(root, AI_ENV_FILE);
  mkdirSync(path.dirname(file), { recursive: true });
  const existed = existsSync(file);
  if (existed) {
    const values: Record<string, string> = { AI_PROVIDER: provider };
    if (model) values.AI_MODEL = model;
    else if (provider === "anthropic" && !/^\s*AI_MODEL\s*=\s*\S/m.test(readFileSync(file, "utf8"))) values.AI_MODEL = DEFAULT_ANTHROPIC_MODEL;
    writeFileSync(file, setKeys(readFileSync(file, "utf8"), values));
  } else {
    writeFileSync(file, template(provider, model), { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  const deny = denyClaudeAccess(root);
  const inEnv = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"].filter((k) => !!process.env[k]);
  return {
    file,
    action: existed ? "updated AI_PROVIDER/AI_MODEL only; other lines (credentials) left untouched" : "created from template",
    provider,
    model: provider === "anthropic" ? (model ?? DEFAULT_ANTHROPIC_MODEL) : model,
    permissions: "file mode 600 (owner only); excluded from git via .git/info/exclude",
    claude_access: deny.error ? `NOT blocked: ${deny.error}` : `Read/Edit denied in ${deny.file}${deny.added.length ? "" : " (rules were already there)"}`,
    credentials_already_in_environment: provider === "anthropic" ? inEnv : [],
    next_step:
      provider === "none"
        ? "Nothing to fill in. AI assistance is off."
        : provider === "anthropic" && inEnv.some((k) => k !== "ANTHROPIC_BASE_URL")
          ? "Credentials are already in the environment; the user does not need to edit the file. Run ai_get_provider_status to check."
          : `Ask the user to open ${AI_ENV_FILE} in their own editor, fill in the credential line(s), save, then run ai_get_provider_status. Do not read the file and do not ask for the key in chat.`,
    note: "Claude Code needs a restart (or /permissions reload) for new deny rules to take effect in an already-running session.",
  };
}
