import { readdir, readFile } from "node:fs/promises";
import { closePool, pool } from "./pool.ts";

export async function migrate() {
  const directory = new URL("./migrations/", import.meta.url);
  const files = (await readdir(directory)).filter(file => file.endsWith(".sql")).sort();
  if (!files.length) throw new Error("No SQL migrations found");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('outreach.schema_migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
    const known = new Set(applied.rows.map(row => row.filename));
    const pending = files.filter(file => !known.has(file));
    for (const file of pending) {
      await client.query(await readFile(new URL(file, directory), "utf8"));
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
    }
    await client.query("COMMIT");
    console.log("Migrations applied:", pending.length);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (import.meta.main) {
  try {
    await migrate();
  } finally {
    await closePool();
  }
}
