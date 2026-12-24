import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Channel, WorkflowDefinition } from "@outreach/shared";
import { ChannelRegistry } from "../src/channels/registry.ts";
import type { SendPayload, SendResult } from "../src/channels/types.ts";
import type { InboundMessage } from "../src/engine/inbound.ts";
import { DiscordChannelAdapter, createDiscordClient, discordListener } from "../src/channels/discord.ts";
import { EmailChannelAdapter } from "../src/channels/email.ts";
import { ImapEmailPoller, outreachFilter } from "../src/channels/emailPoller.ts";
import { classifyInboundReply } from "../src/ai/gemini.ts";

const file = new URL("../../../.env", import.meta.url);
if (existsSync(file)) process.loadEnvFile(file);
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set TEST_DATABASE_URL or DATABASE_URL to run PostgreSQL tests.");
const admin = new Pool({ connectionString });
const schema = "test_" + randomUUID().replaceAll("-", "");
const scoped = new URL(connectionString);
scoped.searchParams.set("options", "-c search_path=" + schema);
process.env.DATABASE_URL = scoped.href;

process.env.SIGNUP_INVITE_CODE = "";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";

// Import the production singleton only after selecting the private schema.
const { pool } = await import("../src/db/pool.ts");
const { migrate } = await import("../src/db/migrate.ts");
const { app } = await import("../src/app.ts");
const { tickOnce, createScheduler } = await import("../src/engine/scheduler.ts");
const { claimDue, dispatch } = await import("../src/engine/executor.ts");
const { processInboundMessage } = await import("../src/engine/inbound.ts");
let server: Server;
let origin: string;
let fixtureCookie: string;

