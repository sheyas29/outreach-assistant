import { threadKeys } from "../channels/emailThread.ts";
import type { Channel } from "@outreach/shared";
import type { PoolClient } from "pg";
import { explicitOptOut, type Classification, type ReplyInput } from "../ai/gemini.ts";
import { transaction } from "../db/transaction.ts";
import { advance, cancelRuntime, destination, enrollmentQuery, hold, log, stop, type Enrollment } from "./state.ts";

export interface InboundMessage {
  channel: Channel;
  providerEventId: string;
  providerMessageId?: string;
  emailMessageId?: string;
  inReplyTo?: string;
  references?: string[];
  enrollmentId?: string;
  streamerId?: string;
  sender: string;
  body: string;
  classification?: Classification["classification"];
}

export type Ingest = (event: InboundMessage) => Promise<unknown>;

async function resolve(client: PoolClient, event: InboundMessage) {
  let target = event.enrollmentId;
  if (event.channel === "discord" && event.inReplyTo) {
    // Never guess another campaign when a direct Discord reply cannot be verified.
    const { rows } = await client.query<{ enrollment_id: string }>(
      `SELECT DISTINCT enrollment_id FROM messages WHERE channel = 'discord' AND direction = 'outbound'
         AND delivery_status = 'sent' AND provider_message_id = $1 LIMIT 2`, [event.inReplyTo]);
    if (rows.length > 1) return "ambiguous_multiple_enrollments";
    if (!rows[0] || (target && target !== rows[0].enrollment_id)) return "unknown_discord_reference";
    target = rows[0].enrollment_id;
  }
  const thread = threadKeys(event);
  if (!target && event.channel === "email" && thread.length) {
    const matches = await client.query<{ enrollment_id: string }>(
      `SELECT DISTINCT enrollment_id FROM messages
       WHERE channel = 'email' AND direction = 'outbound' AND lower(btrim(email_message_id, ' <>')) = ANY($1::text[]) LIMIT 2`,
      [thread]);
    if (matches.rows.length > 1) return "ambiguous_multiple_enrollments";
    target = matches.rows[0]?.enrollment_id;
  }

  // Never redirect a known thread to another campaign if its sender does not match.
  const { rows } = await client.query<Enrollment>(
    `${enrollmentQuery}
     WHERE ($1::uuid IS NULL OR e.streamer_id = $1)
       AND (($2 = 'discord' AND s.discord_id = $3) OR ($2 = 'email' AND lower(btrim(s.email, ' <>')) = lower($3)))
       AND CASE WHEN $4::uuid IS NULL THEN e.status IN ('active', 'waiting', 'awaiting_reply')
                ELSE e.id = $4 END
     ORDER BY e.id LIMIT CASE WHEN $2 = 'email' THEN 2 END FOR UPDATE OF e`,
    [event.streamerId, event.channel, event.sender.trim(), target]);
  if (rows.length === 1) return rows[0]!;
  if (event.channel === "email") return rows.length ? "ambiguous_multiple_enrollments" : "no_matching_enrollment";
  if (target) return "discord_sender_mismatch";
  if (!rows.length) {
    const known = await client.query("SELECT 1 FROM streamers WHERE discord_id = $1", [event.sender.trim()]);
    return known.rowCount ? "no_active_enrollment" : "no_enrollment_for_discord_id";
  }

  // With all candidates locked, prefer the newest successful DM, never a scheduled check-in.
  // Equal latest timestamps or no sent DM provide no reliable evidence of intent.
  const latest = await client.query<{ enrollment_id: string }>(
    `SELECT enrollment_id FROM messages
     WHERE enrollment_id = ANY($1::uuid[]) AND channel = 'discord'
       AND direction = 'outbound' AND delivery_status = 'sent'
     GROUP BY enrollment_id ORDER BY max(created_at) DESC FETCH FIRST 1 ROW WITH TIES`,
    [rows.map(row => row.id)]);
  if (latest.rows.length !== 1) return "ambiguous_multiple_enrollments";
  return rows.find(row => row.id === latest.rows[0]!.enrollment_id)!;
}

async function reply(client: PoolClient, row: Enrollment) {
  // A continuation leaves the original graph behind, even when its timer was cancelled.
  if (row.context_json.runtimeStepId || !row.next_action_at) {
    await hold(client, row.id, "New reply requires review.", row.context_json.runtimeStepId ?? row.current_node_id);
    return;
  }
  // A reply during a delay can skip waits, but must never jump over another send.
  let step = row.workflow.nodes.find(node => node.id === row.current_node_id);
  if (row.status === "waiting" && step?.type === "send") {
    const next = destination(row.workflow, step.id, "next");
    step = row.workflow.nodes.find(node => node.id === next);
  }
  while (step?.type === "wait") {
    const next = destination(row.workflow, step.id, "next");
    step = row.workflow.nodes.find(node => node.id === next);
  }
  if (step?.type === "await_reply") {
    await advance(client, { ...row, current_node_id: step.id }, "reply");
    return;
  }
  await hold(client, row.id, "Reply received without a reply branch.");
}

export async function processInboundMessage(event: InboundMessage,
  classify?: (input: ReplyInput) => Promise<Classification>) {
  return transaction(async client => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO messages (channel, direction, sender, body, delivery_status, provider_event_id,
                            provider_message_id, email_message_id, in_reply_to)
       VALUES ($1, 'inbound', $2, $3, 'received', $4, $5, $6, $7)
       ON CONFLICT (channel, provider_event_id) DO NOTHING RETURNING id`,
      [event.channel, event.sender, event.body, event.providerEventId,
        event.providerMessageId, event.emailMessageId, event.inReplyTo]);
    const message = inserted.rows[0];
    if (!message) return { duplicate: true };

    const row = await resolve(client, event);
    if (typeof row === "string") {
      await log(client, null, "unresolved_inbound", { channel: event.channel, reason: row }, message.id);
      return { duplicate: false, enrollmentId: null };
    }
    const active = ["active", "waiting", "awaiting_reply"].includes(row.status);
    let decision: Classification | Pick<Classification, "classification"> = { classification: event.classification ?? "reply" };
    // The production classifier checks opt-outs locally before any Gemini request.
    // Apply the same guard to direct ingestion without a classifier.
    if (active && !classify && explicitOptOut(event.body)) {
      decision = { classification: "opt_out", confidence: 1, reason: "Explicit opt-out keyword." };
    } else if (active && classify) {
      const { rows } = await client.query<ReplyInput["recentMessages"][number]>(
        `SELECT direction, left(body, 2000) AS body FROM messages WHERE enrollment_id = $1
           AND delivery_status IN ('sent', 'received') ORDER BY created_at DESC, id DESC LIMIT 6`, [row.id]);
      decision = await classify({ campaignGoal: row.goal, recentMessages: rows.reverse(), inboundBody: event.body });
    }
    await client.query("UPDATE messages SET enrollment_id = $2 WHERE id = $1", [message.id, row.id]);
    await client.query(
      `UPDATE enrollments SET last_inbound_at = clock_timestamp(),
         context_json = context_json - 'lease' WHERE id = $1`, [row.id]);
    const runtimeId = row.context_json.runtimeStepId;
    await log(client, row.id, "inbound", runtimeId ? { ...decision, nodeId: runtimeId } : decision, message.id);
    if (active) {
      if (decision.classification === "reply") {
        await cancelRuntime(client, row.id, "New reply received.");
        await reply(client, row);
      } else await stop(client, row.id, decision.classification === "goal_met" ? "completed" : "opted_out");
    }
    return { duplicate: false, enrollmentId: row.id };
  });
}
