# Architecture decision records

## ADR 001 — PostgreSQL over SQLite

- **Context** — Inbound handlers and scheduler workers can update outreach state concurrently.
- **Decision** — Use PostgreSQL and claim due rows with `FOR UPDATE SKIP LOCKED` inside a transaction.
- **Tradeoff** — Operate a database service in exchange for row-level locking and concurrent claims.

## ADR 002 — Persistent database polling over Redis and BullMQ

- **Context** — Scheduled work and retries must survive process restarts.
- **Decision** — Store due times and delivery state in PostgreSQL and run a polling worker with zero extra infrastructure.
- **Tradeoff** — Polling adds database reads and introduces latency bounded in normal operation by the polling interval.

## ADR 003 — JSONB workflow definitions with relational execution state

- **Context** — Workflow definitions evolve as graphs, while execution needs durable links and queryable state.
- **Decision** — Validate the graph in `packages/shared` before storing it in `campaigns` as JSONB. Keep `enrollments` and `messages` relational.
- **Tradeoff** — Graph queries and definition migrations need application logic. Enrollment and message integrity can use database constraints.

## ADR 004 — Channel adapters

- **Context** — Discord and Email have distinct delivery and reply mechanisms. SMS may follow.
- **Decision** — Standardize outbound sends and normalized inbound events with `send` and `onInbound`.
- **Tradeoff** — The shared contract needs explicit handling for provider-specific capabilities and failures.

## ADR 005 — Email reply threading

- **Context** — Email replies may omit thread headers, and a sender may have multiple enrollments.
- **Decision** — Match inbound `In-Reply-To` to the stored outbound `Message-ID` and verify sender identity. If no thread matches, use the sender and a single eligible active enrollment. Hold ambiguous replies for review.
- **Tradeoff** — The fallback recovers replies with missing headers, while ambiguity can require an operator to resolve the reply.

## ADR 006 — Pin the workflow at enrollment

- **Context** — A campaign edit could remove a scheduled step or reuse its ID for a different delivery.
- **Decision** — Validate the graph again on enrollment and store it in `context_json.workflow`. Existing enrollments follow that graph. New enrollments use the latest campaign graph.
- **Tradeoff** — Each enrollment stores a copy of the graph. Workflow edits cannot silently redirect in-flight enrollments.

## ADR 007 — Short dispatch leases and uncertain delivery

- **Context** — An external send can outlive a polling interval or fail after the provider accepts it.
- **Decision** — Commit the pending intent and a one-minute lease before dispatch. Recheck eligibility in an autocommit read. Finalize delivery under the enrollment lock, advancing only the current lease. Reuse a failed key for explicit transient retries. Hold expired pending intents for review.
- **Tradeoff** — Database locks stay short. A stop after the final check can prevent further steps but cannot recall an in-flight request. A crash before dispatch can require review even if the provider received nothing.

## ADR 008 — Inbound event identity and email threads

- **Context** — Discord replies can arrive in fragments and Gmail can return an unread message again after a successful commit.
- **Decision** — Group direct messages by author in memory, using the last DM ID for the combined event. Poll Gmail INBOX every 15 seconds with a fresh IMAP client and no overlapping polls. Use the normalized Message-ID or an IMAP UID fallback. Mark seen after commit, including confirmed duplicates. Extend ADR 005 to check References as well as In-Reply-To. Rebuild outbound thread headers from the enrollment's recent email history.
- **Tradeoff** — Graceful shutdown flushes Discord buffers. An abrupt crash can lose an unflushed burst. The UID fallback assumes one mailbox with stable UID validity. Use a dedicated Gmail inbox because unmatched mail is also recorded for review and marked seen.

## ADR 009 — Validate Gemini output before acting

- **Context** — A generated graph can look valid while missing a required outcome. Misclassifying a reply can end outreach early.
- **Decision** — Request flat JSON and enforce the shared schema and graph rules on the server. Allow one repair. Classify only new replies matched to active work, using the campaign goal, up to six recent messages and the fresh body. Honor explicit opt-out keywords locally. Require confidence of at least 0.75 for model-driven stops and log the decision, score and explanation.
- **Tradeoff** — The inbound transaction holds the enrollment lock during classification so a concurrent send cannot pass its final check. Limit the classifier to one request with a 10-second timeout. On failure or missing configuration, log the fallback and use the existing reply branch. A workflow can still end through that branch.

## ADR 010 — Separate configuration from runtime health

- **Context** — Configured credentials alone cannot establish gateway connectivity or prove delivery.
- **Decision** — Keep configuration flags in `/api/health` and report Discord readiness, IMAP polling and scheduler activity separately under `runtime`. Missing channels retain the registry's explicit failure. Set `GEMINI_MODEL` to override `gemini-3.5-flash-lite`.
- **Tradeoff** — Poller activity describes the timer. To check credentials separately, run `pnpm --filter @outreach/api smoke:live` for configuration or append `--live --discord-user <id>` for a Gemini draft, Discord lookup, Brevo account or SMTP verification and IMAP INBOX open. The command sends no outreach and leaves mail flags unchanged.

## ADR 011 — Send over HTTPS and receive through Gmail

- **Decision** — When `BREVO_API_KEY` is set, send through Brevo HTTPS on port 443 to bypass cloud SMTP blocks. Otherwise use Gmail SMTP. Set Reply-To to `GMAIL_USER` when available and store Brevo's normalized Message-ID for Gmail IMAP threading.
- **Tradeoff** — IMAP requires Gmail credentials independently. Only registered senders or references to outbound email enter ingestion. Unrelated unread mail may be checked again on later polls.

## ADR 012 — Human review and enrollment continuations

- **Decision** — Add a review destination with no exits to the campaign editor. Ordinary replies can follow an await_reply edge into review. Explicit opt-out and goal decisions still take priority. Store optional advice on the inbound log, using the same classifier request. Its current retry budget is 20 seconds total with a 10-second cap per attempt.
- **Execution** — An operator can approve literal reply text, a reminder, or a distinct follow-up message. Only that enrollment gets runtime rows. Keep current_node_id on the static origin and store runtimeStepId in context_json while the operator’s continuation is active. The existing enrollment timer, row lock, outbound intent, lease and retry path drive both kinds of delivery. Lock the enrollment before changing its runtime rows. Compare the latest decision ID before accepting an approval.
- **Tradeoff** — After a delivery without a timer, awaiting_reply with runtimeStepId and a null next_action_at means an open conversation. A review hold clears runtimeStepId. Both remain eligible for another inbound. The original static schedule never restarts. The provider limitations in ADR 007 still apply.