function authPost(action: string, data: unknown) {
  return fetch(origin + "/auth/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
}

function cookieOf(response: Response) {
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing session cookie");
  return cookie;
}

async function authenticateFixture() {
  const response = await authPost("signup", {
    email: "fixture@example.org", name: "Fixture", password: randomUUID(),
  });
  expect(response.status).toBe(201);
  return cookieOf(response);
}

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const result = await pool.query("SELECT current_schema() AS name");
  expect(result.rows[0].name).toBe(schema);
  await migrate();
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api";
  fixtureCookie = await authenticateFixture();
});

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const response = await fetch(origin + path, {
    method, headers: { cookie: fixtureCookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  expect(response.status, JSON.stringify(data)).toBe(status);
  return data;
}

const workflow: WorkflowDefinition = {
  startNodeId: "dm",
  nodes: [
    { id: "dm", type: "send", channel: "discord", fallbackChannel: "email",
      template: "Hi {{name}} {{goal}} {{custom}} {{absent}}{{constructor}}" },
    { id: "delay", type: "wait", waitSeconds: 30 },
    { id: "listen", type: "await_reply", timeoutSeconds: 120 },
    { id: "follow", type: "send", channel: "email", template: "Follow up" },
    { id: "done", type: "end" },
  ],
  edges: [
    { id: "a", from: "dm", to: "delay", trigger: "next" },
    { id: "b", from: "delay", to: "listen", trigger: "next" },
    { id: "c", from: "listen", to: "done", trigger: "reply" },
    { id: "d", from: "listen", to: "follow", trigger: "timeout" },
    { id: "e", from: "follow", to: "done", trigger: "next" },
    { id: "f", from: "follow", to: "done", trigger: "on_failure" },
  ],
};
const person = { name: "Sky", discord_id: "123", email: " Sky@Example.org " };
const campaign = { name: "Launch", goal: "Book a call", workflow_json: workflow };

async function enroll(streamerId?: string, graph = workflow) {
  const id = streamerId ?? (await api("/streamers", "POST", person, 201)).id;
  const created = await api("/campaigns", "POST", { ...campaign, workflow_json: graph }, 201);
  const result = await api(`/campaigns/${created.id}/enrollments`, "POST", { streamerId: id }, 201);
  return result.enrollments[0].id as string;
}

const detail = (id: string) => api("/enrollments/" + id);
const due = (id: string) => pool.query("UPDATE enrollments SET next_action_at = now() WHERE id = $1", [id]);
const inbound = (changes: Partial<InboundMessage> = {}) => processInboundMessage({
  providerEventId: randomUUID(), sender: "123", channel: "discord", body: "Hello", classification: "reply",
  ...changes,
});

const sent: SendResult = { ok: true, providerMessageId: "accepted", emailMessageId: "<mail>" };
const closed: SendResult = { ok: false, code: "CLOSED_DM", retryable: false, message: "DMs closed" };
const limited: SendResult = { ok: false, code: "RATE_LIMITED", retryable: true, message: "Slow down" };
const calls: (SendPayload & { channel: Channel })[] = [];
let send: (channel: Channel) => Promise<SendResult>;
const registry = new ChannelRegistry();
for (const channel of ["discord", "email"] as const) {
  registry.register({
    channel, isConfigured: () => true,
    async send(payload) {
      calls.push({ ...payload, channel });
      return send(channel);
    },
  });
}
const tick = () => tickOnce({ registry, baseDelayMs: 1000 });

beforeEach(async () => {
  await pool.query(`TRUNCATE ${schema}.streamers, ${schema}.campaigns CASCADE`);
  calls.length = 0;
  send = async channel => channel === "email" ? sent : { ok: true, providerMessageId: "dm" };
});

it("keeps health public and gates the whole API before validation or AI calls", async () => {
  expect((await fetch(origin + "/health")).status).toBe(200);
  for (const path of ["/campaigns", "/streamers", "/enrollments", "/activity", "/auth/me", "/future"]) {
    expect((await fetch(origin + path)).status).toBe(401);
  }
  for (const path of ["/ai/generate-workflow", "/campaigns", "/enrollments/bad/continue", "/auth/signout"]) {
    expect((await fetch(origin + path, { method: "POST" })).status).toBe(401);
  }
  expect((await fetch(origin + "/auth/signout", {
    method: "POST", headers: { cookie: fixtureCookie, origin: "https://other.example" },
  })).status).toBe(403);
});

it("validates invited signup, normalizes email and stores only a session digest", async () => {
  const { env } = await import("../src/env.ts");
  const inviteCode = randomUUID();
  const credentials = { name: " Sky ", email: " Sky@Example.org ", password: randomUUID() };
  env.SIGNUP_INVITE_CODE = inviteCode;
  try {
    expect((await authPost("signup", { ...credentials, password: "short" })).status).toBe(400);
    expect((await authPost("signup", credentials)).status).toBe(403);
    expect((await authPost("signup", { ...credentials, inviteCode: randomUUID() })).status).toBe(403);
    const response = await authPost("signup", { ...credentials, inviteCode });
    expect(response.status).toBe(201);
    const user = await response.json();
    expect(user).toEqual({ id: expect.any(String), name: "Sky", email: "sky@example.org" });
    expect((await authPost("signup", { ...credentials, email: user.email, inviteCode })).status).toBe(409);
    const cookie = cookieOf(response);
    const attrs = response.headers.get("set-cookie")!.split(";").slice(1).map(s => s.trim());
    expect(attrs).toEqual(expect.arrayContaining(["HttpOnly", "SameSite=Lax"]));
    expect(attrs).not.toContain("Secure");
    const hash = createHash("sha256").update(cookie.split("=")[1]!).digest("hex");
    const me = () => fetch(origin + "/auth/me", { headers: { cookie } });
    expect(await (await me()).json()).toEqual(user);
    const expired = await pool.query("UPDATE sessions SET expires_at = now() WHERE token_hash = $1", [hash]);
    expect(expired.rowCount).toBe(1);
    expect((await me()).status).toBe(401);
  } finally {
    env.SIGNUP_INVITE_CODE = "";
  }
});

it("rejects bad credentials uniformly and revokes signed-in sessions in PostgreSQL", async () => {
  const credentials = { email: "login@example.org", password: randomUUID() };
  const account = await authPost("signup", { ...credentials, name: "Login" });
  expect(account.status).toBe(201);
  for (const invalid of [{ ...credentials, password: "wrong" }, { ...credentials, email: "unknown@example.org" }]) {
    const response = await authPost("signin", invalid);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Invalid email or password." });
  }
  const response = await authPost("signin", credentials);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(await account.json());
  const cookie = cookieOf(response);
  const headers = { cookie };
  expect((await fetch(origin + "/campaigns", { headers })).status).toBe(200);
  const logout = await fetch(origin + "/auth/signout", { method: "POST", headers });
  expect(logout.status).toBe(200);
  expect(logout.headers.get("set-cookie")?.includes("Expires=Thu, 01 Jan 1970")).toBe(true);
  expect((await fetch(origin + "/campaigns", { headers })).status).toBe(401);
  const hash = createHash("sha256").update(cookie.split("=")[1]!).digest("hex");
  expect((await pool.query("SELECT id FROM sessions WHERE token_hash = $1", [hash])).rowCount).toBe(0);
});

it("seeds sample campaigns once without overwriting edits or enrolling anyone", async () => {
  const { seed } = await import("../src/db/seed.ts");
  expect((await Promise.all([seed(), seed()])).sort()).toEqual([0, 2]);
  await pool.query("UPDATE campaigns SET goal = 'Edited'");
  expect(await seed()).toBe(0);
  expect((await pool.query("SELECT goal FROM campaigns")).rows).toEqual([{ goal: "Edited" }, { goal: "Edited" }]);
  expect((await pool.query("SELECT id FROM enrollments")).rows).toEqual([]);
});

it("validates streamer, campaign and enrollment requests, handles duplicates and records manual stops", async () => {
  await api("/streamers", "POST", { name: "  " }, 400);
  const sky = await api("/streamers", "POST", person, 201);
  expect(sky.email).toBe("sky@example.org");
  await api("/streamers", "POST", person, 409);
  const other = await api("/streamers", "POST", { name: "Bee", discord_id: "456" }, 201);
  await api("/streamers/" + other.id, "PATCH", { discord_id: "123" }, 409);
  await api("/streamers/" + other.id, "PATCH", { email: " B@example.org " });
  expect((await api("/streamers/" + other.id)).email).toBe("b@example.org");
  expect(await api("/streamers")).toHaveLength(2);
  const invalid = { ...workflow, startNodeId: "lost" };
  const dangling = { ...workflow, edges: [{ id: "oops", from: "dm", to: "missing", trigger: "next" }] };
  const broken = await api("/campaigns", "POST", { ...campaign, workflow_json: dangling }, 400);
  expect(broken.errors).toContainEqual({ edgeId: "oops", reason: expect.any(String) });
  const bad = await api("/campaigns", "POST", { ...campaign, workflow_json: invalid }, 400);
  expect(bad.errors).toContainEqual({ nodeId: "lost", reason: expect.any(String) });
  const created = await api("/campaigns", "POST", campaign, 201);
  const path = "/campaigns/" + created.id;
  expect(await api("/campaigns")).toHaveLength(1);
  await api(path, "PATCH", { workflow_json: invalid }, 400);
  await api(path, "PATCH", { name: "Renamed" });
  expect((await api(path)).name).toBe("Renamed");
  await api(path + "/enrollments", "POST", { streamerIds: [sky.id, randomUUID()] }, 400);
  expect(await api("/enrollments")).toHaveLength(0);
  const batch = await api(path + "/enrollments", "POST", { streamerIds: [sky.id, other.id, sky.id] }, 201);
  expect(batch.skipped).toBe(1);
  expect(await api(path + "/enrollments", "POST", { streamerId: sky.id })).toEqual({ enrollments: [], skipped: 1 });
  expect(await api("/enrollments?status=active&campaignId=" + created.id)).toHaveLength(2);
  await api("/enrollments?status=bad", "GET", undefined, 400);
  const id = batch.enrollments[0].id;
  const before = await detail(id);
  expect(before.enrollment).toMatchObject({ status: "active", current_node_id: "dm" });
  expect(before.campaign.id).toBe(created.id);
  await api("/enrollments/" + id + "/stop", "POST", { reason: "opted_out", note: "Requested" });
  expect(await api("/activity?limit=1")).toMatchObject([{
    streamer_name: before.streamer.name, campaign_name: "Renamed", details: { note: "Requested" },
  }]);
  await api("/activity?limit=0", "GET", undefined, 400);
  expect((await detail(id)).enrollment.next_action_at).toBeNull();
  await pool.query("UPDATE campaigns SET workflow_json = $1 WHERE id = $2", [invalid, created.id]);
  await api(path + "/enrollments", "POST", { streamerId: sky.id }, 400);
});

it("runs the enrolled graph through wait, timeout, follow-up and completion despite later edits", async () => {
  const id = await enroll();
  await pool.query(`UPDATE enrollments SET context_json = context_json || '{"custom":"today"}'::jsonb`);
  const { campaign } = await detail(id);
  await api("/campaigns/" + campaign.id, "PATCH", {
    workflow_json: { startNodeId: "end", nodes: [{ id: "end", type: "end" }], edges: [] },
  });
  await tick();
  expect(calls[0]?.body).toBe("Hi Sky Book a call today ");
  expect((await detail(id)).enrollment).toMatchObject({ status: "waiting", current_node_id: "delay" });
  await tick();
  expect((await detail(id)).enrollment.status).toBe("waiting");
  await due(id);
  await tick();
  expect((await detail(id)).enrollment.status).toBe("awaiting_reply");
  await due(id);
  await tick();
  expect((await detail(id)).enrollment.current_node_id).toBe("follow");
  await tick();
  const result = await detail(id);
  expect(result.activity_logs).toContainEqual(expect.objectContaining({ event_type: "timeout" }));
  expect(result.enrollment).toMatchObject({ status: "completed", next_action_at: null });
  expect(result.messages).toMatchObject([
    { channel: "discord", provider_message_id: "dm" },
    { channel: "email", email_message_id: "<mail>" },
  ]);
});

it("opts out before a Gemini 503 can route an unsubscribe email to the reply end", async () => {
  const id = await enroll();
  await tick();
  await tick();
  await due(id);
  await tick();
  expect((await detail(id)).enrollment.status).toBe("awaiting_reply");
  const generate = vi.fn().mockRejectedValue({ status: 503 });
  await processInboundMessage({
    channel: "email", sender: "sky@example.org", providerEventId: randomUUID(),
    body: "Not interested right now, please unsubscribe me.",
  }, input => classifyInboundReply(input, { model: "test", generate }));
  const result = await detail(id);
  expect(generate).not.toHaveBeenCalled();
  expect(result.activity_logs).toContainEqual(expect.objectContaining({
    event_type: "inbound", details: expect.objectContaining({ classification: "opt_out", confidence: 1 }),
  }));
  expect(result.enrollment).toMatchObject({ status: "opted_out", next_action_at: null });
});

it.each(["goal_met", "opt_out"] as const)("lets %s win between claim and dispatch and stays stopped", async classification => {
  const id = await enroll();
  const [job] = await claimDue(1);
  expect((await detail(id)).messages[0].delivery_status).toBe("pending");
  await inbound({ enrollmentId: id, classification });
  await dispatch(job!, registry);
  await inbound({ enrollmentId: id });
  await tick();
  expect(calls).toHaveLength(0);
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({
    status: classification === "goal_met" ? "completed" : "opted_out", next_action_at: null,
  });
  expect(result.messages[0].delivery_status).toBe("failed");
});

it("waits for an overlapping inbound transaction before the final eligibility check", async () => {
  const id = await enroll();
  const [job] = await claimDue(1);
  const gate = await pool.connect();
  // Block the inbound log after the handler locks the enrollment. Wait for the
  // dispatch read to queue behind that writer before letting the stop commit.
  async function blockedBy(pid: number) {
    const { rows } = await pool.query(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
    return rows[0]?.pid;
  }
  let incoming;
  let delivery;
  try {
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE activity_logs IN SHARE MODE");
    const { rows: [gateSession] } = await gate.query("SELECT pg_backend_pid() AS pid");
    incoming = inbound({ enrollmentId: id, classification: "goal_met" });
    const writer = await vi.waitUntil(() => blockedBy(gateSession.pid));
    delivery = dispatch(job!, registry);
    await vi.waitUntil(() => blockedBy(writer));
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await Promise.all([incoming, delivery]);
  }
  expect(calls).toHaveLength(0);
  expect((await detail(id)).enrollment.status).toBe("completed");
});

it("rechecks a newer inbound timestamp even when status is unchanged", async () => {
  const id = await enroll();
  const [job] = await claimDue(1);
  await pool.query("UPDATE enrollments SET last_inbound_at = clock_timestamp()");
  await dispatch(job!, registry);
  expect(calls).toHaveLength(0);
  expect((await detail(id)).enrollment.next_action_at).toBeNull();
});

it("allows an inbound stop during provider I/O, retaining the actual delivery outcome", async () => {
  const id = await enroll();
  send = async () => {
    await inbound({ enrollmentId: id, classification: "opt_out" });
    return sent;
  };
  await tick();
  await tick();
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({ status: "opted_out", next_action_at: null });
  expect(result.messages[0].delivery_status).toBe("sent");
  expect(calls).toHaveLength(1);
});

it.each(["pending", "sent"])("never re-emits a %s key after a restart", async status => {
  const id = await enroll();
  await claimDue(1);
  await pool.query("UPDATE messages SET delivery_status = $1", [status]);
  await due(id);
  await tick();
  await tick();
  expect(calls).toHaveLength(0);
  const result = await detail(id);
  expect(result.messages).toHaveLength(1);
  if (status === "sent") expect(result.enrollment.status).toBe("waiting");
  else expect(result.enrollment.next_action_at).toBeNull();
});

it.each([true, false])("preserves both delivery attempts with Discord contact present = %s", async present => {
  const id = await enroll();
  if (!present) await pool.query("UPDATE streamers SET discord_id = NULL");
  send = async channel => channel === "discord" ? closed : sent;
  await tick();
  const result = await detail(id);
  expect(result.messages).toMatchObject([
    { delivery_status: "failed", idempotency_key: id + ":dm:discord" },
    { delivery_status: "sent", idempotency_key: id + ":dm:email" },
  ]);
  expect(result.activity_logs).toContainEqual(expect.objectContaining({
    event_type: "send_failed", details: expect.objectContaining({ code: present ? "CLOSED_DM" : "MISSING_CONTACT" }),
  }));
  expect(result.activity_logs).toContainEqual(expect.objectContaining({ event_type: "sent" }));
  expect(calls.map(call => call.channel)).toEqual(present ? ["discord", "email"] : ["email"]);
});

it("fails explicitly without configured runtime adapters", async () => {
  const id = await enroll();
  await tickOnce();
  const result = await detail(id);
  expect(result.enrollment.status).toBe("failed");
  expect(result.activity_logs).toContainEqual(expect.objectContaining({
    details: expect.objectContaining({ code: "CHANNEL_UNCONFIGURED" }),
  }));
});

it.each(["timeout", "on_failure"] as const)("stops without goal completion on %s", async trigger => {
  const graph = structuredClone(workflow);
  graph.nodes.push({ id: "stop", type: "end", outcome: "stopped" });
  if (trigger === "timeout") {
    graph.nodes = graph.nodes.filter(n => n.id !== "follow");
    graph.edges = graph.edges.filter(e => e.from !== "follow");
    graph.edges.find(e => e.trigger === "timeout")!.to = "stop";
  } else {
    graph.edges.push({ id: "failure", from: "dm", to: "stop", trigger });
    send = async () => closed;
  }
  const id = await enroll(undefined, graph);
  await tick();
  if (trigger === "timeout") {
    await due(id);
    await tick();
    await due(id);
    await tick();
  }
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({ current_node_id: "stop", status: "stopped", next_action_at: null });
  expect(result.activity_logs).toContainEqual(expect.objectContaining({ event_type: "stopped" }));
  expect(result.activity_logs).not.toContainEqual(expect.objectContaining({ event_type: "completed" }));
});

it("honors an explicitly completing failure exit", async () => {
  const graph = structuredClone(workflow);
  graph.nodes.find(n => n.id === "done")!.outcome = "completed";
  graph.edges.push({ id: "failure", from: "dm", to: "done", trigger: "on_failure" });
  const id = await enroll(undefined, graph);
  send = async () => closed;
  await tick();
  expect((await detail(id)).enrollment.status).toBe("completed");
});

it("rejects malformed Discord writes and unreachable batches while keeping legacy records readable", async () => {
  const discord_id = "not-a-discord-id-2";
  const bad = await api("/streamers", "POST", { name: "Example", discord_id }, 400);
  expect(bad.errors[0].message).toMatch(/Discord/);
  const good = await api("/streamers", "POST", person, 201);
  const patch = await api("/streamers/" + good.id, "PATCH", { discord_id }, 400);
  expect(patch.errors[0].message).toMatch(/Discord/);
  const { rows: [legacy] } = await pool.query(
    "INSERT INTO streamers(name, discord_id) VALUES ('Legacy', $1) RETURNING id", [discord_id]);
  expect((await api("/streamers/" + legacy.id)).discord_id).toBe(discord_id);
  const created = await api("/campaigns", "POST", campaign, 201);
  const path = "/campaigns/" + created.id + "/enrollments";
  const rejected = await api(path, "POST", { streamerIds: [good.id, legacy.id] }, 400);
  expect(rejected.errors[0].message).toMatch(/Discord/);
  expect(await api("/enrollments")).toHaveLength(0);
  await api("/streamers/" + legacy.id, "PATCH", { email: "legacy@example.invalid" });
  await api(path, "POST", { streamerId: legacy.id }, 201);
  const graph = structuredClone(workflow);
  delete graph.nodes[0]!.fallbackChannel;
  graph.edges.push({ id: "failure", from: "dm", to: "done", trigger: "on_failure" });
  const discordOnly = await api("/campaigns", "POST", { ...campaign, workflow_json: graph }, 201);
  await api("/campaigns/" + discordOnly.id + "/enrollments", "POST", { streamerId: legacy.id }, 400);
});

it("uses on_failure when no fallback channel exists", async () => {
  const graph = structuredClone(workflow);
  delete graph.nodes[0]!.fallbackChannel;
  graph.edges.push({ id: "g", from: "dm", to: "done", trigger: "on_failure" });
  const id = await enroll(undefined, graph);
  send = async () => closed;
  await tick();
  expect((await detail(id)).enrollment.status).toBe("completed");
  expect(calls).toHaveLength(1);
  await pool.query("INSERT INTO activity_logs (event_type) SELECT 'waiting' FROM generate_series(1, 501)");
  expect((await api("/enrollments"))[0].via_backup).toBe(true);
});

it("backs off exponentially for three retries and escalates to the backup channel", async () => {
  const id = await enroll();
  send = async channel => channel === "discord" ? limited : sent;
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    await tick();
    const { rows: [state] } = await pool.query(
      `SELECT retry_count, extract(epoch FROM next_action_at -
         (context_json->>'scheduledAt')::timestamptz) * 1000 AS delay FROM enrollments`);
    expect(state.retry_count).toBe(index + 1);
    expect(Math.abs(Number(state.delay) - delay)).toBeLessThan(10);
    await due(id);
  }
  await tick();
  expect(calls.map(call => call.channel)).toEqual(["discord", "discord", "discord", "discord", "email"]);
  expect((await detail(id)).enrollment.retry_count).toBe(0);
});

it("retries only the failed backup channel and retains its original key", async () => {
  const id = await enroll();
  send = async channel => channel === "discord" ? closed : limited;
  await tick();
  await due(id);
  send = async () => sent;
  await tick();
  expect(calls.map(call => call.channel)).toEqual(["discord", "email", "email"]);
  expect(calls[1]!.idempotencyKey).toBe(calls[2]!.idempotencyKey);
  expect((await detail(id)).messages).toHaveLength(2);
});

it("cancels retry backoff when a reply arrives", async () => {
  const id = await enroll();
  send = async () => limited;
  await tick();
  await inbound();
  await tick();
  expect((await detail(id)).enrollment.status).toBe("completed");
  expect(calls).toHaveLength(1);
});

it.each(["waiting", "awaiting_reply"])("takes a reply branch while %s", async status => {
  const id = await enroll();
  await tick();
  if (status === "awaiting_reply") {
    await due(id);
    await tick();
  }
  expect((await detail(id)).enrollment.status).toBe(status);
  await inbound();
  await tick();
  expect((await detail(id)).enrollment.status).toBe("completed");
  expect(calls).toHaveLength(1);
});

it("matches email threads across campaigns, verifies senders, deduplicates and holds ambiguous replies", async () => {
  const id = await enroll();
  send = async channel => channel === "discord" ? closed : sent;
  await tick();
  const other = await enroll((await detail(id)).streamer.id);
  const event = { channel: "email", sender: "sky@example.org", inReplyTo: "<mail>", providerEventId: "evt" } as const;
  expect(await inbound({ channel: "email", sender: event.sender })).toMatchObject({ enrollmentId: null });
  expect(await inbound({ ...event, sender: "unknown@example.org", providerEventId: "bad" }))
    .toMatchObject({ enrollmentId: null });
  const responses = await Promise.all([inbound(event), inbound(event)]);
  expect(responses).toContainEqual({ duplicate: true });
  expect(responses).toContainEqual({ duplicate: false, enrollmentId: id });
  expect((await detail(id)).messages).toHaveLength(3);
  expect((await detail(other)).enrollment.last_inbound_at).toBeNull();
  expect((await detail(id)).enrollment.status).toBe("completed");
});

it("skips locked work and lets concurrent workers dispatch a due enrollment once", async () => {
  const id = await enroll();
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM enrollments FOR UPDATE");
    await tick();
    expect(calls).toHaveLength(0);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await Promise.all([tick(), tick()]);
  expect(calls).toHaveLength(1);
  expect((await detail(id)).messages).toHaveLength(1);
});

it("drains the current polling tick on shutdown", async () => {
  await enroll();
  const scheduler = createScheduler({ registry });
  scheduler.start();
  await scheduler.stop();
  expect(calls).toHaveLength(1);
});

it("reports runtime health separately from configured credentials", async () => {
  expect(await api("/health")).toMatchObject({
    database: true,
    integrations: { discord: expect.any(Boolean), email: expect.any(Boolean), gemini: expect.any(Boolean) },
    runtime: { discordConnected: false, emailPollerActive: false, schedulerRunning: false },
  });
});

it("leaves unrelated mail unread and only ingests known senders or outbound threads", async () => {
  await enroll();
  send = async channel => channel === "discord" ? closed : { ...sent, emailMessageId: "SENT@example.org" };
  await tick();
  const mark = vi.fn().mockResolvedValue(true);
  const headers = [
    "From: newsletter@example.org\r\nReferences: <other@example.org>",
    "From: SKY@example.org",
    "From: alias@example.org\r\nReferences: <sent@example.org>",
    "From: alias@example.org\r\nIn-Reply-To: <sent@example.org>",
  ];
  let uids = [1];
  const poller = new ImapEmailPoller({ user: "agency@example.org", pass: "test" },
    processInboundMessage, outreachFilter(pool), 15000, () => ({
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 1n }), search: async () => uids,
      fetchAll: async batch => batch.map(uid => ({ uid, headers: Buffer.from(headers[uid - 1] + "\r\n\r\n") })),
      fetchOne: async uid => ({ source: Buffer.from(headers[uid - 1] + "\r\n\r\nHello") }),
      messageFlagsAdd: mark, logout: async () => {}, close() {},
    }));
  const counts = async () => (await pool.query(
    "SELECT (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM activity_logs) AS logs")).rows;
  const before = await counts();
  await poller.poll();
  expect(await counts()).toEqual(before);
  expect(mark).not.toHaveBeenCalled();
  uids = [2, 3, 4];
  await poller.poll();
  expect(mark.mock.calls.map(call => call[0])).toEqual([4, 3, 2]);
  expect((await pool.query("SELECT 1 FROM messages WHERE direction = 'inbound'")).rowCount).toBe(3);
});

