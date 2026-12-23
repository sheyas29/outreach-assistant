import { Router, type Response } from "express";
import { z } from "zod";
import { discordIdError, isDiscordId, WorkflowDefinitionSchema, validateWorkflowGraph, type WorkflowError, type WorkflowDefinition } from "@outreach/shared";
import { pool } from "../db/pool.ts";

const text = z.string().trim().min(1);
const streamer = z.strictObject({
  name: text,
  discord_id: text.refine(isDiscordId, discordIdError).nullable().optional(),
  email: text.toLowerCase().pipe(z.email()).nullable().optional(),
  contact_preferences: z.record(z.string(), z.json()).optional(),
});
const campaign = z.strictObject({ name: text, goal: text, workflow_json: WorkflowDefinitionSchema });

export function respond(response: Response, row: unknown) {
  if (!row) return response.status(404).json({ error: "Record not found" });
  return response.json(row);
}

export class InvalidGraph extends Error {
  readonly issues: WorkflowError[];

  constructor(issues: WorkflowError[]) {
    super("Invalid workflow");
    this.issues = issues;
  }
}

export function checkGraph(workflow: WorkflowDefinition) {
  const errors = validateWorkflowGraph(workflow);
  if (errors.length) throw new InvalidGraph(errors);
}

export const resources = Router();
for (const table of ["streamers", "campaigns"] as const) {
  resources.get(`/${table}`, async (_request, response) => {
    const result = await pool.query(`SELECT * FROM ${table} ORDER BY created_at DESC, id`);
    response.json(result.rows);
  });
  resources.get(`/${table}/:id`, async (request, response) => {
    const result = await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [z.uuid().parse(request.params.id)]);
    respond(response, result.rows[0]);
  });
}

resources.post("/streamers", async (request, response) => {
  const input = streamer.parse(request.body);
  const result = await pool.query(
    `INSERT INTO streamers (name, discord_id, email, contact_preferences)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [input.name, input.discord_id, input.email, input.contact_preferences ?? {}]);
  response.status(201).json(result.rows[0]);
});

resources.patch("/streamers/:id", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const data = streamer.partial().refine(value => Object.keys(value).length > 0).parse(request.body);
  const result = await pool.query(
    `UPDATE streamers SET name = COALESCE($2, name),
       discord_id = CASE WHEN $3 THEN $4 ELSE discord_id END,
       email = CASE WHEN $5 THEN $6 ELSE email END,
       contact_preferences = COALESCE($7, contact_preferences)
     WHERE id = $1 RETURNING *`,
    [id, data.name, "discord_id" in data, data.discord_id, "email" in data, data.email, data.contact_preferences]);
  respond(response, result.rows[0]);
});

resources.post("/campaigns", async (request, response) => {
  const data = campaign.parse(request.body);
  checkGraph(data.workflow_json);
  const result = await pool.query(
    "INSERT INTO campaigns (name, goal, workflow_json) VALUES ($1, $2, $3) RETURNING *",
    [data.name, data.goal, data.workflow_json]);
  response.status(201).json(result.rows[0]);
});

resources.patch("/campaigns/:id", async (request, response) => {
  const id = z.uuid().parse(request.params.id);
  const data = campaign.partial().refine(value => Object.keys(value).length > 0).parse(request.body);
  if (data.workflow_json) checkGraph(data.workflow_json);
  const result = await pool.query(
    `UPDATE campaigns SET name = COALESCE($2, name), goal = COALESCE($3, goal),
       workflow_json = COALESCE($4, workflow_json) WHERE id = $1 RETURNING *`,
    [id, data.name, data.goal, data.workflow_json]);
  respond(response, result.rows[0]);
});
