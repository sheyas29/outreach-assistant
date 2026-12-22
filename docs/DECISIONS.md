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
