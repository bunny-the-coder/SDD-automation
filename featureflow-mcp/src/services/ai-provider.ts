import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { AiConfig, AiProviderName } from "../config.js";

export const FEEDBACK_LABELS = ["change_request", "bug", "clarification", "accepted", "deferred"] as const;

export const FeedbackClassificationSchema = z.object({
  classification: z.enum(FEEDBACK_LABELS),
  summary: z.string().min(1).max(600),
  suggested_plan_changes: z.array(z.string().max(300)).max(10).default([]),
});
export type FeedbackClassification = z.infer<typeof FeedbackClassificationSchema>;

/** Shape sent to the model as the structured-output format (constraints are checked afterwards). */
const FeedbackOutputShape = z.object({
  classification: z.enum(FEEDBACK_LABELS),
  summary: z.string(),
  suggested_plan_changes: z.array(z.string()),
});

export interface AiCallOutcome<T> {
  ok: boolean;
  provider: string;
  model?: string;
  operation: string;
  duration_ms: number;
  value?: T;
  error?: string;
}

export interface AiProviderStatus {
  provider: AiProviderName;
  endpoint?: string;
  reachable?: boolean;
  configured_model?: string;
  model_installed?: boolean;
  installed_models?: string[];
  /** Where each setting came from, by key name only. Values are never returned. */
  settings_from?: Record<string, string>;
  credentials?: string;
  note: string;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const PROMPT = (featureContext: string, feedback: string) =>
  `Classify user feedback on a software feature demo.\n` +
  `Labels: change_request (wants different behaviour), bug (something broken or acceptance criterion failed), ` +
  `clarification (question/scope interpretation), accepted (satisfied as-is), deferred (later, not now).\n` +
  `Feature context:\n${featureContext.slice(0, 2000)}\n\nFeedback:\n${feedback.slice(0, 4000)}\n\nRespond with JSON only.`;

/** Turn an SDK error into a short message that never includes credentials. */
function describeAnthropicError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "credentials were rejected (401): check the key/token in .featureflow/ai.env or the environment";
  if (e instanceof Anthropic.PermissionDeniedError) return "permission denied (403) for this key/model";
  if (e instanceof Anthropic.NotFoundError) return "not found (404): check AI_MODEL and ANTHROPIC_BASE_URL";
  if (e instanceof Anthropic.RateLimitError) return "rate limited (429): try again later";
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "request timed out";
  if (e instanceof Anthropic.APIConnectionError) return "could not connect to the API endpoint";
  if (e instanceof Anthropic.APIError) return `API error ${e.status ?? ""}`.trim();
  const msg = (e as Error)?.message ?? String(e);
  return /api[_-]?key|auth/i.test(msg) ? "no Anthropic credentials found (set them in .featureflow/ai.env or the environment)" : msg.slice(0, 300);
}

/**
 * Optional AI assistance. Output is untrusted and schema-validated; it never
 * drives scheduling, approvals or merges.
 */
export class AiProvider {
  constructor(readonly cfg: AiConfig) {}

  private anthropic(): Anthropic {
    return new Anthropic({
      // Undefined means: let the SDK read ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL from the environment.
      apiKey: this.cfg.apiKey ?? (this.cfg.authToken ? null : undefined),
      authToken: this.cfg.authToken,
      baseURL: this.cfg.baseUrl,
      timeout: this.cfg.timeoutMs,
      maxRetries: 1,
    });
  }

