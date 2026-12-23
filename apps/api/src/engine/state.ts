import type { Channel, EnrollmentStatus, WorkflowDefinition } from "@outreach/shared";
import type { PoolClient } from "pg";

export type Node = WorkflowDefinition["nodes"][number];
type Trigger = WorkflowDefinition["edges"][number]["trigger"];
export type StopReason = "completed" | "stopped" | "opted_out" | "failed";

export interface Enrollment {
  id: string;
  current_node_id: string;
  status: EnrollmentStatus;
  retry_count: number;
  context_json: Record<string, unknown> & { retryChannel?: Channel; runtimeStepId?: string };
  next_action_at: Date | null;
  workflow: WorkflowDefinition;
  name: string;
  goal: string;
  discord_id: string | null;
  email: string | null;
  superseded: boolean;
}

export const superseded = `e.last_inbound_at IS NOT NULL AND
  (e.context_json->>'scheduledAt' IS NULL OR
   e.last_inbound_at >= (e.context_json->>'scheduledAt')::timestamptz)`;

export const enrollmentQuery = `
  SELECT e.id, e.current_node_id, e.status, e.retry_count, e.context_json, e.next_action_at,
         COALESCE(e.context_json->'workflow', c.workflow_json) AS workflow,
         s.name, c.goal, s.discord_id, s.email, (${superseded}) AS superseded
    FROM enrollments e
    JOIN campaigns c ON c.id = e.campaign_id
    JOIN streamers s ON s.id = e.streamer_id`;

export function destination(workflow: WorkflowDefinition, from: string, trigger: Trigger) {
  return workflow.edges.find(edge => edge.from === from && edge.trigger === trigger)?.to;
}

export async function log(client: PoolClient, enrollmentId: string | null, event: string,
  details: Record<string, unknown> = {}, messageId?: string) {
  await client.query(
    `INSERT INTO activity_logs (enrollment_id, event_type, details, message_id, created_at)
     VALUES ($1, $2, $3, $4, clock_timestamp())`, [enrollmentId, event, details, messageId]);
}

// All writers take the enrollment lock first, including the scheduler and inbound ingestion.
export async function cancelRuntime(client: PoolClient, id: string, reason: string) {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE enrollment_runtime_steps SET status = 'cancelled', cancelled_reason = $2
     WHERE enrollment_id = $1 AND status IN ('scheduled', 'executing') RETURNING id`, [id, reason]);
  for (const step of rows) await log(client, id, "continuation_cancelled", { nodeId: step.id, reason });
}

export async function stop(client: PoolClient, id: string, reason: StopReason, note?: string) {
  const result = await client.query(
    `UPDATE enrollments SET status = $2, next_action_at = NULL,
       context_json = context_json - 'lease' - 'retryChannel' - 'runtimeStepId'
     WHERE id = $1 AND status IN ('active', 'waiting', 'awaiting_reply') RETURNING *`,
    [id, reason]);
  if (result.rowCount) {
    await cancelRuntime(client, id, reason);
    await log(client, id, reason, { note });
  }
  return result.rows[0];
}

export async function schedule(client: PoolClient, id: string, nodeId: string,
  status: "active" | "waiting" | "awaiting_reply" = "active", delayMs = 0,
  retry?: { channel: Channel; count: number }, runtimeStepId?: string) {
  await client.query(
    `UPDATE enrollments SET current_node_id = $2, status = $3,
       next_action_at = scheduled.at + $4 * interval '1 millisecond',
       retry_count = $5,
       context_json = (context_json - 'lease' - 'retryChannel' - 'runtimeStepId') ||
         jsonb_build_object('scheduledAt', scheduled.at) || $6::jsonb
     FROM (SELECT clock_timestamp() AS at) scheduled WHERE id = $1`,
    [id, nodeId, status, delayMs, retry?.count ?? 0, { retryChannel: retry?.channel, runtimeStepId }]);
}

export async function advance(client: PoolClient, row: Enrollment, trigger: Trigger) {
  const next = destination(row.workflow, row.current_node_id, trigger);
  if (!next) {
    await stop(client, row.id, "failed", `Missing ${trigger} path at ${row.current_node_id}`);
    return;
  }
  await log(client, row.id, trigger, { from: row.current_node_id, to: next });
  await enter(client, row, next);
}

export async function enter(client: PoolClient, row: Enrollment, nodeId: string) {
  const node = row.workflow.nodes.find(step => step.id === nodeId);
  if (!node) {
    await stop(client, row.id, "failed", "Unknown workflow step");
    return;
  }
  if (node.type === "wait" || node.type === "await_reply") {
    const status = node.type === "wait" ? "waiting" : "awaiting_reply";
    const seconds = node.type === "wait" ? node.waitSeconds : node.timeoutSeconds;
    await schedule(client, row.id, nodeId, status, seconds! * 1000);
    await log(client, row.id, status, { nodeId, seconds });
    return;
  }
  await schedule(client, row.id, nodeId);
  if (node.type === "review") await hold(client, row.id, "This step requires human review.", nodeId);
  if (node.type === "end") await stop(client, row.id, node.outcome ?? "completed");
}

export async function hold(client: PoolClient, id: string, reason: string, nodeId?: string) {
  await client.query(
    `UPDATE enrollments SET next_action_at = NULL, retry_count = 0,
       context_json = context_json - 'lease' - 'retryChannel' - 'runtimeStepId' WHERE id = $1`, [id]);
  await log(client, id, "review_required", { reason, nodeId });
}
