import { isDiscordId } from "@outreach/shared";
import { Client, Events, GatewayIntentBits, Partials, type Message } from "discord.js";
import type { Ingest } from "../engine/inbound.ts";
import { discordDebounce } from "./discordDebounce.ts";
import type { ChannelAdapter, SendPayload, SendResult } from "./types.ts";

export function createDiscordClient() {
  return new Client({
    intents: [GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.Guilds],
    partials: [Partials.Channel, Partials.Message],
    rest: { retries: 0, rejectOnRateLimit: () => true },
  });
}

export function discordListener(client: Client, token: string, ingest: Ingest, quietMs?: number, maxWaitMs?: number) {
  const buffer = discordDebounce(ingest, quietMs, maxWaitMs);
  function receive(message: Message) {
    if (message.guildId != null || message.guild != null || message.author?.bot) return;
    const sender = message.author?.id ?? ("recipientId" in message.channel ? message.channel.recipientId : null);
    if (!sender) {
      console.warn("Discord DM missing sender", message.id);
      return;
    }
    // Start the quiet window on arrival, even if REST hydration outlasts it.
    const content = message.partial || !message.content?.trim()
      ? message.fetch().then(full => {
          if (full.author.bot || full.author.id !== sender || full.guildId != null) return;
          return { content: full.content, inReplyTo: full.reference?.messageId ?? message.reference?.messageId };
        }).catch(() => {
          console.warn("Discord DM fetch failed", message.id);
          return undefined;
        })
      : { content: message.content, inReplyTo: message.reference?.messageId };
    buffer.receive({ id: message.id, guild: null, author: { id: sender, bot: false }, content });
  }
  const report = () => console.error("Discord gateway error.");
  return {
    get connected() { return client.isReady(); },
    async start() {
      client.on(Events.Error, report);
      client.on(Events.MessageCreate, receive);
      await client.login(token);
    },
    async stop() {
      client.off(Events.MessageCreate, receive);
      try {
        await buffer.drain();
      } finally {
        await client.destroy();
        client.off(Events.Error, report);
      }
    },
  };
}

interface DiscordUsers {
  fetch(id: string): Promise<{ send(body: string): Promise<{ id: string }> }>;
}

export class DiscordChannelAdapter implements ChannelAdapter {
  readonly channel = "discord";
  private readonly client: { users: DiscordUsers; isReady?(): boolean };

  constructor(client: { users: DiscordUsers; isReady?(): boolean }) {
    this.client = client;
  }

  isConfigured() { return true; }

  async send({ recipient, body }: SendPayload): Promise<SendResult> {
    const id = recipient.trim();
    if (!id) return { ok: false, code: "MISSING_CONTACT", retryable: false, message: "Missing Discord ID." };
    const invalid = { ok: false, code: "INVALID_RECIPIENT", retryable: false, message: "Invalid Discord ID." } as const;
    if (!isDiscordId(id)) return invalid;
    if (this.client.isReady?.() === false) {
      return { ok: false, code: "NETWORK_ERROR", retryable: true, message: "Discord gateway is not ready." };
    }
    let fetching = true;
    try {
      const user = await this.client.users.fetch(id);
      fetching = false;
      const sent = await user.send(body);
      return { ok: true, providerMessageId: sent.id };
    } catch (error) {
      const { status, code: outerCode, rawError, name, cause } = error as {
        rawError?: { code?: number | string }; status?: number; code?: number | string; name?: string; cause?: { code?: string };
      };
      const code = Number(outerCode) === 50007 ? outerCode : rawError?.code ?? outerCode;
      const diagnostic = (message: string) =>
        message + " (HTTP " + (status ?? "unknown") + ", code " + (code ?? "unknown") + ")";
      const httpStatus = status ?? Number(code);
      if (Number(code) === 50007) {
        return { ok: false, code: "CLOSED_DM", retryable: false, message: diagnostic("Discord DMs are closed or the user shares no mutual server with the bot.") };
      }
      if (Number(code) === 10013 || (fetching && (status === 400 || status === 404 || Number(code) === 50035))) return { ...invalid, message: diagnostic(invalid.message) };
      if (httpStatus === 429 || name?.startsWith("RateLimitError")) {
        return { ok: false, code: "RATE_LIMITED", retryable: true, message: diagnostic("Discord rate limited.") };
      }
      if (httpStatus >= 500 && httpStatus < 600) {
        return { ok: false, code: "PROVIDER_5XX", retryable: true, message: diagnostic("Discord server error.") };
      }
      if (status === 401 || status === 403 || code === "TokenInvalid" || code === "TokenMissing") {
        return { ok: false, code: "CHANNEL_UNCONFIGURED", retryable: false, message: diagnostic("Check Discord credentials.") };
      }
      if (status === 408 || name === "AbortError" || name === "TimeoutError" ||
          /^(E(CONN|HOST|NET|AI_|NOTFOUND|TIMEDOUT|PIPE)|UND_ERR_|ABORT_ERR)/.test(String(code ?? cause?.code))) {
        return { ok: false, code: "NETWORK_ERROR", retryable: true, message: diagnostic("Discord connection failed.") };
      }
      throw new Error("Unknown Discord delivery outcome.");
    }
  }
}
