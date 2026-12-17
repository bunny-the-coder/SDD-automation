import { promises as fsp, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FeatureflowEvent, FeatureflowState, FeedbackEntry, Plan } from "../domain/types.js";

export class FeatureflowError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const nowIso = () => new Date().toISOString();

export type EmitInput = Omit<FeatureflowEvent, "seq" | "at" | "project_id">;

export interface MutationContext {
  state: FeatureflowState;
  plan?: Plan;
  emit(e: EmitInput): void;
  setPlan(plan: Plan): void;
}

const LOCK_STALE_MS = 120_000;
const LOCK_WAIT_MS = 30_000;

/**
 * File-backed store for .featureflow/. State and plan are written atomically
 * (temp file + rename). Mutations are serialised in-process and guarded by an
 * O_EXCL lock file across processes. Events are appended to events.jsonl.
 */
export class StateStore {
  readonly dir: string;
  readonly statePath: string;
  readonly planPath: string;
  readonly eventsPath: string;
  readonly feedbackJsonPath: string;
  readonly lockPath: string;
  private queue: Promise<unknown> = Promise.resolve();
  /** Called after every committed mutation (e.g. to regenerate status.md). Errors are ignored. */
  afterCommit?: () => void;

  constructor(readonly root: string) {
    this.dir = path.join(root, ".featureflow");
    this.statePath = path.join(this.dir, "state.json");
    this.planPath = path.join(this.dir, "plan.json");
    this.eventsPath = path.join(this.dir, "events.jsonl");
    this.feedbackJsonPath = path.join(this.dir, "feedback.json");
    this.lockPath = path.join(this.dir, "state.lock");
  }

  exists(): boolean {
    return existsSync(this.statePath);
  }

  private readJson<T>(file: string, label: string): T | undefined {
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    try {
      return JSON.parse(text) as T;
    } catch (e) {
      throw new FeatureflowError(
        "state_corrupt",
        `${label} at ${file} is not valid JSON (${(e as Error).message}). It was left untouched; fix or move it aside, then retry.`,
      );
    }
  }

  readState(): FeatureflowState | undefined {
    const s = this.readJson<FeatureflowState>(this.statePath, "state.json");
    if (s && s.schema_version !== 1)
      throw new FeatureflowError("state_version", `unsupported state schema_version ${String((s as { schema_version?: unknown }).schema_version)}`);
    return s;
  }

  requireState(): FeatureflowState {
    const s = this.readState();
    if (!s) throw new FeatureflowError("not_initialised", "FeatureFlow is not initialised here; call sdd_init_project first");
    return s;
  }

  readPlan(): Plan | undefined {
    return this.readJson<Plan>(this.planPath, "plan.json");
  }

  readFeedback(): FeedbackEntry[] {
    return this.readJson<FeedbackEntry[]>(this.feedbackJsonPath, "feedback.json") ?? [];
  }

  async writeAtomic(file: string, content: string): Promise<void> {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fsp.writeFile(tmp, content, "utf8");
    await fsp.rename(tmp, file);
  }

  readEvents(sinceSeq = 0, limit = 50): FeatureflowEvent[] {
    if (!existsSync(this.eventsPath)) return [];
    const lines = readFileSync(this.eventsPath, "utf8").split("\n").filter(Boolean);
    const events: FeatureflowEvent[] = [];
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as FeatureflowEvent;
        if (e.seq > sinceSeq) events.push(e);
      } catch {
        // a torn trailing line must not break status reads
      }
    }
    return events.slice(-limit);
  }

  private async acquireLock(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const start = Date.now();
    for (;;) {
      try {
        const fh = await fsp.open(this.lockPath, "wx");
        await fh.writeFile(JSON.stringify({ pid: process.pid, at: nowIso() }));
        await fh.close();
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          const st = await fsp.stat(this.lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            await fsp.rm(this.lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - start > LOCK_WAIT_MS)
          throw new FeatureflowError("lock_timeout", `could not acquire ${this.lockPath} within ${LOCK_WAIT_MS}ms`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  private async releaseLock(): Promise<void> {
    await fsp.rm(this.lockPath, { force: true });
  }

  /** Serialise a state mutation. `fn` sees fresh state; nothing is written if it throws. */
  mutate<T>(fn: (ctx: MutationContext) => Promise<T> | T, opts: { allowUninitialised?: boolean; initial?: FeatureflowState } = {}): Promise<T> {
    const run = async () => {
      await this.acquireLock();
      try {
        let state = this.readState();
        if (!state) {
          if (!opts.initial) throw new FeatureflowError("not_initialised", "FeatureFlow is not initialised here; call sdd_init_project first");
          state = opts.initial;
        }
        let plan = this.readPlan();
        let planChanged = false;
        const pending: EmitInput[] = [];
        const ctx: MutationContext = {
          state,
          plan,
          emit: (e) => pending.push(e),
          setPlan: (p) => {
            plan = p;
            ctx.plan = p;
            planChanged = true;
          },
        };
        const result = await fn(ctx);
        const at = nowIso();
        const events: FeatureflowEvent[] = pending.map((e) => ({
          seq: ++state!.last_event_seq,
          at,
          project_id: state!.project_id,
          actor: "mcp",
          ...e,
        }));
        state.updated_at = at;
        if (planChanged && plan) await this.writeAtomic(this.planPath, JSON.stringify(plan, null, 2) + "\n");
        await this.writeAtomic(this.statePath, JSON.stringify(state, null, 2) + "\n");
        if (events.length) await fsp.appendFile(this.eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
        try {
          this.afterCommit?.();
        } catch {
          // status rendering must never break a state change
        }
        return result;
      } finally {
        await this.releaseLock();
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p as Promise<T>;
  }
}