it("falls back on Discord 50007, identifies the campaign by References and processes a repeated IMAP reply once", async () => {
  const graph = structuredClone(workflow);
  graph.edges.find(edge => edge.trigger === "reply")!.to = "follow";
  const id = await enroll(undefined, graph);
  const auth = { user: "agency@example.com", pass: "test" };
  const sendMail = vi.fn().mockResolvedValueOnce({ messageId: "<first@example.com>" })
    .mockResolvedValueOnce({ messageId: "<second@example.com>" });
  const channels = new ChannelRegistry([
    new DiscordChannelAdapter({ users: { fetch: async () => ({ send: vi.fn().mockRejectedValue({ code: 50007 }) }) } }),
    new EmailChannelAdapter(auth.user, { sendMail }),
  ]);
  await tickOnce({ registry: channels });
  expect(sendMail).toHaveBeenCalledOnce();
  const other = await enroll((await detail(id)).streamer.id);
  await pool.query("UPDATE enrollments SET next_action_at = NULL WHERE id = $1", [other]);
  const source = Buffer.from([
    "From: Sky <SKY@example.org>", "Message-ID: <answer@example.org>",
    "In-Reply-To: <unknown@example.org>", "References: <FIRST@example.com> <unknown@example.org>",
    "", "Maybe", "", "On Monday, Agency wrote:", "> STOP",
  ].join("\r\n"));
  const generate = vi.fn().mockResolvedValue({ text: JSON.stringify({
    classification: "goal_met", confidence: 0.51, reason: "Uncertain booking",
  }) });
  const mark = vi.fn().mockResolvedValue(true);
  const poller = new ImapEmailPoller(auth, event => processInboundMessage(event,
    input => classifyInboundReply(input, { generate, model: "test" })), outreachFilter(pool), 15000, () => ({
    connect: async () => {}, mailboxOpen: async () => ({ uidValidity: 1n }), search: async () => [31],
    fetchAll: async () => [{ uid: 31, headers: source }],
    fetchOne: async () => ({ source }), messageFlagsAdd: mark, logout: async () => {}, close() {},
  }));
  await poller.poll();
  await poller.poll();
  expect(mark).toHaveBeenCalledTimes(2);
  expect(generate).toHaveBeenCalledOnce();
  expect(JSON.parse(generate.mock.calls[0]![0].contents)).toEqual({
    campaignGoal: campaign.goal, inboundBody: "Maybe",
    recentMessages: [{ direction: "outbound", body: expect.stringContaining("Hi Sky") }],
  });
  expect((await detail(other)).enrollment.last_inbound_at).toBeNull();
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({ status: "active", current_node_id: "follow" });
  expect(result.messages).toMatchObject([
    { channel: "discord", delivery_status: "failed" },
    { channel: "email", email_message_id: "<first@example.com>" },
    { channel: "email", provider_event_id: "<answer@example.org>", in_reply_to: "<unknown@example.org>" },
  ]);
  expect(result.activity_logs).toContainEqual(expect.objectContaining({
    event_type: "inbound", details: { classification: "reply", confidence: 0.51, reason: expect.stringContaining("Uncertain booking") },
  }));
  await tickOnce({ registry: channels });
  expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({
    inReplyTo: "<answer@example.org>", references: ["<first@example.com>", "<answer@example.org>"],
  }));
});

