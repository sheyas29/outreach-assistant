# Edge-case matrix

Status values are **Planned**, **Implemented**, and **Tested**.

| Case | Expected behavior | Status |
| --- | --- | --- |
| Reply arrives as a send becomes due | Recheck status, lease and `last_inbound_at` immediately before sending. Wait for an overlapping inbound writer and cancel superseded work. | Tested |
| Rapid Discord DM burst | Persist each message and process the burst after 5–8 seconds of quiet, restarting the debounce window on each new DM. | Planned |
| Cross-campaign or cross-channel reply collision | Verify the sender, use an exact email thread or a single eligible enrollment, and log ambiguous matches for review. Deduplicate provider events per channel. | Tested |
| Goal completion or opt-out | Stop pending work. Preserve terminal status on late events and mid-flight delivery results. | Tested |
| Missing Discord ID or closed DMs | Record both attempts when falling back to Email. Follow the failure branch or fail explicitly if delivery is unavailable. | Tested |
| Transient delivery failure | Retry with the same key after three increasing delays, then escalate. Retry a failed backup on its own channel. | Tested |
| Restart mid-send | Advance a sent intent without dispatch. Hold an unresolved pending intent for review without resending. | Tested |
| Competing workers | Skip locked rows and claim each eligible delivery once. | Tested |
| Early reply or timeout | Follow the reply path during a delay or reply wait. Follow the timeout path when no reply arrives. | Tested |
| Repeated enrollment or edited campaign | Skip duplicates and continue existing enrollments on their original graph. | Tested |
| Invalid workflow graph | The shared validator rejects invalid references, cycles, unreachable steps, and dead-end paths without a valid terminal outcome. | Tested |
| Invalid workflow at save or activation | Apply shared schema and graph validation at campaign creation, workflow edits, and enrollment regardless of the graph's source. | Tested |
