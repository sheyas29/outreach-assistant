import { z } from "zod";

export const SignInSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(1).max(1024),
});
export const SignUpSchema = SignInSchema.extend({
  name: z.string().trim().min(1).max(100).regex(/^[^\x00]+$/),
  password: SignInSchema.shape.password.min(8),
  inviteCode: z.string().trim().optional(),
});
export type SignIn = z.infer<typeof SignInSchema>;
export type SignUp = z.infer<typeof SignUpSchema>;
export type AuthUser = { id: string; email: string; name: string };

export const ChannelSchema = z.enum(["discord", "email"]);
export type Channel = z.infer<typeof ChannelSchema>;
export const EnrollmentStatusSchema = z.enum([
  "active", "waiting", "awaiting_reply", "completed", "stopped", "opted_out", "failed",
]);
export type EnrollmentStatus = z.infer<typeof EnrollmentStatusSchema>;

const text = z.string().trim().min(1);
const seconds = z.number().int().positive();
const delay = seconds.max(30 * 86400);
export const NextMoveSchema = z.strictObject({
  recommendedAction: z.enum(["send_reply_and_wait", "snooze_recheck", "verify_goal_met", "confirm_opt_out", "manual_handoff"]),
  summaryLine: text.max(240).regex(/^[^\r\n]+$/),
  suggestedReplyDraft: text.max(1000).nullable(),
  suggestedDelaySeconds: delay.nullable(),
  needsManualInfo: z.boolean(),
  missingInfoHint: text.max(160).nullish(),
});
export type NextMove = z.infer<typeof NextMoveSchema>;

const approvedMessage = z.strictObject({
  channel: ChannelSchema,
  fallbackChannel: ChannelSchema.optional(),
  body: text.max(2000),
}).refine(m => m.channel !== m.fallbackChannel, "Choose a different backup channel.");

export const ContinuationSchema = z.strictObject({
  expectedEventId: z.uuid().nullable(),
  reply: approvedMessage.optional(),
  recheck: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("review_reminder"), delaySeconds: delay }),
    z.strictObject({ mode: z.literal("send_followup"), delaySeconds: delay, message: approvedMessage }),
  ]).optional(),
}).refine(data => data.reply || data.recheck, "Write a reply or schedule a check-in.");
export type Continuation = z.infer<typeof ContinuationSchema>;
export interface RuntimeStep {
  id: string;
  type: "human_reply" | "wait_recheck";
  origin_step_id: string;
  source: "operator_continue";
  status: "scheduled" | "executing" | "completed" | "cancelled" | "failed";
  mode: "review_reminder" | "send_followup" | null;
  channel: Channel | null;
  fallback_channel: Channel | null;
  body: string | null;
  delay_seconds: number;
  scheduled_at: string;
  executed_at: string | null;
  cancelled_reason: string | null;
}

const nodeSchema = z.strictObject({
  id: text,
  type: z.enum(["send", "wait", "await_reply", "review", "end"]),
  channel: ChannelSchema.optional(),
  fallbackChannel: ChannelSchema.optional(),
  template: text.optional(),
  waitSeconds: seconds.optional(),
  timeoutSeconds: seconds.optional(),
  outcome: z.enum(["completed", "stopped", "failed"]).optional(),
});

export const WorkflowDefinitionSchema = z.strictObject({
  startNodeId: text,
  nodes: z.array(nodeSchema),
  edges: z.array(z.strictObject({
    id: text,
    from: text,
    to: text,
    trigger: z.enum(["next", "reply", "timeout", "on_failure"]),
  })),
});

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
export const discordIdError = "Enter a valid numeric Discord user ID (positive, up to 64 bits).";
export function isDiscordId(value: string | null | undefined): boolean {
  const id = value?.trim() ?? "";
  return /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 2n ** 64n - 1n;
}

// Follow unconditional delays and explicit delivery-failure routes, never a speculative reply.
export function requiresDiscord(graph: WorkflowDefinition, contact: { discord_id: string | null; email: string | null }) {
  if (isDiscordId(contact.discord_id)) return false;
  const visited = new Set<string>();
  let id: string | undefined = graph.startNodeId;
  let needsDiscord = false;
  while (id && !visited.has(id)) {
    visited.add(id);
    const node = graph.nodes.find(n => n.id === id);
    if (!node || (node.type !== "wait" && node.type !== "send")) break;
    if (node.type === "send") {
      if ((node.channel === "email" || node.fallbackChannel === "email") &&
          z.email().safeParse(contact.email).success) return false;
      if (node.channel === "discord" || node.fallbackChannel === "discord") needsDiscord = true;
    }
    const trigger = node.type === "wait" ? "next" : "on_failure";
    id = graph.edges.find(e => e.from === id && e.trigger === trigger)?.to;
  }
  return needsDiscord;
}

