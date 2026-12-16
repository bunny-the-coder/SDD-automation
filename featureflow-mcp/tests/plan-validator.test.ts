import { describe, it, expect } from "vitest";
import { validatePlan } from "../src/domain/plan-validator.js";
import { clonePlan } from "./helpers.js";

const codes = (r: ReturnType<typeof validatePlan>) => r.errors.map((e) => e.code);

describe("plan validator", () => {
  it("accepts the sample plan and returns a topological order", () => {
    const r = validatePlan(clonePlan());
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.feature_count).toBe(2);
    expect(r.task_count).toBe(5);
    const order = r.topological_order!;
    expect(order.indexOf("F01-T03")).toBeGreaterThan(order.indexOf("F01-T01"));
    expect(order.indexOf("F01-T03")).toBeGreaterThan(order.indexOf("F01-T02"));
  });

  it("rejects cycles", () => {
    const p = clonePlan();
    p.features[0].tasks[0].depends_on = ["F01-T03"];
    const r = validatePlan(p);
    expect(r.valid).toBe(false);
    expect(codes(r)).toContain("cycle");
  });

  it("rejects unknown and self dependencies", () => {
    const p = clonePlan();
    p.features[0].tasks[0].depends_on = ["F01-T99"];
    p.features[0].tasks[1].depends_on = ["F01-T02"];
    const r = validatePlan(p);
    expect(codes(r)).toEqual(expect.arrayContaining(["unknown_dependency", "self_dependency"]));
  });

  it("rejects duplicate task ids, wrong feature prefix and cross-feature task deps", () => {
    const p = clonePlan();
    p.features[0].tasks[1].id = "F01-T01";
    p.features[1].tasks[0].depends_on = ["F01-T03"];
    p.features[1].tasks.push({ ...p.features[1].tasks[0], id: "F01-T09", depends_on: [] });
    const r = validatePlan(p);
    expect(codes(r)).toEqual(expect.arrayContaining(["duplicate_task", "cross_feature_dependency", "invalid_feature_reference"]));
  });

  it("rejects missing acceptance criteria and bad feature ordering", () => {
    const p = clonePlan();
    p.features[0].tasks[0].acceptance_criteria = [];
    p.features[0].depends_on_features = ["F02"];
    const r = validatePlan(p);
    expect(codes(r)).toEqual(expect.arrayContaining(["missing_acceptance", "feature_order"]));
  });

  it("reports schema errors with paths", () => {
    const r = validatePlan({ project: { name: "x" }, features: [] });
    expect(r.valid).toBe(false);
    expect(r.errors.every((e) => e.code === "schema")).toBe(true);
  });
});
