# Phase 0 audit of the original workflow

## Graph and generation

In `packages/shared/src/index.ts`, strict Zod objects accept a start ID, nodes and edges. A send needs a channel, template, next and a distinct fallback or on_failure. A wait needs positive integer waitSeconds and next. Only await_reply allows reply and timeout, both required with positive integer timeoutSeconds. End has no exits and completes the enrollment. The validator requires unique IDs, one edge per allowed outcome, existing endpoints, an acyclic graph, full reachability and a reachable end. There is no on_reply alias, intent filter or human-review node. Completion and opt-out decisions happen outside the graph.

`POST /api/ai/generate-workflow` calls `generateWorkflowFromPrompt` in `apps/api/src/ai/gemini.ts`. Its flat schema mirrors those enums. The instructions define allowed shapes without specifying when to choose a reply window. A linear wait passes even when the prompt asks for a handoff. The validator reports errors without rewriting anything. After JSON, schema or graph errors the generator asks Gemini to regenerate once with input, previous output and errors. It accepts any valid replacement without checking requested or previously valid branches. A successful repairAttempted=true proves the first candidate failed and the second passed. The original raw candidate and errors are absent from the response, so the exact first error and which pass omitted a branch cannot be recovered from the final graph.

## Studio

`lib/api.ts` returns the top-level generation object unchanged. In both the checked-in and working versions, `Studio.tsx` already calls setName(data.name), setGoal(data.goal) and update(data.workflow). Save reads those controlled values. The separate, prominent optional Gemini goal input reads aiGoal, which is never updated on success. The working tree places the name and goal below the preview. No missing setter or reproducible failure of the two campaign inputs is evident in source. A single editable goal and visible campaign fields remove the inconsistent state.

## Inbound and execution

* The Discord listener debounces by author. The Gmail poller strips quotes and checks sender or thread. Both invoke `processInboundMessage` in `engine/inbound.ts`. It deduplicates by channel and provider event, verifies the sender, resolves an unambiguous thread or eligible enrollment, and locks the enrollment. An ordinary reply skips delays to an await_reply but cannot jump a send. Without a matching branch, hold clears next_action_at and logs review_required. Status stays active, waiting or awaiting_reply. A second distinct matched reply **already** reclassifies and can complete or opt out. Another ordinary reply can just repeat the hold. There is no action to continue that thread beyond manually stopping the enrollment.
* `classifyInboundReply` checks explicit opt-outs before Gemini. The prompt treats messages as data and considers the fresh reply against the goal and six recent messages. Zod checks classification, confidence and reason. Model stops need 0.75 confidence. Transient failures get two primary retries with jitter and one attempt per distinct fallback (by default gemini-3.1-flash-lite then gemini-3.8-flash). The classifier shares 20 seconds across attempts with at most 10 seconds per attempt. Missing credentials, invalid output, truncation and exhausted failures fall back to reply with zero confidence and a sanitized reason.
* `engine/executor.ts` claims due eligible enrollments with FOR UPDATE OF e SKIP LOCKED. It compares last_inbound_at with scheduledAt, persists a unique outbound key and a one-minute lease, and rechecks eligibility immediately before provider I/O. Finalization records the actual result and advances only the same lease. Three exponential retries reuse the failed channel key. Discord 50007 maps to permanent CLOSED_DM, so the configured backup gets a fresh channel key and the existing email thread headers. Brevo HTTPS is preferred when configured. Expired ambiguous pending sends pause for review. A provider request already in flight cannot be recalled.

## Journey

`lib/journey.ts` walks recorded transitions, falling back to the route to the current step and then the no-reply path. It associates messages and decisions via nodeId, cursor, message_id and outbound keys. Backup channels and reply holds are detours on static nodes. Terminal states cancel downstream cards. A null next action on a live status indicates review. `JourneyTrack.tsx` scrolls to the selected node, animates the timer and shares its model with both lists. `Monitor.tsx` uses the two maps for bidirectional selection. `WorkflowDiagram.tsx` lays out only the static graph by topological rank in the technical footer. None of these models has a per-run continuation source.

## Implementation and API

Apply `002_enrollment_runtime_steps.sql` with `pnpm db:migrate` before starting the updated API and workers. It adds a table and indexes. There is no backfill, configuration change or alteration of campaign JSON. Deploy workers together so all workers understand runtimeStepId before accepting approvals.

`GET /api/enrollments/:id` includes chronological `continuations` and the latest inbound `nextMove` (null when unavailable). The original decision stays in `activity_logs`. The list endpoint returns a compact `review_hint` when guidance is current. `POST /api/enrollments/:id/stop` cancels pending continuations in the same transaction as the stop.

`POST /api/enrollments/:id/continue` queues operator-approved work with HTTP 202. Use the ID of the last entry in the detail response’s `activity_logs` as `expectedEventId`, or null for an empty history. If the run changed, refresh and review the latest decision before acting. A stale approval, terminal enrollment, in-flight send or running static schedule returns 409. Invalid input returns 400.

```json
{
  "expectedEventId": "6b5a1951-b094-4098-9e19-254b47bb6750",
  "reply": { "channel": "discord", "fallbackChannel": "email", "body": "Tomorrow works for us." },
  "recheck": { "mode": "review_reminder", "delaySeconds": 86400 }
}
```

Omit `reply` to snooze without sending now. Omit `recheck` to wait indefinitely after a reply. At least one is required. To approve a later message, use `send_followup` with a separate `recheck.message` object in the same shape as `reply`. Delays range from one second to 30 days and message bodies from 1 to 2,000 characters. A reminder never sends. After a successful immediate reply the check-in interval starts from delivery. A new inbound, completion or opt-out cancels outstanding work. An ambiguous delivery returns to human review.
