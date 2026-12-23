import { Router } from "express";
import { z } from "zod";
import { requiresDiscord, ContinuationSchema, EnrollmentStatusSchema, WorkflowDefinitionSchema } from "@outreach/shared";
import { pool } from "../db/pool.ts";
import { transaction } from "../db/transaction.ts";
import { stop } from "../engine/state.ts";
import { continueEnrollment } from "../engine/continuations.ts";
import { checkGraph, respond } from "./resources.ts";

export const enrollments = Router();
const targets = z.union([
  z.strictObject({ streamerId: z.uuid() }).transform(data => [data.streamerId]),
  z.strictObject({ streamerIds: z.array(z.uuid()).min(1) }).transform(data => data.streamerIds),
]);

enrollments.post("/campaigns/:id/enrollments", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const ids = targets.parse(request.body);
  const rows = await transaction(async client => {
    const campaign = await client.query("SELECT workflow_json FROM campaigns WHERE id = $1 FOR SHARE", [id]);
    if (!campaign.rowCount) return;
    const graph = WorkflowDefinitionSchema.parse(campaign.rows[0].workflow_json);
    checkGraph(graph);
    const contacts = await client.query(
      `SELECT discord_id, email FROM streamers s WHERE s.id = ANY($1::uuid[])
       AND NOT EXISTS (SELECT 1 FROM enrollments WHERE campaign_id = $2 AND streamer_id = s.id)
       ORDER BY s.id FOR SHARE`, [ids, id]);
    if (contacts.rows.some(contact => requiresDiscord(graph, contact))) {
      throw new z.ZodError([{ code: "custom", path: ["streamerIds"],
        message: "A valid Discord user ID is required when no usable email route exists." }]);
    }
    const result = await client.query(
      `INSERT INTO enrollments (campaign_id, streamer_id, current_node_id, status, next_action_at, context_json)
       SELECT $1, target, $3, 'active', now(),
              jsonb_build_object('scheduledAt', now(), 'workflow', $4::jsonb)
       FROM unnest($2::uuid[]) AS target ORDER BY target
       ON CONFLICT (campaign_id, streamer_id) DO NOTHING RETURNING *`,
      [id, ids, graph.startNodeId, graph]);
    return result.rows;
  });
  if (!rows) return response.status(404).json({ error: "Campaign not found" });
  response.status(rows.length ? 201 : 200).json({ enrollments: rows, skipped: ids.length - rows.length });
});

enrollments.get("/enrollments", async (request, response) => {
  const filters = z.strictObject({
    campaignId: z.uuid().optional(),
    status: EnrollmentStatusSchema.optional(),
  }).parse(request.query);
  const result = await pool.query(
    `SELECT e.*, (backup.enrollment_id IS NOT NULL) AS via_backup,
       CASE WHEN e.next_action_at IS NULL AND e.status IN ('active','waiting','awaiting_reply')
                         AND NOT (e.context_json ? 'runtimeStepId')
       THEN (SELECT CASE WHEN details->'nextMove'->>'recommendedAction' IS NOT NULL THEN
               jsonb_build_object('recommendedAction', details->'nextMove'->>'recommendedAction',
               'suggestedDelaySeconds', details->'nextMove'->'suggestedDelaySeconds')
               END FROM activity_logs WHERE enrollment_id = e.id AND event_type IN ('inbound','continuation_added','sent')
             ORDER BY created_at DESC, id DESC LIMIT 1) END AS review_hint
     FROM enrollments e LEFT JOIN (
       SELECT DISTINCT enrollment_id FROM activity_logs WHERE event_type IN ('fallback', 'on_failure')
     ) backup ON backup.enrollment_id = e.id
     WHERE ($1::uuid IS NULL OR campaign_id = $1)
       AND ($2::text IS NULL OR status = $2) ORDER BY e.created_at DESC, e.id`,
    [filters.campaignId, filters.status]);
  response.json(result.rows);
});

enrollments.get("/enrollments/:id", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const result = await pool.query(
    `SELECT to_jsonb(e) AS enrollment, to_jsonb(s) AS streamer,
            jsonb_build_object('id', c.id, 'name', c.name, 'goal', c.goal) AS campaign,
            (SELECT details->'nextMove' FROM activity_logs WHERE enrollment_id = e.id AND event_type = 'inbound'
             ORDER BY created_at DESC, id DESC LIMIT 1) AS "nextMove",
            COALESCE((SELECT jsonb_agg(r ORDER BY r.created_at, r.id)
                      FROM enrollment_runtime_steps r WHERE r.enrollment_id = e.id), '[]') AS continuations,
            COALESCE((SELECT jsonb_agg(m ORDER BY m.created_at, m.id)
                      FROM messages m WHERE m.enrollment_id = e.id), '[]') AS messages,
            COALESCE((SELECT jsonb_agg(a ORDER BY a.created_at, a.id)
                      FROM activity_logs a WHERE a.enrollment_id = e.id), '[]') AS activity_logs
     FROM enrollments e JOIN streamers s ON s.id = e.streamer_id
     JOIN campaigns c ON c.id = e.campaign_id WHERE e.id = $1`, [id]);
  respond(response, result.rows[0]);
});

enrollments.post("/enrollments/:id/continue", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const result = await continueEnrollment(id, ContinuationSchema.parse(request.body));
  if (result === "missing") return response.status(404).json({ error: "Enrollment not found" });
  if (result === "conflict") return response.status(409).json({
    error: "This enrollment has changed or is no longer available. Refresh and review the latest activity.",
  });
  response.status(202).json({ queued: true });
});

enrollments.post("/enrollments/:id/stop", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const data = z.strictObject({
    reason: z.enum(["completed", "opted_out"]),
    note: z.string().trim().optional(),
  }).parse(request.body);
  const row = await transaction(async client => {
    const updated = await stop(client, id, data.reason, data.note);
    if (updated) return updated;
    return (await client.query("SELECT * FROM enrollments WHERE id = $1", [id])).rows[0];
  });
  respond(response, row);
});

enrollments.get("/activity", async (request, response) => {
  const { limit } = z.strictObject({ limit: z.coerce.number().int().min(1).max(500).default(50) })
    .parse(request.query);
  const result = await pool.query(
    `SELECT a.*, s.id AS streamer_id, s.name AS streamer_name, c.id AS campaign_id, c.name AS campaign_name
     FROM activity_logs a LEFT JOIN enrollments e ON e.id = a.enrollment_id
     LEFT JOIN streamers s ON s.id = e.streamer_id LEFT JOIN campaigns c ON c.id = e.campaign_id
     ORDER BY a.created_at DESC, a.id DESC LIMIT $1`, [limit]);
  response.json(result.rows);
});
