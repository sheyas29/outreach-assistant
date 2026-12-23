import { describe, expect, it } from "vitest";
import type { RuntimeStep, WorkflowDefinition } from "@outreach/shared";
import type { Activity, Enrollment, Message } from "./api";
import { buildRunJourney, countdown } from "./journey";
import { initial, insert } from "./workflow";

const start = "2026-01-01T00:00:00Z";
const graph: WorkflowDefinition = {
  startNodeId: "node_1",
  nodes: [
    {
      id: "node_1",
      type: "send",
      channel: "discord",
      fallbackChannel: "email",
      template: "Hi {{ name }}, {{goal}}?",
    },
    { id: "end", type: "end" },
    { id: "pause", type: "wait", waitSeconds: 60 },
    { id: "follow", type: "send", channel: "email", fallbackChannel: "discord", template: "Following up" },
  ],
  edges: [
    { id: "a", from: "node_1", to: "pause", trigger: "next" },
    { id: "b", from: "pause", to: "follow", trigger: "next" },
    { id: "c", from: "follow", to: "end", trigger: "next" },
  ],
};
const run: Enrollment = {
  id: "run",
  campaign_id: "campaign",
  streamer_id: "person",
  status: "waiting",
  current_node_id: "pause",
  next_action_at: "2026-01-01T00:01:00Z",
  retry_count: 0,
  context_json: { scheduledAt: start, workflow: graph },
};
function event(type: string, details: Activity["details"], message_id?: string): Activity {
  return { id: type, event_type: type, details, message_id, created_at: start, enrollment_id: run.id };
}
const reply: Message = {
  id: "m",
  channel: "email",
  direction: "inbound",
  body: "What time?",
  delivery_status: "received",
  created_at: start,
};
const next = event("next", { from: "node_1", to: "pause" });

