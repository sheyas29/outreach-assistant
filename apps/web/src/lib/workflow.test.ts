import { describe, expect, it } from "vitest";
import { stepTitle } from "./journey";
import { stepName, duration, generatedDraft, initial, insert, remove, route, toSeconds, validate } from "./workflow";

describe("Workflow editor", () => {
  it("fills both editable campaign fields and the graph from a generated response", () => {
    const response = { name: "Launch", goal: "Book a call", workflow: initial, repairAttempted: true };
    const form = generatedDraft(response);
    expect(form).toEqual({ name: "Launch", goal: "Book a call", workflow_json: initial });
    expect(generatedDraft(response, { name: "Custom", goal: "" })).toMatchObject({
      name: "Custom", goal: response.goal,
    });
    expect(generatedDraft(response, { name: "", goal: "New goal" }).goal).toBe("New goal");
    form.goal = "Edited before save";
    expect(response.goal).toBe("Book a call");
  });
  it.each([
    [undefined, "Complete goal"],
    ["completed", "Complete goal"],
    ["stopped", "Stop without goal"],
    ["failed", "Stop as failed"],
  ] as const)("labels %s exits consistently in Studio routes and previews", (outcome, label) => {
    const node = { id: "exit", type: "end" as const, outcome };
    expect(stepName(node, 2)).toBe("3. " + label);
    expect(stepTitle(node)).toBe(label);
  });

  it("does not add a backup to a new reminder", () => {
    const graph = insert(initial, "send", "step2", "timeout");
    expect(graph.nodes.find(n => n.id === "step4")?.fallbackChannel).toBeUndefined();
  });

  it("starts with a valid, editable sequence", () => {
    expect(validate(initial)).toEqual([]);
  });
  it("splices a wait into one branch without changing the other", () => {
    const next = insert(initial, "wait", "step2", "timeout");
    expect(next.edges).toContainEqual({ id: "path3", from: "step2", trigger: "timeout", to: "step4" });
    expect(next.edges).toContainEqual({ id: "path2", from: "step2", trigger: "reply", to: "step3" });
    expect(next.edges).toContainEqual({ id: "path4", from: "step4", trigger: "next", to: "step3" });
    expect(validate(next)).toEqual([]);
    expect(initial.nodes).toHaveLength(3);
  });
  it("reconnects simple deletions without dangling references", () => {
    const graph = remove(insert(initial, "wait", "step1"), "step4");
    expect(graph.nodes).toEqual(initial.nodes);
    expect(validate(graph)).toEqual([]);
    expect(graph.edges.some((e) => e.from === "step4" || e.to === "step4")).toBe(false);
  });
  it("keeps both outcomes connected when inserting a reply decision", () => {
    const graph = insert(initial, "await_reply", "step1");
    expect(graph.edges.filter((e) => e.from === "step4").map((e) => e.trigger)).toEqual(["reply", "timeout"]);
    expect(validate(graph)).toEqual([]);
  });
  it("updates the start and requires rewiring after deleting a branch", () => {
    expect(remove(initial, "step1").startNodeId).toBe("step2");
    expect(validate(remove(initial, "step2"))).toContainEqual({
      nodeId: "step1",
      reason: "Choose the next step.",
    });
  });
  it("maps shared graph loop errors to the responsible step", () => {
    const graph = route(initial, "step2", "timeout", "step1");
    expect(validate(graph)).toContainEqual({
      nodeId: "step2",
      edgeId: "path3",
      reason: "This path creates a loop.",
    });
    expect(validate(route(graph, "step2", "timeout", "step3"))).toEqual([]);
  });
  it("flags unreachable steps and missing required paths", () => {
    expect(validate(insert(initial, "end"))).toContainEqual({
      nodeId: "step4",
      reason: "This step cannot be reached from the start.",
    });
    expect(validate(route(initial, "step2", "reply", ""))).toContainEqual({
      nodeId: "step2",
      reason: "Choose what happens after a reply.",
    });
  });
  it("accepts a failure path instead of a backup channel and rejects whitespace messages", () => {
    const graph = structuredClone(initial);
    const first = graph.nodes[0]!;
    delete first.fallbackChannel;
    expect(validate(graph)[0]?.reason).toMatch(/backup channel/);
    const withFailure = route(graph, "step1", "on_failure", "step3");
    expect(validate(withFailure)).toEqual([]);
    first.template = "   ";
    expect(validate(withFailure)).toContainEqual({ nodeId: first.id, reason: "Write a message." });
  });
  it("rejects invalid durations even if the graph is connected", () => {
    for (const timeoutSeconds of [0, -60, 1.5]) {
      const graph = structuredClone(initial);
      graph.nodes[1]!.timeoutSeconds = timeoutSeconds;
      expect(validate(graph)[0]?.nodeId).toBe("step2");
    }
  });
  it.each([60, 3600, 172800, 37, 5400])("round trips %i seconds without rounding", (seconds) => {
    const { value, unit } = duration(seconds);
    expect(toSeconds(value, unit)).toBe(seconds);
  });
  it("prefers the largest exact unit", () => {
    expect(duration(172800)).toEqual({ value: 2, unit: "days" });
    expect(duration(5400)).toEqual({ value: 90, unit: "minutes" });
  });
});
