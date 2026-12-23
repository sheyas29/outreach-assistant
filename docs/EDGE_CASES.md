# Edge-case matrix

Status values are **Planned**, **Implemented**, and **Tested**.

| Case | Expected behavior | Status |
| --- | --- | --- |
| Browser origin allowlist | Trim comma-separated origins, skip empty entries and return an allow-origin header only for exact matches. | Tested |
| Repeat sample seed | Preserve existing campaigns by name and create no enrollments. | Tested |
| Reply arrives as a send becomes due | Recheck status, lease and `last_inbound_at` immediately before sending. Wait for an overlapping inbound writer and cancel superseded work. | Tested |
| Rapid Discord DM burst | Ignore bots and guilds. Combine one author's messages with newlines after 6 seconds of quiet or 12 seconds total. Store one event keyed by the last DM ID. Flush on shutdown. | Tested |
| Discord gateway or REST failure | Defer delivery while disconnected. Fall back immediately on 50007 even with HTTP 403 and record both codes, reject 10013, and retry rate limits, server errors and transient network errors. | Tested |
| Cloud SMTP blocked | Use Brevo HTTPS when configured. Preserve the provider Message-ID and reply headers. Retry rate limits, network failures and server errors. | Tested |
| Unrelated unread mail | Leave mail unread without message or activity records unless the sender matches a streamer or In-Reply-To or References matches outbound email. Existing sender checks still protect enrollment routing. | Tested |
| Gmail SMTP rejection | Treat bad addresses as permanent and retry 4xx and timeouts. Preserve the thread on follow-up sends. | Tested |
| Repeated IMAP delivery | Use a fresh connection per non-overlapping poll. Skip self mail, strip quotes, deduplicate by Message-ID or UID, and mark seen only after ingestion. Leave failures unread. | Tested |
| Email references span campaigns | Match outbound IDs in both thread headers. Hold conflicts, verify the sender and keep late replies on the terminal enrollment. | Tested |
| Classifier ambiguity or outage | A standalone STOP or explicit request such as “please unsubscribe me” bypasses Gemini and records opt_out with confidence 1. Otherwise, low confidence (below 0.75), missing credentials and model failures yield ordinary replies. | Tested |
| Transient Gemini errors | Classification and workflow generation retry HTTP 429/503/504, network failures and timeouts twice with jittered backoff, then try each distinct fallback once within the request budget. Set comma-separated `GEMINI_FALLBACK_MODELS` to override `gemini-3.1-flash-lite,gemini-3.8-flash`. HTTP 400/401/403 stop immediately. Diagnostics omit provider payloads. | Tested |
| Invalid Gemini draft | Validate the flat response, attempt one repair with the previous output and errors, then return 422 with errors if invalid. Missing credentials return 503. | Tested |
| Lost reply branches during generation | Keep valid reply windows across invalid edges, turn a linear delay into a review and timeout split for requested handoffs, and validate the result. | Tested |
| Malformed Next-Move guidance | Discard invalid or unbounded advice independently of classification. Preserve manual controls without an additional provider call. | Tested |
| Repeat replies and concurrent approvals | Reclassify paused or snoozed runs. Reject stale decisions, terminal runs and duplicate clicks. Cancel both claimed sends and scheduled checks before dispatch. | Tested |
| Operator continuations | Keep campaign and other enrollments unchanged. Deliver literal approved text with the existing fallback and retry logic. Expose due reminders without sending. | Tested |
| In-flight or interrupted continuations | Skip locked rows, retain failed-channel keys on retry and hold ambiguous delivery on lease expiry. Cancel the dependent check if delivery fails. | Tested |
| Live journey with continuations | Insert approved steps after the static origin. Drain active timers, dim cancelled nodes and keep conversation and decision links. Preserve historical review holds. | Tested |
| Discord DM across campaigns | Verify sender and explicit reply against a sent Discord provider message ID. Never redirect unknown or mismatched references. Without a reference use the sole eligible enrollment, otherwise the unique latest sent Discord DM by message creation time among active, waiting and awaiting_reply enrollments. Ties or no sent DM across multiple candidates stay unresolved with a reason code. Scheduled reminders do not count as sends. | Tested |
| Email reply collision | Verify the sender, use an exact email thread or a single eligible enrollment, and log ambiguous matches for review. Deduplicate provider events per channel. | Tested |
| Goal completion or opt-out | Stop pending work. Preserve terminal status on late events and mid-flight delivery results. | Tested |
| Missing Discord ID or closed DMs | Record both attempts when falling back to Email. Follow the failure branch or fail explicitly if delivery is unavailable. | Tested |
| Transient delivery failure | Retry with the same key after three increasing delays, then escalate. Retry a failed backup on its own channel. | Tested |
| Restart mid-send | Advance a sent intent without dispatch. Hold an unresolved pending intent for review without resending. | Tested |
| Competing workers | Skip locked rows and claim each eligible delivery once. | Tested |
| Early reply or timeout | Follow the reply path during a delay or reply wait. Follow the timeout path when no reply arrives. | Tested |
| Repeated enrollment or edited campaign | Skip duplicates and continue existing enrollments on their original graph. | Tested |
| Invalid workflow graph | The shared validator rejects invalid references, cycles, unreachable steps, and dead-end paths without a valid terminal outcome. | Tested |
| Invalid workflow at save or activation | Apply shared schema and graph validation at campaign creation, workflow edits, and enrollment regardless of the graph's source. | Tested |
| Editing a branched workflow | Insert steps on one outcome, reconnect simple deletions and show loops or missing paths on the affected step before saving. | Tested |
| Editing wait and reply durations | Preserve whole seconds when choosing a display unit and reject zero, negative or fractional seconds. | Tested |
| Reviewing a live journey | Distinguish timed waits and retries from review holds, follow recorded reply and delivery paths, and cancel remaining steps after a stop. | Tested |
| Displaying older runs in lists | Use the saved workflow, current step and recent activity. Older fallback indicators may be unavailable outside the latest 500 events. Open the enrollment for its full history. | Partial history |
| Service errors in the workspace | Explain invalid fields, duplicate Discord IDs and unavailable AI. Preserve integration status when the database check returns 503. | Tested |

Provider tests use injected clients, local HTTP and PostgreSQL. They do not verify live credentials or delivery.