it.each([false, true])("merges booking DMs 3.9s apart before classification (partial=%s)", async partial => {
  const id = await enroll();
  const client = createDiscordClient();
  vi.spyOn(client, "login").mockResolvedValue("token");
  const generate = vi.fn().mockResolvedValue({
    text: JSON.stringify({ classification: "goal_met", confidence: 1, reason: "Booked" }),
  });
  const classify = vi.fn((input: Parameters<typeof classifyInboundReply>[0]) =>
    classifyInboundReply(input, { model: "test", generate }));
  const ingest = vi.fn((event: InboundMessage) => processInboundMessage(event, classify));
  const listener = discordListener(client, "token", ingest);
  await listener.start();
  const first = { id: "one", guild: null, author: { id: "123", bot: false }, content: "hey just saw this" };
  const second = { ...first, id: "two", content: "just booked the 15 min intro call for tomorrow!" };
  const body = first.content + "\n" + second.content;
  const fetch = () => new Promise<typeof second>(resolve => setTimeout(() => resolve(second), 6200));
  vi.useFakeTimers();
  try {
    client.emit("messageCreate", first as never);
    await vi.advanceTimersByTimeAsync(3900);
    client.emit("messageCreate", (partial ? { ...second, partial, content: null, fetch } : second) as never);
    await vi.advanceTimersByTimeAsync(5999);
    expect(ingest).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    if (partial) {
      await vi.advanceTimersByTimeAsync(100);
      expect(ingest).not.toHaveBeenCalled();
      vi.advanceTimersByTime(100);
    }
  } finally {
    vi.useRealTimers();
    await listener.stop();
  }
  expect(ingest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body, providerEventId: "two" }));
  expect(classify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inboundBody: body }));
  expect((await detail(id)).messages).toMatchObject([{ body }]);
});

