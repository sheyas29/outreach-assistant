import type {
  AuthUser, SignIn, SignUp,
  Channel,
  Continuation,
  EnrollmentStatus,
  NextMove,
  RuntimeStep,
  WorkflowDefinition,
} from "@outreach/shared";

export interface Health {
  database: boolean;
  integrations: { discord: boolean; email: boolean; gemini: boolean };
  runtime: { discordConnected: boolean; emailPollerActive: boolean; schedulerRunning: boolean };
}
export interface Streamer {
  id: string;
  name: string;
  discord_id: string | null;
  email: string | null;
}
export interface Campaign {
  id: string;
  name: string;
  goal: string;
  workflow_json: WorkflowDefinition;
}
export interface Enrollment {
  id: string;
  campaign_id: string;
  streamer_id: string;
  status: EnrollmentStatus;
  current_node_id: string;
  next_action_at: string | null;
  retry_count: number;
  context_json: {
    workflow?: WorkflowDefinition;
    scheduledAt?: string;
    retryChannel?: Channel;
    lease?: string;
    runtimeStepId?: string;
  };
  via_backup?: boolean;
  review_hint?: Pick<NextMove, "recommendedAction" | "suggestedDelaySeconds"> | null;
}
export interface Message {
  id: string;
  idempotency_key?: string | null;
  channel: Channel;
  direction: "inbound" | "outbound";
  body: string;
  delivery_status: string;
  created_at: string;
}
export interface Activity {
  id: string;
  message_id?: string | null;
  event_type: string;
  details: Record<string, unknown>;
  created_at: string;
  enrollment_id: string | null;
  streamer_name?: string | null;
  campaign_name?: string | null;
  campaign_id?: string | null;
}
export interface Detail {
  enrollment: Enrollment;
  campaign: Omit<Campaign, "workflow_json">;
  streamer: Streamer;
  messages: Message[];
  activity_logs: Activity[];
  continuations?: RuntimeStep[];
  nextMove?: NextMove | null;
}
interface Generation {
  name: string;
  goal: string;
  workflow: WorkflowDefinition;
  repairAttempted: boolean;
  model: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function issueText(issue: unknown) {
  if (typeof issue === "string") return issue;
  if (!record(issue)) return "";
  const field = Array.isArray(issue.path) ? issue.path.at(-1) : null;
  if (field === "password") return "Use a password with 8 to 1024 characters.";
  if (field === "email") return "Enter a valid email address.";
  const reason = issue.reason ?? issue.message;
  if (typeof reason !== "string") return "";
  if (field === "name" || field === "goal" || field === "prompt")
    return "Check the " + field + " and try again.";
  if (/Invalid input: expected|Too small:|Invalid option:|Unrecognized key/.test(reason))
    return "Check the step settings and try again.";
  return reason;
}

export function apiError(status: number, body: unknown): string {
  const data = record(body) ? body : {};
  const issues = Array.isArray(data.errors) ? data.errors.map(issueText).filter(Boolean) : [];
  const summary = [...new Set(issues)].slice(0, 4).join(" ");
  const error = typeof data.error === "string" ? data.error : "";
  if (status === 503 && error.includes("GEMINI_API_KEY"))
    return "Gemini isn’t configured. Build your workflow manually or ask your administrator to enable AI.";
  if (status === 422)
    return "Gemini couldn’t create a valid workflow. " + (summary || "Try a simpler description.");
  if (status === 502) return "Gemini couldn’t generate a workflow. Try again or edit the steps below.";
  if (status >= 500) return "The outreach service is unavailable. Please try again.";
  return summary || error || "We couldn’t complete this request. Please try again.";
}

export const authEvents = new EventTarget();
const base = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "") + "/api";
async function request<T>(path: string, signal?: AbortSignal, body?: unknown, method = "POST"): Promise<T> {
  let response: Response;
  // A stalled poll should not prevent all future updates. Writes may take longer, especially AI generation.
  const timeout = AbortSignal.timeout(body === undefined ? 15000 : 90000);
  try {
    response = await fetch(base + path, {
      credentials: "include",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body === undefined
        ? { cache: "no-store" }
        : {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted)
      throw new Error(
        body === undefined
          ? "The service took too long to respond. Please refresh."
          : "The service took too long to respond. Check for changes before trying again.",
      );
    throw new Error("Can’t reach the outreach service. Check your connection and try again.");
  }
  if (response.status === 401 && path !== "/auth/signin" && !signal?.aborted)
    authEvents.dispatchEvent(new Event("unauthorized"));
  const data: unknown = await response.json().catch(() => null);
  // A failed database check still reports the individual integration states.
  if (
    !response.ok &&
    !(
      path === "/health" &&
      response.status === 503 &&
      record(data) &&
      data.database === false &&
      data.runtime &&
      data.integrations
    )
  )
    throw new Error(apiError(response.status, data));
  if (data === null) throw new Error("The outreach service returned an unreadable response. Try again.");
  return data as T;
}
const save = <T extends { id: string }>(path: string, data: Omit<T, "id">, id?: string) =>
  request<T>(id ? path + "/" + encodeURIComponent(id) : path, undefined, data, id ? "PATCH" : "POST");

export const api = {
  getMe: (signal?: AbortSignal) => request<AuthUser>("/auth/me", signal),
  signUp: (data: SignUp) => request<AuthUser>("/auth/signup", undefined, data),
  signIn: (data: SignIn) => request<AuthUser>("/auth/signin", undefined, data),
  signOut: () => request<{ ok: true }>("/auth/signout", undefined, {}),
  health: (signal: AbortSignal) => request<Health>("/health", signal),
  streamers: (signal: AbortSignal) => request<Streamer[]>("/streamers", signal),
  campaigns: (signal: AbortSignal) => request<Campaign[]>("/campaigns", signal),
  enrollments: (signal: AbortSignal) => request<Enrollment[]>("/enrollments", signal),
  activity: (signal: AbortSignal) => request<Activity[]>("/activity?limit=500", signal),
  detail: (signal: AbortSignal, id: string) =>
    request<Detail>("/enrollments/" + encodeURIComponent(id), signal),
  continue: (id: string, action: Continuation) =>
    request<{ queued: true }>("/enrollments/" + encodeURIComponent(id) + "/continue", undefined, action),
  saveStreamer: (data: Omit<Streamer, "id">, id?: string) => save<Streamer>("/streamers", data, id),
  saveCampaign: (data: Omit<Campaign, "id">, id?: string) => save<Campaign>("/campaigns", data, id),
  generate: (prompt: string, goal?: string) =>
    request<Generation>("/ai/generate-workflow", undefined, { prompt, goal }),
  enroll: (campaignId: string, streamerIds: string[]) =>
    request<{ enrollments: Enrollment[]; skipped: number }>(
      "/campaigns/" + campaignId + "/enrollments",
      undefined,
      { streamerIds },
    ),
  stop: (id: string, reason: "completed" | "opted_out") =>
    request<Enrollment>("/enrollments/" + id + "/stop", undefined, {
      reason,
      note:
        reason === "completed" ? "Goal marked as met by the agency." : "Manually opted out by the agency.",
    }),
};
