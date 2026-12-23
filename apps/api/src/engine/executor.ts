import { randomUUID } from "node:crypto";
import type { Channel, RuntimeStep } from "@outreach/shared";
import type { PoolClient } from "pg";
import { ChannelRegistry, unconfigured } from "../channels/registry.ts";
import type { SendPayload, SendResult } from "../channels/types.ts";
import { pool } from "../db/pool.ts";
import { transaction } from "../db/transaction.ts";
import {
  advance, cancelRuntime, enrollmentQuery, enter, hold, log, schedule, stop, superseded,
  type Enrollment, type Node,
} from "./state.ts";
import { renderTemplate } from "./template.ts";
import { finishRuntime } from "./continuations.ts";

interface Dispatch {
  row: Enrollment;
  node: Node;
  channel: Channel;
  messageId: string;
  lease: string;
  payload: SendPayload;
  runtime?: RuntimeStep;
}

async function prepare(client: PoolClient, row: Enrollment, node: Node,
  channel: Channel, runtime?: RuntimeStep): Promise<Dispatch | undefined> {
  const idempotencyKey = `${row.id}:${node.id}:${channel}`;
  const contacts = { discord: row.discord_id, email: row.email };
  const recipient = contacts[channel] ?? "";
  const body = runtime ? runtime.body! :
    renderTemplate(node.template!, { ...row.context_json, name: row.name, goal: row.goal });
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO messages (enrollment_id, channel, direction, recipient, body, delivery_status, idempotency_key)
     VALUES ($1, $2, 'outbound', $3, $4, 'pending', $5)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [row.id, channel, recipient || null, body, idempotencyKey]);
  let messageId = inserted.rows[0]?.id;
  if (!messageId) {
    const { rows: [existing] } = await client.query(
      "SELECT id, delivery_status FROM messages WHERE idempotency_key = $1 FOR UPDATE", [idempotencyKey]);
    if (existing.delivery_status === "sent") {
      if (runtime) await finishRuntime(client, row, runtime);
      else await advance(client, row, "next");
      return;
    }
    if (existing.delivery_status !== "failed" || row.context_json.retryChannel !== channel) {
      const reason = "Check the previous delivery before sending again.";
      if (runtime) await finishRuntime(client, row, runtime, reason);
      else await hold(client, row.id, reason);
      return;
    }
    messageId = existing.id as string;
    await client.query(
      "UPDATE messages SET delivery_status = 'pending', recipient = $2, body = $3 WHERE id = $1",
      [messageId, recipient || null, body]);
  }

  const payload: SendPayload = { enrollmentId: row.id, recipient, body, idempotencyKey };
  if (channel === "email") {
    const { rows } = await client.query<{ email_message_id: string }>(
      `SELECT email_message_id FROM messages WHERE enrollment_id = $1 AND channel = 'email'
         AND email_message_id IS NOT NULL AND delivery_status IN ('sent', 'received')
       ORDER BY created_at DESC, id DESC LIMIT 20`, [row.id]);
    if (rows.length) {
      payload.references = rows.map(item => item.email_message_id).reverse();
      payload.inReplyTo = payload.references.at(-1);
    }
  }
  const lease = randomUUID();
  await client.query(
    `UPDATE enrollments SET next_action_at = now() + interval '1 minute',
       context_json = context_json || jsonb_build_object('lease', $2::text, 'retryChannel', $3::text)
     WHERE id = $1`, [row.id, lease, channel]);
  return {
    row, node, channel, messageId, lease,
    payload, runtime,
  };
}

export async function claimDue(limit: number): Promise<Dispatch[]> {
  return transaction(async client => {
    const { rows } = await client.query<Enrollment>(
      `${enrollmentQuery}
       WHERE e.status IN ('active', 'waiting', 'awaiting_reply') AND e.next_action_at <= now()
       ORDER BY e.next_action_at ASC LIMIT $1 FOR UPDATE OF e SKIP LOCKED`, [limit]);
    const jobs: Dispatch[] = [];
    for (const row of rows) {
      const node = row.workflow.nodes.find(step => step.id === row.current_node_id);
      if (row.superseded) {
        await cancelRuntime(client, row.id, "A newer reply superseded this action.");
        await hold(client, row.id, "A newer reply superseded this action.");
      } else if (row.context_json.runtimeStepId) {
        const { rows: [step] } = await client.query<RuntimeStep>(
          `UPDATE enrollment_runtime_steps SET status = 'executing'
           WHERE id = $1 AND enrollment_id = $2 AND status IN ('scheduled', 'executing') RETURNING *`,
          [row.context_json.runtimeStepId, row.id]);
        if (!step) {
          await hold(client, row.id, "The scheduled check-in is unavailable.");
        } else if (step.mode === "review_reminder") {
          await finishRuntime(client, row, step);
        } else {
          const send: Node = { id: step.id, type: "send", channel: step.channel!,
            fallbackChannel: step.fallback_channel ?? undefined };
          const job = await prepare(client, row, send, row.context_json.retryChannel ?? step.channel!, step);
          if (job) jobs.push(job);
        }
      } else if (row.status === "awaiting_reply") {
        await advance(client, row, "timeout");
      } else if (row.status === "waiting" && node?.type === "wait") {
        await advance(client, row, "next");
      } else if (node?.type === "send" && node.channel) {
        const job = await prepare(client, row, node, row.context_json.retryChannel ?? node.channel);
        if (job) jobs.push(job);
      } else {
        await enter(client, row, row.current_node_id);
      }
    }
    return jobs;
  });
}

