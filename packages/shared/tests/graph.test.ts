import { describe, expect, it } from "vitest";
import { isDiscordId, WorkflowDefinitionSchema, validateWorkflowGraph, type WorkflowDefinition } from "../src/index.js";

it("checks Discord IDs as positive decimal uint64 values without losing precision", () => {
  for (const id of ["123", "123456789012345678", "18446744073709551615"]) expect(isDiscordId(id)).toBe(true);
  for (const id of ["not-a-discord-id-2", "0", "01", "18446744073709551616", "", null])
    expect(isDiscordId(id)).toBe(false);
});

const workflow = WorkflowDefinitionSchema.parse({
  startNodeId: "dm",
  nodes: [
    { id: "dm", type: "send", channel: "discord", template: "Hi {{name}}", fallbackChannel: "email" },
    { id: "delay", type: "wait", waitSeconds: 60 },
    { id: "listen", type: "await_reply", timeoutSeconds: 3600 },
    { id: "mail", type: "send", channel: "email", template: "About {{goal}}" },
    { id: "done", type: "end" },
  ],
  edges: [
    { id: "a", from: "dm", to: "delay", trigger: "next" },
    { id: "b", from: "delay", to: "listen", trigger: "next" },
    { id: "c", from: "listen", to: "done", trigger: "reply" },
    { id: "d", from: "listen", to: "mail", trigger: "timeout" },
    { id: "e", from: "mail", to: "done", trigger: "next" },
    { id: "f", from: "mail", to: "done", trigger: "on_failure" },
  ],
});

describe("workflow validation", () => {
  it("accepts converging branches, templates and both delivery fallback strategies", () => {
    expect(validateWorkflowGraph(workflow)).toEqual([]);
  });

  it.each([0, -1, 0.5])("rejects a duration of %s seconds", waitSeconds => {
    const draft = structuredClone(workflow);
    draft.nodes[1]!.waitSeconds = waitSeconds;
    expect(WorkflowDefinitionSchema.safeParse(draft).success).toBe(false);
  });

  const cases: [string, (draft: WorkflowDefinition) => void, string, RegExp][] = [
    ["missing start", w => w.startNodeId = "lost", "lost", /starting/],
    ["duplicate step", w => w.nodes.push(w.nodes[0]!), "dm", /unique/],
    ["duplicate path", w => w.edges[1]!.id = "a", "a", /unique/],
    ["missing source", w => w.edges[0]!.from = "lost", "a", /existing/],
    ["missing target", w => w.edges[0]!.to = "lost", "a", /existing/],
    ["cycle", w => w.edges[4]!.to = "dm", "e", /loop/],
    ["disconnected loop", w => w.edges[1]!.from = "listen", "b", /loop/],
    ["orphan", w => w.nodes.push({ id: "extra", type: "end" }), "extra", /reached/],
    ["no end", w => w.nodes.pop(), "dm", /end step/],
    ["unreachable end", w => w.edges.splice(1), "dm", /end step/],
    ["dead end", w => w.edges.splice(1, 1), "delay", /next/],
    ["missing success", w => w.edges.splice(4, 1), "mail", /next/],
    ["missing failure", w => w.edges.pop(), "mail", /failure/],
    ["same backup", w => w.nodes[0]!.fallbackChannel = "discord", "dm", /different/],
    ["missing reply", w => w.edges.splice(2, 1), "listen", /after a reply/],
    ["missing timeout", w => w.edges.splice(3, 1), "listen", /timeout/],
    ["missing deadline", w => delete w.nodes[2]!.timeoutSeconds, "listen", /deadline/],
    ["missing delay", w => delete w.nodes[1]!.waitSeconds, "delay", /duration/],
    ["missing message", w => delete w.nodes[0]!.template, "dm", /message/],
    ["ambiguous path", w => w.edges[3]!.trigger = "reply", "d", /one path/],
    ["outgoing end", w => w.edges[0]!.from = "done", "a", /unavailable/],
  ];

  it.each(cases)("reports %s at the affected step or path", (_, edit, id, reason) => {
    const draft = structuredClone(workflow);
    edit(draft);
    const errors = validateWorkflowGraph(draft);
    expect(errors.some(error => (error.nodeId ?? error.edgeId) === id && reason.test(error.reason))).toBe(true);
  });
});