  private credentialSummary(): string {
    const s = this.cfg.sources;
    const parts = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].filter((k) => s[k]).map((k) => `${k} set (${s[k]})`);
    return parts.length ? parts.join(", ") : "no ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN found in .featureflow/ai.env or the environment";
  }

  async status(): Promise<AiProviderStatus> {
    const settings_from = this.cfg.sources;
    if (this.cfg.provider === "none")
      return { provider: "none", settings_from, note: "AI assistance is off. Every workflow feature works without it. Use ai_setup_provider to turn it on." };
    if (this.cfg.provider === "anthropic") {
      const base = { provider: "anthropic" as const, endpoint: this.cfg.baseUrl ?? "https://api.anthropic.com (default)", configured_model: this.cfg.model, settings_from, credentials: this.credentialSummary() };
      try {
        // Model lookup is free and checks both the credentials and the model id.
        await this.anthropic().models.retrieve(this.cfg.model!);
        return { ...base, reachable: true, model_installed: true, note: "ready" };
      } catch (e) {
        if (e instanceof Anthropic.NotFoundError) return { ...base, reachable: true, model_installed: false, note: `model '${this.cfg.model}' was not found (or the gateway does not offer model lookup)` };
        return { ...base, reachable: false, note: describeAnthropicError(e) };
      }
    }
    try {
      const tags = (await fetchJson(`${this.cfg.baseUrl}/api/tags`, {}, 5000)) as { models?: { name: string }[] };
      const names = (tags.models ?? []).map((m) => m.name);
      return {
        provider: "ollama",
        endpoint: this.cfg.baseUrl,
        reachable: true,
        configured_model: this.cfg.model,
        model_installed: this.cfg.model ? names.includes(this.cfg.model) : false,
        installed_models: names,
        settings_from,
        note: this.cfg.model ? (names.includes(this.cfg.model) ? "ready" : "configured model is not installed") : "AI_MODEL is not set",
      };
    } catch (e) {
      return { provider: "ollama", endpoint: this.cfg.baseUrl, reachable: false, configured_model: this.cfg.model, settings_from, note: `endpoint unreachable: ${(e as Error).message}` };
    }
  }

  async classifyFeedback(feedback: string, featureContext: string): Promise<AiCallOutcome<FeedbackClassification>> {
    const started = Date.now();
    const base = { provider: this.cfg.provider, model: this.cfg.model, operation: "classify_feedback" };
    const done = (raw: unknown): AiCallOutcome<FeedbackClassification> => {
      const parsed = FeedbackClassificationSchema.safeParse(raw);
      if (!parsed.success) return { ...base, ok: false, duration_ms: Date.now() - started, error: `model output failed schema validation: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
      return { ...base, ok: true, duration_ms: Date.now() - started, value: parsed.data };
    };
    if (this.cfg.provider === "none" || !this.cfg.model)
      return { ...base, ok: false, duration_ms: 0, error: "AI provider not configured (run ai_setup_provider)" };

    if (this.cfg.provider === "anthropic") {
      try {
        const res = await this.anthropic().messages.parse({
          model: this.cfg.model,
          max_tokens: 4096,
          output_config: { effort: "low", format: zodOutputFormat(FeedbackOutputShape) },
          messages: [{ role: "user", content: PROMPT(featureContext, feedback) }],
        });
        if (res.stop_reason === "refusal") return { ...base, ok: false, duration_ms: Date.now() - started, error: "the model declined this request" };
        if (!res.parsed_output) return { ...base, ok: false, duration_ms: Date.now() - started, error: `no parseable output (stop_reason ${res.stop_reason})` };
        return done(res.parsed_output);
      } catch (e) {
        return { ...base, ok: false, duration_ms: Date.now() - started, error: describeAnthropicError(e) };
      }
    }

    const schema = {
      type: "object",
      properties: {
        classification: { type: "string", enum: [...FEEDBACK_LABELS] },
        summary: { type: "string" },
        suggested_plan_changes: { type: "array", items: { type: "string" } },
      },
      required: ["classification", "summary", "suggested_plan_changes"],
    };
    try {
      const body = { model: this.cfg.model, stream: false, format: schema, options: { temperature: 0 }, messages: [{ role: "user", content: PROMPT(featureContext, feedback) }] };
      const res = (await fetchJson(`${this.cfg.baseUrl}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, this.cfg.timeoutMs)) as {
        message?: { content?: string };
      };
      let raw: unknown;
      try {
        raw = JSON.parse(res.message?.content ?? "");
      } catch {
        return { ...base, ok: false, duration_ms: Date.now() - started, error: "model returned non-JSON output" };
      }
      return done(raw);
    } catch (e) {
      return { ...base, ok: false, duration_ms: Date.now() - started, error: (e as Error).name === "AbortError" ? `timed out after ${this.cfg.timeoutMs}ms` : (e as Error).message };
    }
  }
}
