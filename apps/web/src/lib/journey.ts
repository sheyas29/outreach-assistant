import type { Channel, RuntimeStep, WorkflowDefinition as Graph } from "@outreach/shared";
import type { Activity, Enrollment, Message } from "./api";
import { duration, terminalLabel, type Step } from "./workflow";

type Edge = Graph["edges"][number];
type Variables = { name?: string; goal?: string };
export type JourneyState =
  | "done"
  | "active"
  | "countdown"
  | "listening"
  | "review"
  | "planned"
  | "skipped"
  | "cancelled"
  | "completed"
  | "stopped"
  | "opted_out"
  | "failed";
export interface JourneyNode {
  step: Step | { id: string; type: RuntimeStep["type"]; channel?: Channel };
  runtime?: RuntimeStep;
  title: string;
  state: JourneyState;
  label: string;
  preview?: string;
  fallback?: { channel: Channel; closed: boolean; sent: boolean };
  review?: { body: string; confidence?: number };
  timer?: { end: number; duration: number };
}

export const channelName = { discord: "Discord DM", email: "Email" };

function interval(seconds?: number) {
  if (!seconds) return "";
  const { value, unit } = duration(seconds);
  return value + " " + (value === 1 ? unit.slice(0, -1) : unit);
}

export function stepTitle(step: Step) {
  switch (step.type) {
    case "send":
      return step.channel ? channelName[step.channel] : "Send message";
    case "wait":
      return step.waitSeconds ? "Wait " + interval(step.waitSeconds) : "Wait";
    case "await_reply":
      return "Await reply";
    case "review":
      return "Human review";
    case "end":
      return terminalLabel(step);
  }
}

export function countdown(timer: NonNullable<JourneyNode["timer"]>, now: number) {
  const remaining = Math.max(0, timer.end - now);
  const seconds = Math.ceil(remaining / 1000);
  const mins = Math.floor(seconds / 60);
  const hours = Math.floor(mins / 60);
  const text =
    hours >= 24
      ? Math.floor(hours / 24) + "d " + (hours % 24) + "h"
      : hours
        ? hours + "h " + (mins % 60) + "m"
        : mins
          ? mins + "m " + (seconds % 60) + "s"
          : seconds + "s";
  return { fraction: Math.min(1, remaining / timer.duration), text: seconds ? text + " left" : "Due now" };
}

// Detail logs are chronological. A channel fallback stays on the same node,
// whereas an on_failure transition moves the cursor to another workflow step.
function trace(
  graph: Graph,
  run: Enrollment | undefined,
  messages: Message[],
  events: Activity[],
  runtime: RuntimeStep[],
) {
  const eventSteps = new Map<string, string>();
  const messageSteps = new Map<string, string>();
  const taken = new Map<string, Edge>();
  const backups = new Map<string, Channel>();
  const closed = new Set<string>();
  const skipped = new Set<string>();
  const sent = new Map<string, Channel>();
  let cursor = graph.startNodeId;
  let inbound: Activity | undefined;
  let review: Activity | undefined;
  for (const event of events) {
    const { event_type: type, details: d, message_id } = event;
    const edge = graph.edges.find((e) => e.trigger === type && e.from === d.from && e.to === d.to);
    const id = edge?.from ?? (typeof d.nodeId === "string" ? d.nodeId : cursor);
    eventSteps.set(event.id, id);
    if (message_id) messageSteps.set(message_id, id);
    if (type === "inbound") inbound = event;
    if (type === "review_required") review = event;
    if (type === "send_failed" && d.code === "CLOSED_DM") closed.add(id);
    if (type === "fallback" && (d.to === "email" || d.to === "discord")) backups.set(id, d.to);
    if (type === "sent" && (d.channel === "email" || d.channel === "discord")) sent.set(id, d.channel);
    if (edge) {
      taken.set(id, edge);
      // Early replies can bypass intervening waits without logging a "next" for each.
      if (type === "reply") {
        while (cursor !== id && !skipped.has(cursor)) {
          skipped.add(cursor);
          const next = graph.edges.find((e) => e.from === cursor && e.trigger === "next");
          if (!next) break;
          cursor = next.to;
        }
        if (inbound) {
          eventSteps.set(inbound.id, id);
          if (inbound.message_id) messageSteps.set(inbound.message_id, id);
        }
      }
      cursor = edge.to;
    } else if (typeof d.nodeId === "string" && type !== "send_aborted") {
      cursor = id;
    }
  }
  const bodies = new Map<string, string>();
  for (const m of messages) {
    if (m.direction !== "outbound") continue;
    // Pending messages may not have a corresponding activity yet.
    const id =
      messageSteps.get(m.id) ??
      [...graph.nodes, ...runtime].find((n) => m.idempotency_key === run?.id + ":" + n.id + ":" + m.channel)
        ?.id;
    if (!id) continue;
    messageSteps.set(m.id, id);
    bodies.set(id, m.body);
    if (m.delivery_status === "sent") sent.set(id, m.channel);
  }
  // A truncated list feed can start after the switch, while the send or
  // scheduled retry still identifies the actual channel.
  for (const node of graph.nodes) {
    if (!node.fallbackChannel) continue;
    const retryChannel = node.id === run?.current_node_id ? run.context_json.retryChannel : undefined;
    if ((sent.get(node.id) ?? retryChannel) === node.fallbackChannel)
      backups.set(node.id, node.fallbackChannel);
  }
  return { eventSteps, messageSteps, taken, backups, closed, skipped, sent, bodies, inbound, review };
}

