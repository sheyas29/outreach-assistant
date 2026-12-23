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

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("workflow generation", () => {
  const requested = { prompt: "If they ask questions about payment, route for human follow-up. Remind only on timeout." };
  const branch = {
    ...valid,
    nodes: [...workflow.nodes, { id: "operator", type: "review" }],
    edges: [{ ...workflow.edges[0], to: "operator" }, workflow.edges[1]],
  };
  const linear = {
    ...valid,
    nodes: [{ id: "listen", type: "wait", waitSeconds: 120 }, workflow.nodes[1]],
    edges: [{ ...workflow.edges[1], trigger: "next" }],
  };

  it.each([false, true])("respects non-goal exits and step-specific backups (repair %s)", async repair => {
    const prompt = "Email invite with Discord fallback on delivery failure, wait 3 days, one Discord reminder, " +
      "wait 2 days. Human review on any reply. Stop without completing on timeout/failure. " +
      "Goal completes only when the call is booked.";
    const draft = {
      ...branch, startNodeId: "invite",
      nodes: [
        { id: "invite", type: "send", channel: "email", fallbackChannel: "discord", template: "Invite" },
        { id: "first", type: "await_reply", timeoutSeconds: 259200 },
        { id: "remind", type: "send", channel: "discord", fallbackChannel: "email", template: "Reminder" },
        ...branch.nodes.map(n => n.id === "listen" ? { ...n, timeoutSeconds: 172800 } : n),
      ],
      edges: [
        { id: "send", from: "invite", to: "first", trigger: "next" },
        { id: "fail", from: "invite", to: "end", trigger: "on_failure" },
        { id: "review", from: "first", to: "operator", trigger: "reply" },
        { id: "due", from: "first", to: "remind", trigger: "timeout" },
        { id: "sent", from: "remind", to: "listen", trigger: "next" },
        ...branch.edges,
      ],
    };
    const generate = vi.fn().mockResolvedValue(output(draft));
    if (repair) {
      generate.mockResolvedValueOnce({ text: "invalid" }).mockResolvedValueOnce(output({
        ...draft, nodes: draft.nodes.map(n => n.id === "invite" ? { ...n, fallbackChannel: undefined } : n),
      }));
    }
    const result = await generateWorkflowFromPrompt({ prompt }, { generate, model });
    expect(result.repairAttempted).toBe(repair);
    const { nodes, edges } = result.workflow;
    expect(nodes.find(n => n.id === "invite")?.fallbackChannel).toBe("discord");
    expect(nodes.find(n => n.id === "remind")?.fallbackChannel).toBeUndefined();
    expect(nodes.find(n => n.id === "end")?.outcome).toBe("stopped");
    const failure = edges.find(e => e.from === "remind" && e.trigger === "on_failure");
    expect(nodes.find(n => n.id === failure?.to)?.outcome).toBe("failed");
    expect(edges.filter(e => e.trigger === "reply").map(e => e.to)).toEqual(["operator", "operator"]);
  });

  it("preserves a deliberate failure completion alongside a timeout stop", async () => {
    const generate = vi.fn().mockResolvedValue(output({
      ...valid, startNodeId: "send",
      nodes: [{ id: "send", type: "send", channel: "discord", template: "Hi" }, ...valid.nodes],
      edges: [
        { id: "sent", from: "send", to: "listen", trigger: "next" },
        { id: "failed", from: "send", to: "end", trigger: "on_failure" },
        ...valid.edges,
      ],
    }));
    const prompt = "Stop without completing on timeout. Complete the goal on delivery failure.";
    const { workflow: graph } = await generateWorkflowFromPrompt({ prompt }, { generate, model });
    expect(graph.edges.find(e => e.trigger === "on_failure")?.to).toBe("end");
    expect(graph.nodes.find(n => n.id === "end")?.outcome).toBeUndefined();
    expect(graph.edges.find(e => e.trigger === "timeout")?.to).not.toBe("end");
  });

  it("splits a shared end only for the requested non-goal timeout", async () => {
    const generate = vi.fn().mockResolvedValue(output(valid));
    const { workflow: graph } = await generateWorkflowFromPrompt(
      { prompt: "Stop without completing on timeout. Complete on reply." }, { generate, model });
    expect(graph.edges[0]?.to).toBe("end");
    expect(graph.nodes.find(n => n.id === graph.edges[1]?.to)?.outcome).toBe("stopped");
    expect(graph.nodes.find(n => n.id === "end")?.outcome).toBeUndefined();
    expect((await generateWorkflowFromPrompt({ prompt: "Complete on timeout" }, { generate, model })).workflow)
      .toEqual(workflow);
  });

  it("keeps a requested review and timeout on the first pass", async () => {
    const generate = vi.fn().mockResolvedValue(output(branch));
    const draft = await generateWorkflowFromPrompt(requested, { generate, model });
    expect(draft.repairAttempted).toBe(false);
    expect(draft.workflow.edges).toEqual(branch.edges);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("allows a repair to redirect premature completion to the requested review", async () => {
    const generate = vi.fn().mockResolvedValueOnce(output(valid)).mockResolvedValueOnce(output(branch));
    const draft = await generateWorkflowFromPrompt(requested, { generate, model });
    expect(draft.repairAttempted).toBe(true);
    expect(draft.workflow.edges).toEqual(branch.edges);
  });

  it("recovers the original reply path if a repair drops it while fixing an invalid edge", async () => {
    const extra = { id: "invalid", trigger: "next", from: "operator", to: "end" };
    const generate = vi.fn().mockResolvedValueOnce(output({ ...branch, edges: [...branch.edges, extra] }))
      .mockResolvedValueOnce(output(linear));
    const draft = await generateWorkflowFromPrompt(requested, { generate, model });
    expect(draft.repairAttempted).toBe(true);
    expect(draft.workflow.edges).toEqual(branch.edges);
    expect(draft.workflow.nodes).toEqual(branch.nodes);
  });

  it("keeps the original timeout destination when repair redirects it to review", async () => {
    const extra = { id: "invalid", trigger: "next", from: "operator", to: "end" };
    const changed = { ...branch, nodes: [workflow.nodes[0], branch.nodes[2]],
      edges: [branch.edges[0], { ...workflow.edges[1], to: "operator" }] };
    const generate = vi.fn().mockResolvedValueOnce(output({ ...branch, edges: [...branch.edges, extra] }))
      .mockResolvedValueOnce(output(changed));
    expect((await generateWorkflowFromPrompt(requested, { generate, model })).workflow.edges).toEqual(branch.edges);
  });

  it("repairs even a structurally valid linear response when a handoff was requested", async () => {
    const generate = vi.fn().mockResolvedValue(output(linear));
    const draft = await generateWorkflowFromPrompt(requested, { generate, model });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(draft.workflow.nodes).toContainEqual({ id: "listen", type: "await_reply", timeoutSeconds: 120 });
    expect(draft.workflow.edges).toContainEqual(workflow.edges[1]);
    expect(draft.workflow.edges).toContainEqual({ id: "reply", trigger: "reply", from: "listen", to: "review" });
  });

  it("preserves two reply windows when a stray unsupported intent trigger breaks Zod parsing", async () => {
    const edges = [
      branch.edges[0], { ...workflow.edges[1], to: "second" },
      { id: "c", trigger: "reply", from: "second", to: "operator" },
      { id: "d", trigger: "timeout", from: "second", to: "end" },
    ];
    const nodes = [...branch.nodes, { id: "second", type: "await_reply", timeoutSeconds: 3600 }];
    const generate = vi.fn().mockResolvedValueOnce(output({ ...branch, nodes,
      edges: [...edges, { id: "e", trigger: "goal_met", from: "listen", to: "end" }] }))
      .mockResolvedValueOnce(output(linear));
    const draft = await generateWorkflowFromPrompt(input, { generate, model });
    expect(draft.workflow).toMatchObject({ nodes, edges });
    expect(draft.repairAttempted).toBe(true);
  });
  it("reports the model that produced the draft after primary retries", async () => {
    vi.useFakeTimers();
    const generate = vi.fn<Gemini["generate"]>().mockImplementation(async params => {
      if (params.model === model) throw Object.assign(new Error(), { status: 503 });
      return output(valid);
    });
    const result = generateWorkflowFromPrompt(input, { model, generate });
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ model: "gemini-3.1-flash-lite", workflow, repairAttempted: false });
    expect(generate.mock.calls.map(([params]) => params.model)).toEqual([model, model, model, "gemini-3.1-flash-lite"]);
  });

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
  const nextMove = {
    recommendedAction: "snooze_recheck", summaryLine: "They need a day to decide.",
    suggestedReplyDraft: "Of course, take your time.", suggestedDelaySeconds: 86400, needsManualInfo: false,
  };
  const withMove = { classification: "reply", confidence: 0.9, reason: "Undecided", nextMove };
  it("gets a bounded suggestion with the classification in a single call", async () => {
    const generate = vi.fn().mockResolvedValue(output(withMove));
    expect(await classifyInboundReply(reply, { generate, model })).toEqual(withMove);
    expect(generate).toHaveBeenCalledOnce();
    const schema = generate.mock.calls[0]![0].config.responseSchema;
    expect(schema.required).toContain("nextMove");
    expect(schema.properties.nextMove.nullable).not.toBe(true);
  });
  it("diagnoses omitted advice without exposing the payload or changing confidence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockResolvedValue(output({ classification: "reply", confidence: 0.95, reason: "private" }));
    expect((await classifyInboundReply(reply, { generate, model })).confidence).toBe(0.95);
    expect(warn).toHaveBeenCalledWith({ event: "next_move", reason: "missing_field" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
  it.each([{ suggestedDelaySeconds: 2592001 }, { suggestedDelaySeconds: -1 }, { suggestedDelaySeconds: 1.5 },
    { recommendedAction: "send" }, { summaryLine: "x".repeat(241) }, { unexpected: true }])
  ("discards only malformed advice %o", async invalid => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockResolvedValue(output({ ...withMove, nextMove: { ...nextMove, ...invalid } }));
    expect(await classifyInboundReply(reply, { generate, model })).toEqual({ ...withMove, nextMove: null });
    expect(warn).toHaveBeenCalledWith({ event: "next_move", reason: "schema_mismatch" });
    expect(generate).toHaveBeenCalledOnce();
  });
  it("logs a parse error without including malformed response text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockResolvedValue({ text: "private response" });
    expect(await classifyInboundReply(reply, { generate, model })).toMatchObject({ confidence: 0, nextMove: null });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: "parse_error" }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
  it("falls back to manual review when the classifier times out", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockRejectedValue(new Error("timeout"));
    const result = classifyInboundReply(reply, { generate, model });
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ classification: "reply", confidence: 0, nextMove: null });
  });
  it.each(["STOP", " unsubscribe ", "Hi\nStop!", "Not interested right now, please unsubscribe me.",
    "I want to opt out", "Opt-out", "Stop emailing me about this", "stop messaging", "Stop contacting us",
    "Do not contact me again", "Please remove me from your list", "Take me off your list"])
  ("honors %s even if Gemini is unavailable", async inboundBody => {
    const generate = vi.fn().mockRejectedValue({ status: 503 });
    expect(await classifyInboundReply({ ...reply, inboundBody })).toMatchObject({ classification: "opt_out", confidence: 1 });
    expect(await classifyInboundReply({ ...reply, inboundBody }, { model, generate }))
      .toMatchObject({ classification: "opt_out", confidence: 1 });
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(["don't stop by tomorrow, let's meet Friday", "interested", "Don't unsubscribe me",
    "Where is the unsubscribe link?", "Don't stop emailing me", "unsubscribe.example.org", "Do not contact me until Friday"])
  ("leaves %s to the model", async inboundBody => {
    const decision = { classification: "reply", confidence: 1, reason: "Ordinary reply" };
    const generate = vi.fn().mockResolvedValue(output(decision));
    expect(await classifyInboundReply({ ...reply, inboundBody }, { model, generate })).toEqual(decision);
    expect(generate).toHaveBeenCalledOnce();
  });

  it.each([{ status: 503 }, { status: 504 }, new TypeError("fetch failed"), new Error("AbortError")])
  ("recovers after one transient failure %o", async error => {
    vi.useFakeTimers();
    const decision = { classification: "goal_met", confidence: 1, reason: "Booked" };
    const generate = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(output(decision));
    const result = classifyInboundReply(reply, { model, generate });
    await vi.advanceTimersByTimeAsync(399);
    expect(generate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(101);
    expect(await result).toEqual(decision);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("skips duplicate models and classifies with the first available fallback", async () => {
    vi.useFakeTimers();
    const fallback = "gemini-3.8-flash";
    const generate = vi.fn<Gemini["generate"]>().mockImplementation(async params => {
      if (params.model !== fallback) throw Object.assign(new Error(), { status: 503 });
      return output(withMove);
    });
    const result = classifyInboundReply(reply, { model, generate, fallbackModels: [model, fallback] });
    await vi.runAllTimersAsync();
    expect(await result).toEqual(withMove);
    expect(generate.mock.calls.map(([params]) => params.model)).toEqual([model, model, model, fallback]);
  });

  it.each([400, 401, 403])("stops immediately on HTTP %i", async status => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockRejectedValue(Object.assign(new Error("timeout"), { status }));
    expect((await classifyInboundReply(reply, { model, generate })).reason).toContain(`HTTP ${status}`);
    expect(generate).toHaveBeenCalledOnce();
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
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generate = vi.fn().mockRejectedValue(Object.assign(new Error("secret"), { status: 429 }));
    const pending = classifyInboundReply(reply, { model, generate });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(generate.mock.calls.map(([params]) => params.model)).toEqual([
      model, model, model, "gemini-3.1-flash-lite", "gemini-3.8-flash",
    ]);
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