describe("Live journey", () => {
  const human: RuntimeStep = {
    id: "human",
    type: "human_reply",
    origin_step_id: "pause",
    status: "completed",
    source: "operator_continue",
    channel: "discord",
    fallback_channel: "email",
    body: "Approved",
    mode: null,
    delay_seconds: 0,
    scheduled_at: start,
    executed_at: start,
    cancelled_reason: null,
  };
  const check: RuntimeStep = {
    ...human,
    id: "check",
    type: "wait_recheck",
    mode: "review_reminder",
    channel: null,
    fallback_channel: null,
    body: null,
    delay_seconds: 60,
    scheduled_at: run.next_action_at!,
    executed_at: null,
    status: "scheduled",
  };
  it("inserts an approved reply and draining check inline and links messages and decisions", () => {
    const active = { ...run, context_json: { ...run.context_json, runtimeStepId: check.id } };
    const sent = { ...reply, direction: "outbound" as const, body: "Approved", delivery_status: "sent" };
    const events = [
      next,
      event("sent", { nodeId: "human", channel: "email" }, sent.id),
      event("continuation_added", { nodeId: "check" }),
    ];
    const model = buildRunJourney(graph, active, [sent], events, {}, [human, check]);
    expect(model.nodes.map((n) => n.step.type)).toEqual([
      "send",
      "wait",
      "human_reply",
      "wait_recheck",
      "send",
      "end",
    ]);
    expect(model.nodes.map((n) => n.state)).toEqual([
      "done",
      "done",
      "done",
      "countdown",
      "cancelled",
      "cancelled",
    ]);
    expect(countdown(model.nodes[model.index]!.timer!, Date.parse(start) + 30000).fraction).toBe(0.5);
    expect(model.messageSteps.get(sent.id)).toBe("human");
    expect(model.eventSteps.get("continuation_added")).toBe("check");
    expect(graph.nodes).toHaveLength(4);
  });

  it("keeps a cancelled continuation and maps its interrupting inbound without reviving static steps", () => {
    const model = buildRunJourney(
      graph,
      { ...run, next_action_at: null },
      [reply],
      [
        next,
        event("inbound", { nodeId: "check" }, reply.id),
        event("review_required", { nodeId: "check", reason: "New reply requires review." }),
      ],
      {},
      [{ ...check, status: "cancelled", cancelled_reason: "New reply received." }],
    );
    expect(model.state).toBe("review");
    expect(model.nodes[2]).toMatchObject({ state: "cancelled", label: "Cancelled" });
    expect(model.nodes[2]?.timer).toBeUndefined();
    expect(model.messageSteps.get(reply.id)).toBe("check");
    expect(model.nodes[3]?.state).toBe("cancelled");
  });

  it("distinguishes a reply with no timer from a historical review without advice", () => {
    const held = { ...run, status: "awaiting_reply" as const, next_action_at: null };
    expect(buildRunJourney(graph, held).state).toBe("review");
    const listening = { ...held, context_json: { ...held.context_json, runtimeStepId: human.id } };
    expect(buildRunJourney(graph, listening, [], [], {}, [human]).state).toBe("listening");
  });

  it("walks edges in order, renders variables and drains the active wait to zero", () => {
    const model = buildRunJourney(graph, run, [], [next], { name: "Sam", goal: "talk soon" });
    expect(model.nodes.map((n) => n.state)).toEqual(["done", "countdown", "planned", "planned"]);
    expect(model.nodes[0]?.preview).toBe("Hi Sam, talk soon?");
    const timer = model.nodes[1]!.timer!;
    expect(countdown(timer, Date.parse(start) + 30000)).toEqual({ fraction: 0.5, text: "30s left" });
    expect(countdown(timer, timer.end + 5000)).toEqual({ fraction: 0, text: "Due now" });
  });

  it("links the reply, review decision and interrupted wait without a countdown", () => {
    const model = buildRunJourney(
      graph,
      { ...run, next_action_at: null },
      [reply],
      [
        next,
        event("inbound", { classification: "reply", confidence: 0.91 }, reply.id),
        event("review_required", { reason: "Reply received without a reply branch." }),
      ],
    );
    expect(model.nodes[1]).toMatchObject({
      state: "review",
      review: { body: "What time?", confidence: 0.91 },
    });
    expect(model.nodes[1]?.timer).toBeUndefined();
    expect(model.messageSteps.get(reply.id)).toBe("pause");
    expect(model.eventSteps.get("review_required")).toBe("pause");
    expect(model.nodes[2]?.label).toBe("On hold");
  });

  it("does not attribute a delivery hold to a reply", () => {
    const model = buildRunJourney(
      graph,
      { ...run, next_action_at: null },
      [],
      [event("review_required", { reason: "Check the previous delivery before sending again." })],
    );
    expect(model.state).toBe("review");
    expect(model.nodes[1]?.review).toBeUndefined();
  });

  it("groups Discord 50007 and the backup email on a single send", () => {
    const model = buildRunJourney(
      graph,
      run,
      [],
      [
        event(
          "send_failed",
          {
            nodeId: "node_1",
            channel: "discord",
            code: "CLOSED_DM",
            message: "Discord DMs are closed (HTTP 403, code 50007)",
          },
          "dm",
        ),
        event("fallback", { from: "discord", to: "email" }),
        event("sent", { nodeId: "node_1", channel: "email" }, "mail"),
        next,
      ],
    );
    expect(model.nodes[0]?.fallback).toEqual({ channel: "email", closed: true, sent: true });
    expect(model.viaBackup).toBe(true);
    expect(model.messageSteps.get("dm")).toBe(model.messageSteps.get("mail"));
    expect(model.eventSteps.get("fallback")).toBe("node_1");
  });

  it.each([
    ["completed", event("inbound", { classification: "goal_met", confidence: 0.95 }, reply.id)],
    ["completed", event("completed", { note: "Goal marked as met by the agency." })],
    [
      "opted_out",
      event(
        "inbound",
        { classification: "opt_out", confidence: 1, reason: "Explicit opt-out keyword." },
        reply.id,
      ),
    ],
    ["opted_out", event("opted_out", { note: "Manually opted out by the agency." })],
  ] as const)("preserves history and cancels later steps for %s (%o)", (status, decision) => {
    const model = buildRunJourney(graph, { ...run, status, next_action_at: null }, [], [next, decision]);
    expect(model.nodes.map((n) => n.state)).toEqual(["done", status, "cancelled", "cancelled"]);
    expect(model.nodes[1]?.timer).toBeUndefined();
    expect(model.eventSteps.get(decision.id)).toBe("pause");
  });

  it("uses actual branches for preview and the logged reply route for early replies", () => {
    const branch = insert(insert(initial, "wait", "step2", "timeout"), "wait", "step1");
    expect(buildRunJourney(graph).branched).toBe(false);
    expect(buildRunJourney(branch).branched).toBe(true);
    const model = buildRunJourney(
      branch,
      { ...run, current_node_id: "step3", status: "completed", next_action_at: null },
      [reply],
      [
        event("next", { from: "step1", to: "step5" }),
        event("inbound", { classification: "reply" }, reply.id),
        event("reply", { from: "step2", to: "step3" }),
      ],
    );
    expect(model.nodes.map((n) => n.label)).toEqual(["Sent", "Skipped", "Replied", "Completed"]);
    expect(model.messageSteps.get(reply.id)).toBe("step2");
  });

  it("distinguishes a scheduled backup retry from an in-flight send lease, even without activity", () => {
    const retry: Enrollment = {
      ...run,
      current_node_id: "node_1",
      retry_count: 2,
      context_json: { scheduledAt: start, retryChannel: "email" },
    };
    const model = buildRunJourney(graph, retry);
    expect(model.viaBackup).toBe(true);
    expect(model.nodes[0]).toMatchObject({
      state: "countdown",
      label: "Retry 2",
      timer: { duration: 60000 },
    });
    expect(
      buildRunJourney(graph, { ...retry, context_json: { ...retry.context_json, lease: "busy" } }).state,
    ).toBe("active");
  });

  it("takes the failure edge instead of treating it as a same-step channel switch", () => {
    const failure: WorkflowDefinition = {
      ...graph,
      edges: [...graph.edges, { id: "backup", from: "node_1", to: "follow", trigger: "on_failure" }],
    };
    const model = buildRunJourney(
      failure,
      { ...run, current_node_id: "follow", status: "active" },
      [],
      [event("on_failure", { from: "node_1", to: "follow" })],
    );
    expect(model.nodes.map((n) => n.state)).toEqual(["failed", "active", "planned"]);
    expect(model.nodes[0]?.fallback).toBeUndefined();
    expect(model.viaBackup).toBe(true);
  });

  it("keeps invalid drafts finite and pending messages linked before a delivery log", () => {
    const loop = { ...graph, edges: [{ ...graph.edges[0]!, to: "node_1" }] };
    expect(buildRunJourney(loop).nodes).toHaveLength(1);
    const pending = {
      ...reply,
      direction: "outbound" as const,
      idempotency_key: "run:node_1:email",
      delivery_status: "pending",
    };
    expect(buildRunJourney(graph, run, [pending]).messageSteps.get(reply.id)).toBe("node_1");
  });
});
