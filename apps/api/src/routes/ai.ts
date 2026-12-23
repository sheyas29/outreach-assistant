import { Router } from "express";
import { generateWorkflowFromPrompt, InvalidGeneration, promptSchema, type Gemini } from "../ai/gemini.ts";

export function aiRoutes(ai?: Gemini) {
  const router = Router();
  router.post("/generate-workflow", async (request, response) => {
    if (!ai) return response.status(503).json({ error: "GEMINI_API_KEY is not configured." });
    const input = promptSchema.parse(request.body);
    try {
      response.json(await generateWorkflowFromPrompt(input, ai));
    } catch (error) {
      if (error instanceof InvalidGeneration) {
        return response.status(422).json({ error: error.message, errors: error.errors, repairAttempted: true });
      }
      console.warn({ event: "workflow_generation", reason: "provider_error" });
      response.status(502).json({ error: "Gemini workflow generation failed.", model: ai.model });
    }
  });
  return router;
}