// Walk the recorded route first. With only list data, prefer edges that
// reach the current step. Project the no-reply path for unmade decisions.
function route(graph: Graph, current: string, taken: Map<string, Edge>) {
  const ancestors = new Set([current]);
  const queue = [current];
  for (const id of queue) {
    for (const edge of graph.edges) {
      if (edge.to === id && !ancestors.has(edge.from)) {
        ancestors.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  const path: Step[] = [];
  const seen = new Set<string>();
  let step = graph.nodes.find((n) => n.id === graph.startNodeId);
  while (step && !seen.has(step.id)) {
    path.push(step);
    const id = step.id;
    seen.add(id);
    const outgoing = graph.edges.filter((e) => e.from === id);
    const options =
      ancestors.has(id) && id !== current ? outgoing.filter((e) => ancestors.has(e.to)) : outgoing;
    const edge =
      taken.get(id) ?? options.find((e) => e.trigger === "next" || e.trigger === "timeout") ?? options[0];
    step = graph.nodes.find((n) => n.id === edge?.to);
  }
  return path;
}

function verdict(
  state: JourneyState,
  step: Step | undefined,
  retry: string,
  replyHold: boolean,
  branched: boolean,
  failurePath: boolean,
) {
  switch (state) {
    case "planned":
      return {
        summary: "Preview",
        headline: branched
          ? "Branched workflow · Replies follow their own path."
          : failurePath
            ? "Delivery branches · Replies pause outreach for review."
            : "Linear workflow · Replies pause outreach for review.",
      };
    case "completed":
      return {
        summary: "Completed",
        headline:
          step?.type === "end"
            ? "Workflow complete. No more messages are scheduled."
            : "Goal met. Remaining steps were cancelled.",
      };
    case "stopped":
      return { summary: "Stopped", headline: "Outreach stopped without completing the goal." };
    case "opted_out":
      return { summary: "Opted out", headline: "Opted out. Outreach has stopped." };
    case "failed":
      return { summary: "Failed", headline: "Outreach stopped. Check the delivery history below." };
    case "review":
      return {
        summary: "Review required",
        headline: replyHold
          ? "Reply received. Outreach is paused for review."
          : "Review required. Outreach is paused.",
      };
    case "listening":
      return {
        summary: "Awaiting reply",
        headline: "Waiting for a reply. No further messages are scheduled.",
      };
    case "countdown":
      if (retry) return { summary: retry, headline: retry + " scheduled." };
      if (step?.type === "await_reply")
        return { summary: "Awaiting reply", headline: "Waiting for a reply." };
      return { summary: "Counting down", headline: "Waiting before the next step." };
    default:
      return { summary: "In progress", headline: "Outreach is in progress." };
  }
}

function pastLabel(node: JourneyNode, edge?: Edge) {
  if (node.state === "skipped") return "Skipped";
  if (node.state === "failed") return "Delivery failed";
  if (node.fallback) return "Used backup";
  if (node.step.type === "send") return "Sent";
  if (edge?.trigger === "reply") return "Replied";
  if (edge?.trigger === "timeout") return "Timed out";
  return "Done";
}

export function buildRunJourney(
  graph: Graph,
  run?: Enrollment,
  messages: Message[] = [],
  events: Activity[] = [],
  variables: Variables = {},
  runtime: RuntimeStep[] = [],
) {
  const history = trace(graph, run, messages, events, runtime);
  const current = run?.current_node_id ?? graph.startNodeId;
  const path = route(graph, current, history.taken);
  let index = path.findIndex((n) => n.id === current);
  const step = path[index];
  const status = run?.status;
  const stopped = status === "stopped" || status === "completed" || status === "opted_out" || status === "failed";
  const runtimeId = run?.context_json.runtimeStepId;
  const listening = status === "awaiting_reply" && !!runtimeId && !run?.next_action_at;
  const held = !stopped && !listening && run?.next_action_at === null;
  const reply = messages.find((m) => m.id === history.inbound?.message_id);
  const replyHold =
    held &&
    [
      "Reply received without a reply branch.",
      "New reply requires review.",
      "This step requires human review.",
    ].includes(String(history.review?.details.reason)) &&
    !!history.inbound;
  const end = Date.parse(run?.next_action_at ?? "");
  const start = Date.parse(run?.context_json.scheduledAt ?? "");
  const delay = end - start || (step?.waitSeconds ?? step?.timeoutSeconds ?? 0) * 1000;
  const timed = (status === "waiting" || status === "awaiting_reply") && !run?.context_json.lease;
  const timer = timed && Number.isFinite(end) && delay > 0 ? { end, duration: delay } : undefined;
  const retry = run?.retry_count && (runtimeId || step?.type === "send") ? "Retry " + run.retry_count : "";
  const branched = graph.edges.some((e) => e.trigger === "reply");
  const failurePath = graph.edges.some((e) => e.trigger === "on_failure");
  const viaBackup =
    !!run?.via_backup || history.backups.size > 0 || events.some((e) => e.event_type === "on_failure");
  let state: JourneyState = run ? "active" : "planned";
  if (stopped) state = status;
  else if (listening) state = "listening";
  else if (held) state = "review";
  else if (timer) state = "countdown";
  let { headline, summary } = verdict(
    state,
    runtimeId ? undefined : step,
    retry,
    replyHold,
    branched,
    failurePath,
  );
  if (runtimeId && timer && !retry) {
    headline = "Check-in scheduled. A new reply cancels this timer.";
    summary = "Check-in scheduled";
  }
  if (held && !replyHold && typeof history.review?.details.reason === "string") {
    headline = history.review.details.reason;
  }
  if (
    !run &&
    graph.edges.some(
      (edge) =>
        edge.trigger === "reply" && graph.nodes.some((node) => node.id === edge.to && node.type === "review"),
    )
  ) {
    headline = "Replies can pause for human review. The preview shows the no-reply path.";
  }

  const values: Record<string, unknown> = {
    ...run?.context_json,
    name: variables.name ?? "Alex",
    goal: variables.goal || "your goal",
  };
  const nodes = path.map((step, i): JourneyNode => {
    const { id, type } = step;
    const edge = history.taken.get(id);
    const previous = path[i - 1];
    const conditional =
      previous?.type === "await_reply" &&
      !history.taken.has(previous.id) &&
      graph.edges.some((e) => e.from === previous.id && e.trigger === "reply" && e.to !== id);
    const backup = history.backups.get(id);
    const node: JourneyNode = {
      step,
      title: stepTitle(step),
      state: "planned",
      label: conditional
        ? "If no reply"
        : type === "await_reply"
          ? interval(step.timeoutSeconds) || "Reply window"
          : run
            ? "Upcoming"
            : i === 0
              ? "Start"
              : "Planned",
      preview:
        history.bodies.get(id) ??
        step.template?.replace(/\{\{([^{}]+)\}\}/g, (_, key: string) => {
          const v = values[key.trim()];
          return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
        }),
      fallback: backup
        ? { channel: backup, closed: history.closed.has(id), sent: history.sent.get(id) === backup }
        : undefined,
    };
    if (!run) return node;
    if (i < index) {
      node.state = history.skipped.has(id) ? "skipped" : edge?.trigger === "on_failure" ? "failed" : "done";
      node.label = pastLabel(node, edge);
    } else if (i === index) {
      node.state = state;
      node.label = summary;
      node.timer = timer;
      if (replyHold) {
        const confidence = history.inbound?.details.confidence;
        node.review = {
          body: reply?.body ?? "Reply received",
          confidence: typeof confidence === "number" && confidence > 0 ? confidence : undefined,
        };
      }
    } else if (stopped || runtime.length || runtimeId) {
      node.state = "cancelled";
      node.label = "Cancelled";
    } else if (held) node.label = "On hold";
    return node;
  });
  const anchor = nodes[index];
  if (anchor && runtime.length) {
    const added = runtime.map((item): JourneyNode => {
      const { id, type, mode, channel, status } = item;
      const reminder = mode === "review_reminder";
      const active = id === runtimeId && !stopped;
      const backup = history.backups.get(id);
      const due = held && history.review?.details.nodeId === id && status === "completed";
      const past =
        status === "completed"
          ? "done"
          : status === "scheduled"
            ? "planned"
            : status === "executing"
              ? "active"
              : status;
      const label =
        status === "cancelled"
          ? "Cancelled"
          : status === "failed"
            ? "Failed"
            : status === "completed"
              ? reminder
                ? "Checked"
                : "Sent"
              : "Scheduled";
      return {
        step: { id, type, channel: channel ?? undefined },
        runtime: item,
        title: type === "human_reply" ? "Your reply" : reminder ? "Review reminder" : "Follow-up",
        state: active || due ? state : past,
        label: active || due ? summary : label,
        timer: active ? timer : undefined,
        review: due ? anchor.review : undefined,
        preview: item.body ?? undefined,
        fallback: backup
          ? { channel: backup, closed: history.closed.has(id), sent: history.sent.get(id) === backup }
          : undefined,
      };
    });
    nodes.splice(index + 1, 0, ...added);
    const focus = added.findIndex((n) => n.step.id === runtimeId || n.state === "review");
    if (focus >= 0 && !stopped) {
      anchor.state = "done";
      anchor.label = "Continued";
      anchor.timer = undefined;
      anchor.review = undefined;
      index += focus + 1;
    }
  }
  return {
    graph,
    nodes,
    index,
    headline,
    summary,
    state,
    viaBackup,
    branched,
    messageSteps: history.messageSteps,
    eventSteps: history.eventSteps,
  };
}
export type Journey = ReturnType<typeof buildRunJourney>;