it("deduplicates a debounced Discord opt-out before classification and cancels claimed work", async () => {
  const id = await enroll();
  const [job] = await claimDue(1);
  const event = { channel: "discord", sender: "123", providerEventId: "burst", body: "Hi\nSTOP" } as const;
  const classify = vi.fn(classifyInboundReply);
  await processInboundMessage(event, classify);
  expect(await processInboundMessage(event, classify)).toEqual({ duplicate: true });
  await dispatch(job!, registry);
  expect(classify).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(0);
  expect((await detail(id)).enrollment.status).toBe("opted_out");
});

it("does not classify conflicting threads or revive a terminal enrollment with a late email", async () => {
  const first = await enroll();
  const second = await enroll((await detail(first)).streamer.id);
  await pool.query(`INSERT INTO messages (enrollment_id, channel, direction, body, delivery_status,
    email_message_id, idempotency_key) VALUES ($1, 'email', 'outbound', 'Hi', 'sent', '<a>', 'one'),
    ($2, 'email', 'outbound', 'Hi', 'sent', '<b>', 'two')`, [first, second]);
  const event = { channel: "email", sender: "sky@example.org", body: "Thanks", providerEventId: "conflict" } as const;
  const classify = vi.fn();
  expect(await processInboundMessage({ ...event, inReplyTo: "<a>", references: ["<b>"] }, classify))
    .toMatchObject({ enrollmentId: null });
  await api("/enrollments/" + first + "/stop", "POST", { reason: "opted_out" });
  expect(await processInboundMessage({ ...event, providerEventId: "late", references: ["<a>"] }, classify))
    .toMatchObject({ enrollmentId: first });
  expect(classify).not.toHaveBeenCalled();
  expect((await detail(first)).enrollment.status).toBe("opted_out");
  expect((await detail(second)).enrollment.last_inbound_at).toBeNull();
});

