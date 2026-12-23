import {
  validateWorkflowGraph,
  WorkflowDefinitionSchema,
  type WorkflowDefinition as Graph,
  type WorkflowError,
} from "@outreach/shared";
export type Step = Graph["nodes"][number];
export type Trigger = Graph["edges"][number]["trigger"];
export const steps = {
  send: "Send message",
  wait: "Wait",
  await_reply: "Await reply",
  review: "Human review",
  end: "End workflow",
};
export function generatedDraft(
  { name, goal, workflow }: { name: string; goal: string; workflow: Graph },
  manual = { name: "", goal: "" },
) {
  return { name: manual.name.trim() || name, goal: manual.goal.trim() || goal, workflow_json: workflow };
}
export const paths: Record<Step["type"], Trigger[]> = {
  send: ["next", "on_failure"],
  wait: ["next"],
  await_reply: ["reply", "timeout"],
  review: [],
  end: [],
};
export const units = { days: 86400, hours: 3600, minutes: 60, seconds: 1 };
export type Unit = keyof typeof units;
export function duration(seconds: number) {
  const unit =
    (Object.keys(units) as Unit[]).find((key) => seconds > 0 && seconds % units[key] === 0) ?? "seconds";
  return { value: seconds / units[unit], unit };
}
export function toSeconds(value: number, unit: Unit) {
  return value * units[unit];
}
export function terminalLabel(node: Step) {
  if (node.outcome === "failed") return "Stop as failed";
  return node.outcome === "stopped" ? "Stop without goal" : "Complete goal";
}
export function stepName(node: Step, index: number) {
  return (
    index +
    1 +
    ". " +
    (node.type === "send" && node.channel
      ? node.channel === "discord"
        ? "Discord DM"
        : "Email"
      : node.type === "end" ? terminalLabel(node) : steps[node.type])
  );
}
export const initial: Graph = {
  startNodeId: "step1",
  nodes: [
    {
      id: "step1",
      type: "send",
      channel: "discord",
      fallbackChannel: "email",
      template: "Hi {{name}}, would you be open to a quick chat about {{goal}}?",
    },
    { id: "step2", type: "await_reply", timeoutSeconds: 172800 },
    { id: "step3", type: "end" },
  ],
  edges: [
    { id: "path1", from: "step1", to: "step2", trigger: "next" },
    { id: "path2", from: "step2", to: "step3", trigger: "reply" },
    { id: "path3", from: "step2", to: "step3", trigger: "timeout" },
  ],
};
function unique(items: { id: string }[], prefix: string) {
  const used = new Set(items.map((i) => i.id));
  let n = 1;
  while (used.has(prefix + n)) n++;
  return prefix + n;
}
export function route(graph: Graph, from: string, trigger: Trigger, to: string): Graph {
  const current = graph.edges.find((edge) => edge.from === from && edge.trigger === trigger);
  const edges = graph.edges.filter((edge) => edge !== current);
  if (to) edges.push({ id: current?.id ?? unique(edges, "path"), from, to, trigger });
  return { ...graph, edges };
}
// Insert on the selected path, preserving the previous destination on both reply outcomes.
export function insert(graph: Graph, type: Step["type"], from?: string, trigger: Trigger = "next"): Graph {
  const id = unique(graph.nodes, "step");
  const node: Step = { id, type };
  if (type === "send") Object.assign(node, { channel: "discord", template: "" });
  if (type === "wait") node.waitSeconds = 3600;
  if (type === "await_reply") node.timeoutSeconds = 86400;
  const index = from ? graph.nodes.findIndex((n) => n.id === from) + 1 : graph.nodes.length;
  const nodes = graph.nodes.slice();
  nodes.splice(index, 0, node);
  let next = { ...graph, nodes, startNodeId: graph.startNodeId || id };
  if (!from) return next;
  const target = graph.edges.find((e) => e.from === from && e.trigger === trigger)?.to;
  next = route(next, from, trigger, id);
  if (target) for (const path of paths[type]) if (path !== "on_failure") next = route(next, id, path, target);
  return next;
}
export function remove(graph: Graph, id: string): Graph {
  const nodes = graph.nodes.filter((n) => n.id !== id);
  const successor = graph.edges.find((e) => e.from === id && e.trigger === "next")?.to;
  const edges = graph.edges
    .filter((e) => e.from !== id && (e.to !== id || successor))
    .map((e) => (e.to === id && successor ? { ...e, to: successor } : e));
  return {
    nodes,
    edges,
    startNodeId: graph.startNodeId === id ? (successor ?? nodes[0]?.id ?? "") : graph.startNodeId,
  };
}
export function validate(graph: Graph): WorkflowError[] {
  const errors = validateWorkflowGraph(graph);
  const parsed = WorkflowDefinitionSchema.safeParse(graph);
  if (!parsed.success)
    for (const issue of parsed.error.issues) {
      const node = graph.nodes[Number(issue.path[1])];
      if (node && !errors.some((e) => e.nodeId === node.id && e.reason.match(/message|duration|deadline/)))
        errors.push({
          nodeId: node.id,
          reason:
            issue.path[2] === "template" ? "Write a message." : "Use a positive duration in whole seconds.",
        });
    }
  return errors.map((e) => ({
    ...e,
    nodeId: e.nodeId ?? graph.edges.find((edge) => edge.id === e.edgeId)?.from,
  }));
}
