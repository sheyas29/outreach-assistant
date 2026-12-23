import type { Ingest } from "../engine/inbound.ts";

export interface DirectMessage {
  id: string;
  author: { id: string; bot: boolean };
  guild: unknown;
  content: Part | Promise<Part | undefined>;
}

type Part = string | { content: string; inReplyTo: string | undefined };

interface Burst {
  first: number;
  messages: Map<string, DirectMessage["content"]>;
  timer?: NodeJS.Timeout;
}

export function discordDebounce(ingest: Ingest, quietMs = 6000, maxWaitMs = 12000) {
  const bursts = new Map<string, Burst>();
  const pending = new Map<string, Promise<void>>();

  function flush(sender: string) {
    const burst = bursts.get(sender);
    if (!burst) return;
    bursts.delete(sender);
    clearTimeout(burst.timer);
    const id = [...burst.messages.keys()].at(-1)!;
    // Preserve per-author order even when the previous classification is still running.
    const work = (pending.get(sender) ?? Promise.resolve())
      .then(async () => {
        const parts = await Promise.all(burst.messages.values());
        const ids = [...burst.messages.keys()];
        let reference: string | undefined;
        let lastId = "";
        let lines: string[] = [];
        async function deliver() {
          await ingest({ channel: "discord", sender, body: lines.join("\n"), providerEventId: lastId,
            providerMessageId: lastId, ...(reference && { inReplyTo: reference }) });
        }
        for (const [index, part] of parts.entries()) {
          const content = typeof part === "string" ? part : part?.content;
          if (!content?.trim()) continue;
          const target = typeof part === "string" ? undefined : part?.inReplyTo;
          // Keep follow-up fragments together, but never merge two distinct explicit replies.
          if (target && reference && target !== reference) {
            await deliver();
            lines = [];
          }
          reference = target ?? reference;
          lines.push(content);
          lastId = ids[index]!;
        }
        if (lines.length) await deliver();
      })
      .catch(() => console.error("Discord inbound ingestion failed for event", id))
      .finally(() => {
        if (pending.get(sender) === work) pending.delete(sender);
      });
    pending.set(sender, work);
  }

  return {
    receive(message: DirectMessage) {
      if (message.author.bot || message.guild !== null) return;
      const sender = message.author.id;
      const now = Date.now();
      const burst: Burst = bursts.get(sender) ?? { first: now, messages: new Map() };
      burst.messages.set(message.id, message.content);
      bursts.set(sender, burst);
      clearTimeout(burst.timer);
      burst.timer = setTimeout(() => flush(sender), Math.min(quietMs, burst.first + maxWaitMs - now));
    },
    async drain() {
      for (const sender of bursts.keys()) flush(sender);
      await Promise.all(pending.values());
    },
  };
}