const move = { recommendedAction: "send_reply_and_wait", summaryLine: "They need payment details.",
  suggestedReplyDraft: "Thanks for asking!", suggestedDelaySeconds: 86400, needsManualInfo: true } as const;
const approved = { body: "Edited copy {{literal}}", channel: "discord", fallbackChannel: "email" };
const reminder = { mode: "review_reminder", delaySeconds: 60 };
const followup = { mode: "send_followup", delaySeconds: 60, message: { channel: "email", body: "Checking back" } };
const resume = (id: string, data: unknown, status = 202) => api("/enrollments/" + id + "/continue", "POST", data, status);
const latest = async (id: string) => (await detail(id)).activity_logs.at(-1)?.id ?? null;

async function paused() {
  const graph = structuredClone(workflow);
  graph.nodes = graph.nodes.filter(n => n.id !== "listen");
  graph.edges = graph.edges.filter(e => e.from !== "listen");
  graph.edges[1]!.to = "follow";
  const id = await enroll(undefined, graph);
  await tick();
  calls.length = 0;
  await processInboundMessage({ channel: "discord", sender: "123", providerEventId: randomUUID(),
    body: "What is the rate?" }, async () => ({
    classification: "reply", confidence: 1, reason: "Question", nextMove: move,
  }));
  expect((await detail(id)).enrollment.next_action_at).toBeNull();
  return { id, expectedEventId: await latest(id), graph };
}

async function listening(streamerId?: string) {
  const graph = structuredClone(workflow);
  graph.nodes.push({ type: "review", id: "operator" });
  graph.edges.find(e => e.trigger === "reply")!.to = "operator";
  const id = await enroll(streamerId, graph);
  send = async () => ({ ok: true, providerMessageId: id });
  await tick();
  await due(id);
  await tick();
  expect((await detail(id)).enrollment.status).toBe("awaiting_reply");
  return id;
}

it.each([false, true])("classifies the latest Discord DM with concurrent reminder=%s", async concurrent => {
  const other = concurrent ? await paused() : undefined;
  if (other) await resume(other.id, { expectedEventId: other.expectedEventId,
    recheck: { ...reminder, delaySeconds: 86400 } });
  const before = other && await detail(other.id);
  if (other) expect(before.continuations).toMatchObject([{ status: "scheduled", delay_seconds: 86400 }]);
  const id = await listening(before?.streamer.id);
  const generate = vi.fn().mockResolvedValue({ text: JSON.stringify({
    classification: "reply", confidence: 0.95, reason: "Needs review", nextMove: move,
  }) });
  const result = await processInboundMessage({ channel: "discord", sender: "123", body: "Please check my form",
    providerEventId: randomUUID() }, input => classifyInboundReply(input, { model: "test", generate }));
  expect(result).toMatchObject({ enrollmentId: id });
  expect(generate).toHaveBeenCalledOnce();
  expect(await detail(id)).toMatchObject({ nextMove: move, enrollment: { next_action_at: null } });
  if (other) expect(await detail(other.id)).toEqual(before);
});

