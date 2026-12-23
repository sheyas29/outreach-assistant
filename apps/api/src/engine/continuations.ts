import type { Continuation, RuntimeStep } from "@outreach/shared";
import type { PoolClient } from "pg";
import { transaction } from "../db/transaction.ts";
import { cancelRuntime, enrollmentQuery, hold, log, schedule, type Enrollment } from "./state.ts";

// Keep current_node_id anchored to the pinned graph. Only the enrollment's timer
// and runtimeStepId drive dispatch once an operator has taken over.
async function activate(client: PoolClient, row: Enrollment, step: RuntimeStep) {
  await schedule(client, row.id, row.current_node_id, step.delay_seconds ? "waiting" : "active",
    step.delay_seconds * 1000, undefined, step.id);
  await client.query(
    `UPDATE enrollment_runtime_steps r SET scheduled_at = e.next_action_at
     FROM enrollments e WHERE r.id = $1 AND r.enrollment_id = e.id`, [step.id]);
}

export async function continueEnrollment(id: string, data: Continuation) {
  return transaction(async client => {
    const { rows: [row] } = await client.query<Enrollment>(
      `${enrollmentQuery} WHERE e.id = $1 FOR UPDATE OF e`, [id]);
    if (!row) return "missing";
    if (!["active", "waiting", "awaiting_reply"].includes(row.status) || (row.next_action_at && row.context_json.lease))
      return "conflict";
    // Compare after acquiring the lock. A new reply, competing tab or due
    // reminder invalidates the exact decision the operator was looking at.
    const latest = await client.query<{ id: string }>(
      "SELECT id FROM activity_logs WHERE enrollment_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [id]);
    if ((latest.rows[0]?.id ?? null) !== data.expectedEventId) return "conflict";
    if (row.next_action_at) {
      const timer = await client.query(
        `SELECT 1 FROM enrollment_runtime_steps WHERE enrollment_id = $1 AND id = $2
         AND type = 'wait_recheck' AND status = 'scheduled'`, [id, row.context_json.runtimeStepId]);
      if (!timer.rowCount) return "conflict";
    }
    await cancelRuntime(client, id, "Replaced by the operator.");
    const origin = row.current_node_id;
    const steps: RuntimeStep[] = [];
    async function add(type: RuntimeStep["type"], mode: RuntimeStep["mode"], delay: number,
      message?: Continuation["reply"]) {
      const { rows: [step] } = await client.query<RuntimeStep>(
        `INSERT INTO enrollment_runtime_steps
           (enrollment_id, origin_step_id, type, mode, delay_seconds, scheduled_at, channel, fallback_channel, body)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $5::integer * interval '1 second', $6, $7, $8) RETURNING *`,
        [id, origin, type, mode, delay, message?.channel, message?.fallbackChannel, message?.body]);
      steps.push(step!);
      await log(client, id, "continuation_added", {
        nodeId: step!.id, type, mode, channel: message?.channel, seconds: delay || undefined,
      });
    }
    if (data.reply) await add("human_reply", null, 0, data.reply);
    const check = data.recheck;
    if (check) await add("wait_recheck", check.mode, check.delaySeconds,
      check.mode === "send_followup" ? check.message : undefined);
    await activate(client, row, steps[0]!);
    return "queued";
  });
}

export async function finishRuntime(client: PoolClient, row: Enrollment, step: RuntimeStep, failure?: string) {
  await client.query(
    `UPDATE enrollment_runtime_steps SET status = $2, executed_at = clock_timestamp()
     WHERE id = $1 AND enrollment_id = $3 AND status IN ('scheduled', 'executing')`,
    [step.id, failure ? "failed" : "completed", row.id]);
  if (failure) {
    await cancelRuntime(client, row.id, "The preceding delivery could not be confirmed.");
    await hold(client, row.id, failure, step.id);
    return;
  }
  if (step.mode === "review_reminder") {
    await hold(client, row.id, "Your scheduled check-in is due.", step.id);
    return;
  }
  if (step.type === "human_reply") {
    const { rows: [timer] } = await client.query<RuntimeStep>(
      `SELECT * FROM enrollment_runtime_steps WHERE enrollment_id = $1
       AND type = 'wait_recheck' AND status = 'scheduled'`, [row.id]);
    // Count from successful delivery, even if the immediate send needed retries.
    if (timer) return activate(client, row, timer);
  }
  await client.query(
    `UPDATE enrollments SET status = 'awaiting_reply', next_action_at = NULL, retry_count = 0,
       context_json = context_json - 'lease' - 'retryChannel' WHERE id = $1`, [row.id]);
  await log(client, row.id, "awaiting_reply", { nodeId: step.id });
}
