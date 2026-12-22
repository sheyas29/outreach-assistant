import { validateWorkflowGraph, WorkflowDefinitionSchema } from "@outreach/shared";
import { closePool, pool } from "./pool.ts";

const day = 24 * 60 * 60;
const samples = [
  {
    name: "Creator Intro Call Chase (Discord → Email)",
    goal: "Book a 15-minute intro call",
    workflow: {
      startNodeId: "intro",
      nodes: [
        { id: "intro", type: "send", channel: "discord", fallbackChannel: "email",
          template: "Hi {{name}}, we’d love to hear about your stream and the brands you’d like to work with. Do you have 15 minutes for a call next week?" },
        { id: "wait", type: "wait", waitSeconds: day },
        { id: "listen", type: "await_reply", timeoutSeconds: 2 * day },
        { id: "follow", type: "send", channel: "discord", fallbackChannel: "email",
          template: "Hi {{name}}, would a quick chat about sponsorships be useful? Send me a time that works for you and I’ll set it up." },
        { id: "done", type: "end" },
      ],
      edges: [
        { id: "sent", from: "intro", to: "wait", trigger: "next" },
        { id: "waited", from: "wait", to: "listen", trigger: "next" },
        { id: "answered", from: "listen", to: "done", trigger: "reply" },
        { id: "expired", from: "listen", to: "follow", trigger: "timeout" },
        { id: "finished", from: "follow", to: "done", trigger: "next" },
      ],
    },
  },
  {
    name: "Sponsor Onboarding Form Follow-Up",
    goal: "Complete the sponsor onboarding form",
    workflow: {
      startNodeId: "email",
      nodes: [
        { id: "email", type: "send", channel: "email",
          template: "Hi {{name}}, welcome aboard! Please complete the onboarding form in your sponsor welcome pack so we can confirm your stream date. Let me know if you need another copy." },
        { id: "listen", type: "await_reply", timeoutSeconds: 2 * day },
        { id: "nudge", type: "send", channel: "discord",
          template: "Hi {{name}}, did you find the sponsor form in your welcome pack? I can resend it or help with any questions." },
        { id: "done", type: "end" },
      ],
      edges: [
        { id: "sent", from: "email", to: "listen", trigger: "next" },
        { id: "failed", from: "email", to: "done", trigger: "on_failure" },
        { id: "answered", from: "listen", to: "done", trigger: "reply" },
        { id: "expired", from: "listen", to: "nudge", trigger: "timeout" },
        { id: "finished", from: "nudge", to: "done", trigger: "next" },
        { id: "unreachable", from: "nudge", to: "done", trigger: "on_failure" },
      ],
    },
  },
];

export async function seed() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Campaign names aren't unique. Serialize concurrent seed invocations.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('outreach.sample_campaigns'))");
    let inserted = 0;
    for (const { name, goal, workflow } of samples) {
      const graph = WorkflowDefinitionSchema.parse(workflow);
      const errors = validateWorkflowGraph(graph);
      if (errors.length) throw new Error(`${name}: ${JSON.stringify(errors)}`);
      const result = await client.query(
        `INSERT INTO campaigns (name, goal, workflow_json)
         SELECT $1, $2, $3
         WHERE NOT EXISTS (SELECT 1 FROM campaigns WHERE name = $1)`,
        [name, goal, graph],
      );
      inserted += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
    return inserted;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (import.meta.main) {
  try {
    console.log("Sample campaigns added:", await seed());
  } finally {
    await closePool();
  }
}
