import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyInboundReply, generateWorkflowFromPrompt, type Gemini } from "../src/ai/gemini.ts";
import { aiRoutes } from "../src/routes/ai.ts";

const input = { prompt: "Contact a streamer", preferredChannels: ["email" as const] };
const workflow = {
  startNodeId: "listen",
  nodes: [{ id: "listen", type: "await_reply", timeoutSeconds: 120 }, { id: "end", type: "end" }],
  edges: [
    { id: "a", from: "listen", to: "end", trigger: "reply" },
    { id: "b", from: "listen", to: "end", trigger: "timeout" },
  ],
};
const valid = { name: "Outreach", goal: "Book a call", ...workflow };
const broken = { ...valid, edges: workflow.edges.slice(0, 1) };
const output = (value: unknown) => ({ text: JSON.stringify(value) });
const model = "test-model";

async function post(ai?: Gemini) {
  const app = express().use(express.json()).use("/api/ai", aiRoutes(ai));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/ai/generate-workflow`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
}

afterEach(() => { vi.restoreAllMocks(); });

describe("workflow generation", () => {
  it("returns a validated editor draft from a flat response", async () => {
    const generate = vi.fn<Gemini["generate"]>().mockResolvedValue(output(valid));
    expect(await post({ generate, model })).toEqual({
      status: 200, body: { name: valid.name, goal: valid.goal, workflow, repairAttempted: false, model },
    });
    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model, contents: JSON.stringify(input),
      config: expect.objectContaining({
        responseMimeType: "application/json", thinkingConfig: { thinkingLevel: "LOW" },
        responseSchema: expect.objectContaining({ required: ["name", "goal", "startNodeId", "nodes", "edges"] }),
      }),
    }));
  });

  it("repairs once with the exact graph error and previous JSON", async () => {
    const generate = vi.fn<Gemini["generate"]>()
      .mockResolvedValueOnce(output(broken)).mockResolvedValueOnce(output(valid));
    const result = await generateWorkflowFromPrompt(input, { generate, model });
    expect(result).toMatchObject({ workflow, repairAttempted: true });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(generate.mock.calls[1]![0].contents))).toEqual({
      input, previous: JSON.stringify(broken),
      errors: [{ nodeId: "listen", reason: "Choose a timeout path if no reply arrives." }],
    });
  });

  it("reports second-pass errors with 422 and never attempts a third draft", async () => {
    const generate = vi.fn<Gemini["generate"]>().mockResolvedValueOnce({ text: "{" }).mockResolvedValue(output(broken));
    expect(await post({ generate, model })).toMatchObject({
      status: 422, body: { repairAttempted: true, errors: [{ nodeId: "listen", reason: expect.stringMatching(/timeout/) }] },
    });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("omits unsupported thinking settings on retry", async () => {
    const generate = vi.fn<Gemini["generate"]>().mockRejectedValueOnce(new Error("Thinking level not supported"))
      .mockResolvedValue(output(valid));
    expect(await generateWorkflowFromPrompt(input, { generate, model })).toMatchObject({ repairAttempted: false });
    expect(generate.mock.calls[1]![0].config).not.toHaveProperty("thinkingConfig");
  });

  it("distinguishes a missing key and provider outage without leaking provider payloads", async () => {
    expect(await post()).toMatchObject({ status: 503, body: { error: expect.stringMatching(/GEMINI_API_KEY/) } });
    const generate = vi.fn().mockRejectedValue(new Error("secret"));
    const result = await post({ generate, model });
    expect(result.status).toBe(502);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("reply classification", () => {
  const reply = { campaignGoal: "Book a call", recentMessages: [], inboundBody: "Maybe" };
  it.each(["STOP", " unsubscribe ", "Hi\nStop!"])("honors %s even if Gemini is unavailable", async inboundBody => {
    const generate = vi.fn().mockRejectedValue(new Error("offline"));
    expect(await classifyInboundReply({ ...reply, inboundBody }, { model, generate }))
      .toMatchObject({ classification: "opt_out", confidence: 1 });
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(["goal_met", "opt_out"])("enforces the confidence threshold for %s", async classification => {
    const generate = vi.fn().mockResolvedValueOnce(output({ classification, confidence: 0.74, reason: "Maybe" }))
      .mockResolvedValueOnce(output({ classification, confidence: 0.75, reason: "Yes" }));
    expect(await classifyInboundReply(reply, { model, generate })).toMatchObject({
      classification: "reply", confidence: 0.74, reason: expect.stringContaining("Maybe"),
    });
    expect(await classifyInboundReply(reply, { model, generate })).toEqual({ classification, confidence: 0.75, reason: "Yes" });
  });

  it("preserves the HTTP failure without exposing Gemini payloads", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockRejectedValue(Object.assign(new Error("secret"), { status: 429 }));
    const result = await classifyInboundReply(reply, { model, generate });
    expect(result.reason).toContain("HTTP 429");
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain("secret");
  });

  it("logs the fallback on missing, malformed and failed responses", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(output({}));
    for (const ai of [undefined, { model, generate }, { model, generate }]) {
      expect(await classifyInboundReply(reply, ai)).toMatchObject({ classification: "reply", confidence: 0 });
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
