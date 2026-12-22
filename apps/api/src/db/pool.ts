import { Pool } from "pg";
import { env } from "../env.ts";

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
});

pool.on("error", error => console.error("Idle database connection failed", error.message));

export function closePool() {
  return pool.end();
}
