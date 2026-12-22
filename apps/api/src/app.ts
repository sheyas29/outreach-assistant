import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db/pool.ts";
import { env, integrations } from "./env.ts";
import { ZodError } from "zod";
import { resources, InvalidGraph } from "./routes/resources.ts";
import { enrollments } from "./routes/enrollments.ts";
import { createGemini } from "./ai/gemini.ts";
import { aiRoutes } from "./routes/ai.ts";

export const gemini = createGemini(env.GEMINI_API_KEY, env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODELS);
export const runtime: {
  discord?: { connected: boolean };
  email?: { active: boolean };
  scheduler?: { running: boolean };
} = {};
export const app = express();
const allowedOrigins = env.WEB_ORIGIN.map(value => new URL(value).origin);
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());
app.use("/api/ai", aiRoutes(gemini));
app.use("/api", resources, enrollments);

app.get("/api/health", async (_request, response) => {
  let database = true;
  try {
    await pool.query("SELECT 1");
  } catch (error) {
    console.error("Database health check failed", error);
    database = false;
  }
  response.status(database ? 200 : 503).json({
    database, integrations,
    runtime: {
      discordConnected: runtime.discord?.connected ?? false,
      emailPollerActive: runtime.email?.active ?? false,
      schedulerRunning: runtime.scheduler?.running ?? false,
    },
  });
});

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof ZodError || error instanceof InvalidGraph) {
    response.status(400).json({ error: "Invalid request", errors: error.issues });
    return;
  }
  if (error.code === "23505" && error.constraint === "streamers_discord_id_key") {
    response.status(409).json({ error: "This Discord ID is already in use." });
    return;
  }
  if (error.code === "23503") {
    response.status(400).json({ error: "Invalid enrollment", errors: [{ reason: "Unknown streamer." }] });
    return;
  }
  if (error instanceof SyntaxError && "status" in error && error.status === 400) {
    response.status(400).json({ error: "Invalid JSON body" });
    return;
  }
  console.error(error);
  response.status(500).json({ error: "Internal server error" });
};
app.use(handleError);