it("routes a hydrated Discord reference to the older DM and keeps the next fragment", async () => {
  const older = await listening();
  const newer = await listening((await detail(older)).streamer.id);
  const client = createDiscordClient();
  vi.spyOn(client, "login").mockResolvedValue("test");
  const listener = discordListener(client, "test", event => processInboundMessage(event));
  await listener.start();
  const dm = { guild: null, author: { id: "123", bot: false }, content: "One" };
  client.emit("messageCreate", { ...dm, id: "first", partial: true,
    fetch: async () => ({ ...dm, reference: { messageId: older } }) } as never);
  client.emit("messageCreate", { ...dm, id: "second", content: "Two" } as never);
  await listener.stop();
  expect((await detail(older)).messages.at(-1)).toMatchObject({ in_reply_to: older, body: "One\nTwo" });
  expect((await detail(newer)).enrollment.last_inbound_at).toBeNull();
});

it("logs only a reason and channel for unknown Discord senders and unsafe references", async () => {
  const id = await listening();
  for (const [sender, inReplyTo, reason] of [
    ["999", "", "no_enrollment_for_discord_id"],
    ["999", id, "discord_sender_mismatch"],
    ["123", "missing", "unknown_discord_reference"],
  ] as const) {
    const providerEventId = randomUUID();
    expect(await inbound({ sender, inReplyTo, providerEventId })).toMatchObject({ enrollmentId: null });
    const { rows } = await pool.query(`SELECT a.details FROM activity_logs a JOIN messages m ON a.message_id=m.id
      WHERE a.event_type='unresolved_inbound' AND m.provider_event_id=$1`, [providerEventId]);
    expect(rows).toEqual([{ details: { channel: "discord", reason } }]);
  }
});

it("takes an explicit review branch without completing the goal or sending a draft", async () => {
  const graph = structuredClone(workflow);
  graph.nodes.push({ type: "review", id: "operator" });
  graph.edges.find(e => e.trigger === "reply")!.to = "operator";
  const id = await enroll(undefined, graph);
  await tick();
  await inbound();
  await tick();
  expect((await detail(id)).enrollment).toMatchObject({ status: "active", current_node_id: "operator", next_action_at: null });
  expect(calls).toHaveLength(1);
});

it("serializes fresh Gemini advice and replaces it on a second Discord reply during review", async () => {
  const graph = structuredClone(workflow);
  graph.nodes.push({ type: "review", id: "operator" });
  graph.edges.find(e => e.trigger === "reply")!.to = "operator";
  const id = await enroll(undefined, graph);
  await tick();
  const generate = vi.fn();
  for (const body of ["still working on it, will send by tonight", "Can I send it tomorrow?"]) {
    const nextMove = { ...move, summaryLine: body, needsManualInfo: false };
    generate.mockResolvedValueOnce({ text: JSON.stringify({
      classification: "reply", confidence: 0.95, reason: "Pending", nextMove,
    }) });
    await processInboundMessage({ channel: "discord", sender: "123", providerEventId: randomUUID(), body },
      input => classifyInboundReply(input, { generate, model: "test" }));
    const result = await detail(id);
    expect(result.enrollment.next_action_at).toBeNull();
    expect(result.activity_logs.findLast((e: { event_type: string }) => e.event_type === "inbound").details)
      .toMatchObject({ confidence: 0.95, nextMove });
    expect(result.nextMove).toEqual(nextMove);
  }
  expect(generate).toHaveBeenCalledTimes(2);
  generate.mockResolvedValueOnce({ text: JSON.stringify({
    classification: "reply", confidence: 0.95, reason: "Pending", nextMove: { ...move, suggestedDelaySeconds: -1 },
  }) });
  await processInboundMessage({ channel: "discord", sender: "123", providerEventId: randomUUID(), body: "Still pending" },
    input => classifyInboundReply(input, { generate, model: "test" }));
  const result = await detail(id);
  expect(result.nextMove).toBeNull();
  expect(result.activity_logs.findLast((e: { event_type: string }) => e.event_type === "inbound").details)
    .toMatchObject({ classification: "reply", confidence: 0.95, nextMove: null });
});

it("classifies a second reply while paused, clears stale guidance and rejects a late continuation", async () => {
  const { id, expectedEventId } = await paused();
  expect((await detail(id)).nextMove).toEqual(move);
  expect((await api("/enrollments"))[0].review_hint).toEqual({
    recommendedAction: move.recommendedAction, suggestedDelaySeconds: 86400,
  });
  const classify = vi.fn().mockResolvedValue({ classification: "goal_met", confidence: 0.98, reason: "Submitted" });
  await processInboundMessage({ channel: "discord", sender: "123", body: "Just submitted the form!",
    providerEventId: randomUUID() }, classify);
  expect(classify).toHaveBeenCalledOnce();
  await resume(id, { expectedEventId, reply: approved }, 409);
  await tick();
  const result = await detail(id);
  expect(result.nextMove).toBeNull();
  expect(result.enrollment.status).toBe("completed");
  expect(result.messages).toHaveLength(3);
  expect(calls).toHaveLength(0);
});

it("queues one reply across tabs, reuses Discord 50007 to Brevo, then only reminds", async () => {
  const { id, expectedEventId, graph } = await paused();
  const submit = () => fetch(origin + "/enrollments/" + id + "/continue", {
    method: "POST", headers: { cookie: fixtureCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedEventId, reply: approved, recheck: reminder }),
  });
  const responses = await Promise.all([submit(), submit()]);
  expect(responses.map(r => r.status).sort()).toEqual([202, 409]);
  const dm = vi.fn().mockRejectedValue({ code: 50007, status: 403 });
  const channels = new ChannelRegistry([
    new DiscordChannelAdapter({ users: { fetch: async () => ({ send: dm }) } }),
    new EmailChannelAdapter("team@example.org", { apiKey: "test", name: "Team" }),
  ]);
  const brevo = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ messageId: "<reply@example.org>" }));
  try {
    await Promise.all([tickOnce({ registry: channels }), tickOnce({ registry: channels })]);
    expect(dm).toHaveBeenCalledExactlyOnceWith(approved.body);
    expect(brevo).toHaveBeenCalledExactlyOnceWith("https://api.brevo.com/v3/smtp/email",
      expect.objectContaining({ body: expect.stringContaining(approved.body) }));
  } finally {
    brevo.mockRestore();
  }
  const result = await detail(id);
  expect(result.enrollment.context_json.workflow).toEqual(graph);
  expect((await api("/campaigns/" + result.campaign.id)).workflow_json).toEqual(graph);
  expect(result.messages.slice(-2)).toMatchObject([
    { channel: "discord", delivery_status: "failed", body: approved.body },
    { channel: "email", delivery_status: "sent", body: approved.body, direction: "outbound" },
  ]);
  expect(result.continuations).toMatchObject([
    { type: "human_reply", status: "completed", origin_step_id: "delay", executed_at: expect.any(String) },
    { type: "wait_recheck", status: "scheduled", mode: "review_reminder" },
  ]);
  expect(result.enrollment.next_action_at).toBeTruthy();
  await due(id);
  await Promise.all([tick(), tick()]);
  expect((await detail(id)).enrollment.next_action_at).toBeNull();
  expect((await detail(id)).continuations[1].status).toBe("completed");
  expect(calls).toHaveLength(0);
});

