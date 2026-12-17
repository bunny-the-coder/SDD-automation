import { PlanInputSchema, type PlanInput } from "./types.js";

export interface ValidationIssue {
  code: string;
  message: string;
  path?: string;
}

export interface PlanValidation {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  feature_count: number;
  task_count: number;
  /** Topological order of task IDs (only when the graph is acyclic). */
  topological_order?: string[];
}

/**
 * Deterministic plan validation: schema, duplicate IDs, feature/task references,
 * self-dependencies, unknown dependencies, cycles and acceptance criteria.
 */
export function validatePlan(raw: unknown): PlanValidation & { plan?: PlanInput } {
  const parsed = PlanInputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((i) => ({ code: "schema", message: i.message, path: i.path.join(".") })),
      warnings: [],
      feature_count: 0,
      task_count: 0,
    };
  }
  const plan = parsed.data;
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const featureIds = new Set<string>();
  for (const f of plan.features) {
    if (featureIds.has(f.id)) errors.push({ code: "duplicate_feature", message: `duplicate feature id ${f.id}`, path: f.id });
    featureIds.add(f.id);
    if (f.acceptance_criteria.length === 0)
      errors.push({ code: "missing_acceptance", message: `feature ${f.id} has no acceptance criteria`, path: f.id });
    if (f.tasks.length === 0) errors.push({ code: "empty_feature", message: `feature ${f.id} has no tasks`, path: f.id });
    if (f.test_commands.length === 0 && !f.test_strategy)
      warnings.push({ code: "no_test_strategy", message: `feature ${f.id} has no test strategy or test commands`, path: f.id });
    if (f.tasks.length && !f.tasks.some((t) => t.kind === "e2e"))
      warnings.push({ code: "no_e2e_task", message: `feature ${f.id} has no end-to-end test task (task kind "e2e")`, path: f.id });
    if (f.security_considerations.length === 0)
      warnings.push({ code: "no_security", message: `feature ${f.id} lists no security considerations`, path: f.id });
  }

  // feature ordering: a feature may only depend on features listed before it (features merge sequentially)
  plan.features.forEach((f, idx) => {
    for (const dep of f.depends_on_features) {
      if (dep === f.id) errors.push({ code: "self_dependency", message: `feature ${f.id} depends on itself`, path: f.id });
      else if (!featureIds.has(dep))
        errors.push({ code: "unknown_feature", message: `feature ${f.id} depends on unknown feature ${dep}`, path: f.id });
      else if (plan.features.findIndex((x) => x.id === dep) > idx)
        errors.push({ code: "feature_order", message: `feature ${f.id} depends on ${dep}, which is ordered after it`, path: f.id });
    }
  });

  const taskFeature = new Map<string, string>();
  for (const f of plan.features) {
    for (const t of f.tasks) {
      if (taskFeature.has(t.id)) errors.push({ code: "duplicate_task", message: `duplicate task id ${t.id}`, path: t.id });
      taskFeature.set(t.id, f.id);
      if (!t.id.startsWith(`${f.id}-`))
        errors.push({ code: "invalid_feature_reference", message: `task ${t.id} is listed under ${f.id} but its id prefix differs`, path: t.id });
      if (t.acceptance_criteria.length === 0)
        errors.push({ code: "missing_acceptance", message: `task ${t.id} has no acceptance criteria`, path: t.id });
      if (!t.test_instructions)
        warnings.push({ code: "no_test_instructions", message: `task ${t.id} has no test instructions`, path: t.id });
    }
  }

  for (const f of plan.features) {
    for (const t of f.tasks) {
      for (const dep of t.depends_on) {
        if (dep === t.id) errors.push({ code: "self_dependency", message: `task ${t.id} depends on itself`, path: t.id });
        else if (!taskFeature.has(dep))
          errors.push({ code: "unknown_dependency", message: `task ${t.id} depends on unknown task ${dep}`, path: t.id });
        else if (taskFeature.get(dep) !== f.id)
          errors.push({
            code: "cross_feature_dependency",
            message: `task ${t.id} depends on ${dep} from another feature; express this as a feature dependency instead`,
            path: t.id,
          });
      }
    }
  }

  // cycle detection (Kahn's algorithm) over known, non-self edges
  const nodes = [...taskFeature.keys()];
  const deps = new Map<string, string[]>();
  for (const f of plan.features)
    for (const t of f.tasks) deps.set(t.id, t.depends_on.filter((d) => d !== t.id && taskFeature.has(d)));
  const indeg = new Map(nodes.map((n) => [n, deps.get(n)!.length]));
  const dependents = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const [n, ds] of deps) for (const d of ds) dependents.get(d)!.push(n);
  const queue = nodes.filter((n) => indeg.get(n) === 0);
  const order: string[] = [];
  while (queue.length) {
    const n = queue.shift()!;
    order.push(n);
    for (const m of dependents.get(n)!) {
      indeg.set(m, indeg.get(m)! - 1);
      if (indeg.get(m) === 0) queue.push(m);
    }
  }
  if (order.length !== nodes.length) {
    const inCycle = nodes.filter((n) => !order.includes(n));
    errors.push({ code: "cycle", message: `dependency cycle detected among: ${inCycle.join(", ")}` });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    feature_count: plan.features.length,
    task_count: nodes.length,
    topological_order: order.length === nodes.length ? order : undefined,
    plan,
  };
}
