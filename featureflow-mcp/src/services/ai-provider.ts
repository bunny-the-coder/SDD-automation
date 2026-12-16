import { z } from "zod";
import type { AiConfig } from "../config.js";

export const FEEDBACK_LABELS = ["change_request", "bug", "clarification", "accepted", "deferred"] as const;

export const FeedbackClassificationSchema = z.object({
  classification: z.enum(FEEDBACK_LABELS),
  summary: z.string().min(1).max(600),
  suggested_plan_changes: z.array(z.string().max(300)).max(10).default([]),
});
export type FeedbackClassification = z.infer<typeof FeedbackClassificationSchema>;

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
  provider: "none" | "ollama";
  endpoint?: string;
  reachable?: boolean;
  configured_model?: string;
  model_installed?: boolean;
  installed_models?: string[];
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

/**
 * Optional local-AI assistance. Output is untrusted and schema-validated; it never
 * drives scheduling, approvals or merges.
 */
export class AiProvider {
  constructor(readonly cfg: AiConfig) {}

  async status(): Promise<AiProviderStatus> {
    if (this.cfg.provider === "none")
      return { provider: "none", note: "AI assistance disabled (AI_PROVIDER is not 'ollama'). All deterministic workflow features work without it." };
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
        note: this.cfg.model ? (names.includes(this.cfg.model) ? "ready" : "configured model is not installed") : "OLLAMA_MODEL is not set",
      };
    } catch (e) {
      return { provider: "ollama", endpoint: this.cfg.baseUrl, reachable: false, configured_model: this.cfg.model, note: `endpoint unreachable: ${(e as Error).message}` };
    }
  }

  async classifyFeedback(feedback: string, featureContext: string): Promise<AiCallOutcome<FeedbackClassification>> {
    const started = Date.now();
    const base = { provider: this.cfg.provider, model: this.cfg.model, operation: "classify_feedback" };
    if (this.cfg.provider !== "ollama" || !this.cfg.model)
      return { ...base, ok: false, duration_ms: 0, error: "AI provider not configured (set AI_PROVIDER=ollama and OLLAMA_MODEL)" };
    const schema = {
      type: "object",
      properties: {
        classification: { type: "string", enum: [...FEEDBACK_LABELS] },
        summary: { type: "string" },
        suggested_plan_changes: { type: "array", items: { type: "string" } },
      },
      required: ["classification", "summary", "suggested_plan_changes"],
    };
    const prompt =
      `Classify user feedback on a software feature demo.\n` +
      `Labels: change_request (wants different behaviour), bug (something broken or acceptance criterion failed), ` +
      `clarification (question/scope interpretation), accepted (satisfied as-is), deferred (later, not now).\n` +
      `Feature context:\n${featureContext.slice(0, 2000)}\n\nFeedback:\n${feedback.slice(0, 4000)}\n\nRespond with JSON only.`;
    try {
      const body = { model: this.cfg.model, stream: false, format: schema, options: { temperature: 0 }, messages: [{ role: "user", content: prompt }] };
      const res = (await fetchJson(`${this.cfg.baseUrl}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, this.cfg.timeoutMs)) as {
        message?: { content?: string };
      };
      let raw: unknown;
      try {
        raw = JSON.parse(res.message?.content ?? "");
      } catch {
        return { ...base, ok: false, duration_ms: Date.now() - started, error: "model returned non-JSON output" };
      }
      const parsed = FeedbackClassificationSchema.safeParse(raw);
      if (!parsed.success) return { ...base, ok: false, duration_ms: Date.now() - started, error: `model output failed schema validation: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
      return { ...base, ok: true, duration_ms: Date.now() - started, value: parsed.data };
    } catch (e) {
      return { ...base, ok: false, duration_ms: Date.now() - started, error: (e as Error).name === "AbortError" ? `timed out after ${this.cfg.timeoutMs}ms` : (e as Error).message };
    }
  }
}
