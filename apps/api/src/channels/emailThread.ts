import type { InboundMessage } from "../engine/inbound.ts";

// Normalize only for matching. Preserve original Message-IDs for delivery and deduplication.
export function threadKeys(event: InboundMessage) {
  return [event.inReplyTo, ...(event.references ?? [])]
    .map(id => id?.trim().replace(/^<|>$/g, "").toLowerCase()).filter(Boolean);
}
