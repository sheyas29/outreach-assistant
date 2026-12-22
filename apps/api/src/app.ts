import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db/pool.ts";
import { env, integrations } from "./env.ts";

export const app = express();
app.use(cors({ origin: env.WEB_ORIGIN }));
app.use(express.json());

app.get("/api/health", async (_request, response) => {
  try {
    await pool.query("SELECT 1");
    response.json({ database: true, integrations });
  } catch (error) {
    console.error("Database health check failed", error);
    response.status(503).json({ database: false, integrations });
  }
});

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof SyntaxError && "status" in error && error.status === 400) {
    response.status(400).json({ error: "Invalid JSON body" });
    return;
  }
  console.error(error);
  response.status(500).json({ error: "Internal server error" });
};
app.use(handleError);