type Edge = WorkflowDefinition["edges"][number];
export type WorkflowError = { nodeId?: string; edgeId?: string; reason: string };

const allowed: Record<z.infer<typeof nodeSchema>["type"], Edge["trigger"][]> = {
  send: ["next", "on_failure"],
  wait: ["next"],
  await_reply: ["reply", "timeout"],
  review: [],
  end: [],
};

export function validateWorkflowGraph(workflow: WorkflowDefinition): WorkflowError[] {
  const { nodes, edges, startNodeId } = workflow;
  const errors: WorkflowError[] = [];
  const outgoing = new Map<string, Edge[]>();
  for (const { id } of nodes) {
    if (outgoing.has(id)) errors.push({ nodeId: id, reason: "Give each step a unique ID." });
    else outgoing.set(id, []);
  }
  if (!outgoing.has(startNodeId)) {
    errors.push({ nodeId: startNodeId, reason: "Choose an existing starting step." });
  }

  const edgeIds = new Set<string>();
  for (const edge of edges) {
    const paths = outgoing.get(edge.from);
    if (edgeIds.has(edge.id)) {
      errors.push({ edgeId: edge.id, reason: "Give each path a unique ID." });
    }
    edgeIds.add(edge.id);
    if (!paths || !outgoing.has(edge.to)) {
      errors.push({ edgeId: edge.id, reason: "Connect both ends of this path to existing steps." });
      continue;
    }
    paths.push(edge);
  }

  for (const node of nodes) {
    const triggers = new Set<Edge["trigger"]>();
    for (const edge of outgoing.get(node.id) ?? []) {
      if (!allowed[node.type].includes(edge.trigger)) {
        errors.push({ edgeId: edge.id, reason: "This path is unavailable for this step." });
      } else if (triggers.has(edge.trigger)) {
        errors.push({ edgeId: edge.id, reason: "Choose one path for each outcome." });
      }
      triggers.add(edge.trigger);
    }
    const report = (reason: string) => errors.push({ nodeId: node.id, reason });
    if (node.outcome && node.type !== "end") report("Only end steps can specify an outcome.");
    if (node.type === "send" || node.type === "wait") {
      if (!triggers.has("next")) report("Choose the next step.");
    }
    if (node.type === "send") {
      if (!node.channel || !node.template) report("Choose a channel and write a message.");
      if (node.fallbackChannel && node.fallbackChannel === node.channel) {
        report("Choose a different backup channel.");
      }
      if (!node.fallbackChannel && !triggers.has("on_failure")) {
        report("Choose a backup channel or a path for delivery failure.");
      }
    }
    if (node.type === "wait" && !node.waitSeconds) report("Set a wait duration.");
    if (node.type === "await_reply") {
      if (!node.timeoutSeconds) report("Set a reply deadline.");
      if (!triggers.has("reply")) report("Choose what happens after a reply.");
      if (!triggers.has("timeout")) report("Choose a timeout path if no reply arrives.");
    }
  }

  // Absent, visiting and finished are the three DFS colors.
  const colors = new Map<string, "visiting" | "finished">();
  function visit(id: string) {
    colors.set(id, "visiting");
    for (const edge of outgoing.get(id) ?? []) {
      if (colors.get(edge.to) === "visiting") {
        errors.push({ edgeId: edge.id, reason: "This path creates a loop." });
      } else if (!colors.has(edge.to)) {
        visit(edge.to);
      }
    }
    colors.set(id, "finished");
  }

  if (outgoing.has(startNodeId)) visit(startNodeId);
  if (!nodes.some(node => (node.type === "end" || node.type === "review") && colors.has(node.id))) {
    errors.push({ nodeId: startNodeId, reason: "Connect the workflow to an end step or human review." });
  }
  for (const { id } of nodes) {
    if (!colors.has(id)) errors.push({ nodeId: id, reason: "This step cannot be reached from the start." });
  }
  // Check disconnected components for loops after recording reachability.
  for (const { id } of nodes) {
    if (!colors.has(id)) visit(id);
  }
  return errors;
}
