import type { Activity } from "./api";
import { duration } from "./workflow";

const labels: Record<string, string> = {
  failed: "Outreach stopped",
  sent: "Message sent",
  send_failed: "Delivery failed",
  send_aborted: "Send canceled",
  retry_scheduled: "Retry scheduled",
  fallback: "Switched channels",
  inbound: "Reply classified",
  unresolved_inbound: "Unmatched incoming message",
  waiting: "Wait started",
  awaiting_reply: "Waiting for a reply",
  completed: "Goal completed",
  stopped: "Stopped without completing the goal",
  opted_out: "Streamer opted out",
  review_required: "Review required",
  continuation_added: "Operator continued outreach",
  continuation_cancelled: "Check-in or reply cancelled",
  next: "Advanced to next step",
  on_failure: "Followed delivery failure path",
  reply: "Followed reply path",
  timeout: "Reply deadline passed",
  bounce: "Email bounced",
};
function readable(value: unknown) {
  return typeof value === "string"
    ? value
        .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "")
        .replaceAll("_", " ")
        .trim()
    : "";
}
export function eventName(type: string) {
  return labels[type] ?? readable(type);
}
function channel(value: unknown) {
  return value === "discord" ? "Discord" : value === "email" ? "Email" : "";
}
export function explanation({ event_type: type, details: d }: Activity) {
  const parts: string[] = [];
  if (type === "continuation_added")
    parts.push(
      d.type === "human_reply"
        ? "Reply approved"
        : d.mode === "review_reminder"
          ? "Review reminder"
          : "Follow-up approved",
    );
  if (type === "fallback")
    parts.push("Delivery via " + channel(d.from) + " failed. Trying " + channel(d.to) + " instead.");
  if (type === "send_aborted")
    parts.push("The send was canceled before delivery. A reply or stop can interrupt a scheduled message.");
  if (type === "timeout") parts.push("No reply arrived in time. Followed the timeout path.");
  if (d.channel) parts.push(channel(d.channel));
  if (d.classification) parts.push(readable(d.classification));
  if (typeof d.confidence === "number") parts.push(Math.round(d.confidence * 100) + "% confidence");
  if (typeof d.seconds === "number") {
    const { value, unit } = duration(d.seconds);
    parts.push(value + " " + (value === 1 ? unit.slice(0, -1) : unit));
  }
  if (typeof d.delayMs === "number") parts.push("Retry in " + Math.ceil(d.delayMs / 1000) + "s");
  parts.push(
    readable(d.reason),
    typeof d.note === "string" && /^Missing \S+ path at /.test(d.note)
      ? "The workflow is missing a path from this step."
      : readable(d.note),
    readable(d.message) || (d.code === "CLOSED_DM" ? "Discord DMs are closed." : ""),
  );
  return parts.filter(Boolean).join(" · ");
}
