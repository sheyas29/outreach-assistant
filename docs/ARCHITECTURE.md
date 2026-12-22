# Architecture

## PostgreSQL data model

| Table | Responsibility |
| --- | --- |
| `streamers` | Contact identity, Discord ID, email address, and contact preferences. |
| `campaigns` | Outreach goal and validated workflow graph stored as JSONB. |
| `enrollments` | Streamer and campaign references, workflow position, status, next due time, and `last_inbound_at`. |
| `messages` | Inbound and outbound history, channel, optional enrollment for unresolved inbound messages, provider identifiers, delivery state, and a unique `idempotency_key` for outbound sends. |
| `activity_logs` | Audit trail for workflow decisions, delivery outcomes, enrollment transitions, and operator actions. |

## Enrollment state machine

- `active` executes an eligible workflow step and may move to `waiting` or `awaiting_reply`.
- `waiting` returns to `active` when its delay or retry backoff expires.
- `awaiting_reply` returns to `active` on a matched reply or a configured timeout.
- Any nonterminal state can become `completed` on goal fulfillment, `opted_out` on opt-out, or `failed` on an unrecoverable error or exhausted retries.
- Terminal states stop scheduled sends. Late inbound messages remain in history.

The persistent polling worker claims due rows using `FOR UPDATE SKIP LOCKED` inside a Postgres transaction. Persist the outbound intent and unique key before contacting the provider. Coordinate inbound and terminal-state updates with the send path, and re-check `status` and `last_inbound_at` immediately before dispatch. After an ambiguous delivery, reconcile provider state or retry with the same key when the provider supports idempotency. Hold unresolved sends for review when neither is possible.

## Channel adapters

| Operation | Contract |
| --- | --- |
| `send` | Accept a recipient, content, thread context, and idempotency key. Return provider message identity on acceptance or a classified failure. |
| `onInbound` | Deliver a normalized inbound event with channel, provider event and message identifiers, sender, body, timestamp, and available thread references. |

Discord and Email provide real two-way communication. The API deduplicates inbound events and resolves enrollment ownership before advancing workflows. SMS can implement the same adapter contract.

## Deployment

Deploy the Vite build from `apps/web` to Cloudflare Pages. The browser calls `apps/api`, which runs with the polling worker on self-hosted or managed Node.js infrastructure backed by PostgreSQL. Keep provider credentials and database access server-side.
