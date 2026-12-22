# Edge-case matrix

Status values are **Planned**, **Implemented**, and **Tested**.

| Case | Expected behavior | Status |
| --- | --- | --- |
| Reply arrives as a send becomes due | Serialize inbound state changes and dispatch eligibility. Re-check status and `last_inbound_at` immediately before sending and cancel work superseded by a recorded reply. | Planned |
| Rapid Discord DM burst | Persist each message and process the burst after 5–8 seconds of quiet, restarting the debounce window on each new DM. | Planned |
| Cross-campaign or cross-channel reply collision | Prefer explicit thread and channel identifiers. Advance only a uniquely matched enrollment and surface ambiguous replies for review. | Planned |
| Goal completion or opt-out | Enter the appropriate terminal state and block pending sends and retries in its scope. | Planned |
| Missing Discord ID or closed DMs | Use eligible Email fallback when configured. Apply backoff to retryable failures and surface unavailable channels. | Planned |
| Restart mid-send | Recover the persisted outbound intent and reuse its idempotency key. Reconcile uncertain provider acceptance before any retry that could duplicate a send. | Planned |
| Invalid workflow graph | The shared validator rejects invalid references, cycles, unreachable steps, and dead-end paths without a valid terminal outcome. | Tested |
| Invalid AI-generated workflow at save or activation | Require shared schema and graph validation before accepting generated workflows. | Planned |