it("snoozes silently, replaces a stale timer and claims a follow-up once across workers", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, recheck: reminder });
  await tick();
  expect((await detail(id)).enrollment.status).toBe("waiting");
  await resume(id, { expectedEventId: await latest(id), recheck: followup });
  await tick();
  expect(calls).toHaveLength(0);
  await due(id);
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM enrollments WHERE id = $1 FOR UPDATE", [id]);
    await tick();
    expect(calls).toHaveLength(0);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await Promise.all([tick(), tick()]);
  await tick();
  expect(calls).toMatchObject([{ body: "Checking back", channel: "email" }]);
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({ status: "awaiting_reply", next_action_at: null });
  expect(result.continuations).toMatchObject([{ status: "cancelled" }, { status: "completed" }]);
  await inbound();
  expect((await detail(id)).activity_logs.at(-1).event_type).toBe("review_required");
});

it.each(["reply", "goal_met", "STOP", "completed", "opted_out"] as const)(
  "cancels claimed and scheduled runtime actions when %s wins", async reason => {
    const { id, expectedEventId } = await paused();
    await resume(id, { expectedEventId, reply: approved, recheck: followup });
    const [job] = await claimDue(1);
    expect(job).toBeDefined();
    if (reason === "completed" || reason === "opted_out") {
      await api("/enrollments/" + id + "/stop", "POST", { reason });
    } else if (reason === "STOP") {
      const generate = vi.fn();
      await processInboundMessage({ channel: "discord", sender: "123", body: "STOP", providerEventId: randomUUID() },
        input => classifyInboundReply(input, { model: "test", generate }));
      expect(generate).not.toHaveBeenCalled();
    } else await inbound({ classification: reason });
    await dispatch(job!, registry);
    await tick();
    const result = await detail(id);
    expect(calls).toHaveLength(0);
    expect(result.enrollment.next_action_at).toBeNull();
    expect(result.continuations).toMatchObject(Array(2).fill({ status: "cancelled", cancelled_reason: expect.any(String) }));
    if (reason !== "reply") {
      expect(result.enrollment.status).toBe(["STOP", "opted_out"].includes(reason) ? "opted_out" : "completed");
      await resume(id, { expectedEventId: await latest(id), reply: approved }, 409);
    }
  });

it("retries timed follow-ups with the same key and cancels them on a new inbound", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, recheck: followup });
  send = async () => limited;
  for (let i = 0; i < 2; i++) {
    await due(id);
    await tick();
  }
  expect(calls).toHaveLength(2);
  expect(calls[0]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
  expect((await detail(id)).enrollment.retry_count).toBe(2);
  await inbound();
  await tick();
  expect((await detail(id)).continuations[0].status).toBe("cancelled");
  expect(calls).toHaveLength(2);
});

it("holds ambiguous delivery on lease expiry and cancels the dependent follow-up", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, reply: approved, recheck: followup });
  await claimDue(1);
  await due(id);
  await tick();
  const result = await detail(id);
  expect(result.continuations).toMatchObject([{ status: "failed" }, { status: "cancelled" }]);
  expect(result.enrollment.next_action_at).toBeNull();
  expect(calls).toHaveLength(0);
});

it("rejects missing copy, invalid timers and obsolete reviews", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, recheck: { mode: "send_followup", delaySeconds: 60 } }, 400);
  await resume(id, { expectedEventId, recheck: { ...reminder, delaySeconds: -1 } }, 400);
  await resume(id, { expectedEventId, reply: { ...approved, body: " " } }, 400);
  await inbound();
  await resume(id, { expectedEventId, reply: approved }, 409);
  expect((await detail(id)).continuations).toEqual([]);
});

it("keeps another streamer on the original campaign schedule when a snoozed streamer opts out", async () => {
  const { id, expectedEventId, graph } = await paused();
  const { campaign } = await detail(id);
  const other = await api("/streamers", "POST", { name: "Other", discord_id: "321" }, 201);
  const batch = await api("/campaigns/" + campaign.id + "/enrollments", "POST", { streamerId: other.id }, 201);
  const peer = batch.enrollments[0].id;
  await tick();
  const before = await detail(peer);
  await resume(id, { expectedEventId, recheck: followup });
  await inbound({ body: "Please stop emailing me" });
  const after = await detail(id);
  expect(after.enrollment).toMatchObject({ status: "opted_out", next_action_at: null });
  expect(after.continuations[0].status).toBe("cancelled");
  expect(await detail(peer)).toEqual(before);
  expect(before.enrollment.context_json.workflow).toEqual(graph);
  expect(calls.map(call => call.recipient)).toEqual(["321"]);
});

it("cancels a due reminder on a second email and stores only the latest decision for review", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, recheck: reminder });
  await due(id);
  const classify = vi.fn().mockResolvedValue({
    classification: "reply", reason: "More questions", confidence: 1, nextMove: null,
  });
  await processInboundMessage({ channel: "email", sender: "sky@example.org", providerEventId: randomUUID(),
    body: "Also, can I bring a guest?" }, classify);
  await tick();
  const result = await detail(id);
  expect(classify).toHaveBeenCalledOnce();
  expect(result.nextMove).toBeNull();
  expect(result.continuations[0].status).toBe("cancelled");
  expect(result.enrollment.next_action_at).toBeNull();
  expect(result.activity_logs.at(-1).event_type).toBe("review_required");
  expect(calls).toHaveLength(0);
});

it("awaits a fresh reply after an approved message without a timer", async () => {
  const { id, expectedEventId } = await paused();
  await resume(id, { expectedEventId, reply: approved });
  await tick();
  await tick();
  const result = await detail(id);
  expect(result.enrollment).toMatchObject({ status: "awaiting_reply", next_action_at: null });
  expect(result.continuations).toMatchObject([{ type: "human_reply", status: "completed" }]);
  await inbound({ classification: "goal_met" });
  expect((await detail(id)).enrollment.status).toBe("completed");
  expect(calls).toHaveLength(1);
});
