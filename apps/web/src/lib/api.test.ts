import { afterEach, describe, expect, it, vi } from "vitest";
import { api, apiError } from "./api";
import { explanation } from "./activity";

describe("Outreach API feedback", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("includes credentials and clears auth on a protected 401", async () => {
    const { authEvents } = await import("./api");
    const reset = vi.fn();
    authEvents.addEventListener("unauthorized", reset, { once: true });
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ error: "Unauthorized" }, { status: 401 })));
    vi.stubGlobal("fetch", fetcher);
    await expect(api.signIn({ email: "test@example.org", password: "wrong" })).rejects.toThrow();
    expect(reset).not.toHaveBeenCalled();
    await expect(api.campaigns(new AbortController().signal)).rejects.toThrow();
    expect(reset).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenLastCalledWith("/api/campaigns", expect.objectContaining({ credentials: "include" }));
  });
  it("renders Zod field errors in plain English", () => {
    expect(
      apiError(400, { error: "Invalid request", errors: [{ path: ["email"], message: "Invalid string" }] }),
    ).toBe("Enter a valid email address.");
  });
  it("preserves the backend duplicate-contact message", () => {
    expect(apiError(409, { error: "This Discord ID is already in use." })).toBe(
      "This Discord ID is already in use.",
    );
  });
  it("summarizes graph errors without exposing IDs or objects", () => {
    const reason = "Choose the next step.";
    expect(apiError(400, { errors: [{ nodeId: "hidden", reason }, { reason }, null, {}] })).toBe(reason);
    expect(apiError(422, { errors: [{ reason }] })).toContain(reason);
    expect(apiError(400, { error: {}, errors: [{ message: {} }] })).not.toContain("[object Object]");
  });
  it("offers manual editing when Gemini is unavailable", () => {
    expect(apiError(503, { error: "GEMINI_API_KEY is not configured." })).toMatch(/manually/);
  });
  it("retains health data even when the database is unavailable", async () => {
    const data = { database: false, integrations: { gemini: false }, runtime: { discordConnected: false } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(data, { status: 503 })));
    await expect(api.health(new AbortController().signal)).resolves.toEqual(data);
  });
  it("rejects a non-JSON service failure with a helpful error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>", { status: 503 })));
    await expect(api.campaigns(new AbortController().signal)).rejects.toThrow(/unavailable/);
  });
  it("reports class, confidence and reason for inbound decisions", () => {
    expect(
      explanation({
        id: "event",
        created_at: "",
        enrollment_id: null,
        event_type: "inbound",
        details: { reason: "Asked to stop.", classification: "opt_out", confidence: 0.952 },
      }),
    ).toBe("opt out · 95% confidence · Asked to stop.");
  });
});