async function deliver(job: Dispatch, registry: ChannelRegistry): Promise<SendResult | undefined> {
  const { channel, row, lease, payload } = job;
  if (!payload.recipient) {
    return { ok: false, code: "MISSING_CONTACT", retryable: false, message: "No recipient on file." };
  }
  const adapter = registry.get(channel);
  if (!adapter.isConfigured()) return unconfigured(channel);

  // Autocommit waits for an inbound writer, then releases the lock before provider I/O.
  const eligible = await pool.query(
    `SELECT e.status, e.last_inbound_at FROM enrollments e WHERE e.id = $1
       AND e.status = $2 AND e.context_json->>'lease' = $3
       AND e.next_action_at > clock_timestamp() AND NOT (${superseded}) FOR UPDATE`,
    [row.id, row.status, lease]);
  if (!eligible.rowCount) return;
  return adapter.send(payload);
}

async function finalize(job: Dispatch, result: SendResult | undefined, baseDelayMs: number) {
  const { row, channel, node, lease, messageId, runtime } = job;
  return transaction(async client => {
    const { rows: [current] } = await client.query<Enrollment>(
      `${enrollmentQuery} WHERE e.id = $1 FOR UPDATE OF e`, [row.id]);
    const sent = result?.ok;
    const updated = await client.query(
      `UPDATE messages SET delivery_status = $2, provider_message_id = $3, email_message_id = $4
       WHERE id = $1 AND delivery_status = 'pending'`, [messageId, sent ? "sent" : "failed",
        sent ? result.providerMessageId : null, sent ? result.emailMessageId : null]);
    if (!updated.rowCount) return;
    const event = !result ? "send_aborted" : sent ? "sent" : "send_failed";
    await log(client, row.id, event, { channel, nodeId: node.id, ...result }, messageId);

    // Record the provider outcome even if a reply or manual stop invalidated our lease.
    if (!current || current.status !== row.status || current.context_json.lease !== lease) return;
    if (!result || current.superseded) {
      await cancelRuntime(client, row.id, "Delivery eligibility changed.");
      await hold(client, row.id, "Delivery eligibility changed.");
    } else if (result.ok) {
      if (runtime) await finishRuntime(client, row, runtime);
      else await advance(client, row, "next");
    } else if (result.retryable && row.retry_count < 3) {
      const delayMs = baseDelayMs * 2 ** row.retry_count;
      const retry = { channel, count: row.retry_count + 1 };
      await schedule(client, row.id, row.current_node_id, "waiting", delayMs, retry, runtime?.id);
      if (runtime) await client.query(
        `UPDATE enrollment_runtime_steps SET status = 'scheduled', scheduled_at = e.next_action_at
         FROM enrollments e WHERE enrollment_id = e.id AND enrollment_runtime_steps.id = $1`, [runtime.id]);
      await log(client, row.id, "retry_scheduled", { ...retry, delayMs, nodeId: node.id }, messageId);
    } else if (node.fallbackChannel && channel !== node.fallbackChannel) {
      await log(client, row.id, "fallback", { from: channel, to: node.fallbackChannel, nodeId: node.id });
      await client.query("UPDATE enrollments SET retry_count = 0 WHERE id = $1", [row.id]);
      return prepare(client, { ...row, retry_count: 0 }, node, node.fallbackChannel, runtime);
    } else if (runtime) {
      await finishRuntime(client, row, runtime, "Delivery failed. Review the conversation before trying again.");
    } else if (row.workflow.edges.some(edge => edge.from === node.id && edge.trigger === "on_failure")) {
      await advance(client, row, "on_failure");
    } else {
      await stop(client, row.id, "failed", result.message);
    }
  });
}

export async function dispatch(job: Dispatch, registry: ChannelRegistry, baseDelayMs = 30_000) {
  let attempt: Dispatch | undefined = job;
  while (attempt) {
    // Unexpected throws leave an ambiguous pending intent for review on lease expiry.
    const result = await deliver(attempt, registry);
    attempt = await finalize(attempt, result, baseDelayMs);
  }
}
