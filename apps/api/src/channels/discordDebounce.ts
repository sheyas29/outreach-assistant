import type { Ingest } from "../engine/inbound.ts";

export interface DirectMessage {
  id: string;
  author: { id: string; bot: boolean };
  guild: unknown;
  content: string | Promise<string | undefined>;
}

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
        const lines = (await Promise.all(burst.messages.values())).filter(line => line?.trim());
        if (!lines.length) return;
        const body = lines.join("\n");
        await ingest({ channel: "discord", sender, body, providerEventId: id, providerMessageId: id });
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
