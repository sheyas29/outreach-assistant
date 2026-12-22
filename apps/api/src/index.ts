import { app, gemini, runtime } from "./app.ts";
import { classifyInboundReply } from "./ai/gemini.ts";
import { createDiscordClient, DiscordChannelAdapter, discordListener } from "./channels/discord.ts";
import { createSmtp, EmailChannelAdapter } from "./channels/email.ts";
import { ImapEmailPoller, outreachFilter } from "./channels/emailPoller.ts";
import { ChannelRegistry } from "./channels/registry.ts";
import { processInboundMessage, type Ingest } from "./engine/inbound.ts";
import { closePool, pool } from "./db/pool.ts";
import { brevo, env, senderEmail } from "./env.ts";
import { createScheduler } from "./engine/scheduler.ts";

const registry = new ChannelRegistry();
const ingest: Ingest = event => processInboundMessage(event, input => classifyInboundReply(input, gemini));
const discord = env.DISCORD_BOT_TOKEN ? createDiscordClient() : undefined;
const listener = discord && env.DISCORD_BOT_TOKEN
  ? discordListener(discord, env.DISCORD_BOT_TOKEN, ingest, env.DISCORD_DEBOUNCE_MS, env.DISCORD_MAX_WAIT_MS)
  : undefined;
if (discord) registry.register(new DiscordChannelAdapter(discord));

const gmail = env.GMAIL_USER && env.GMAIL_APP_PASSWORD
  ? { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD } : undefined;
const poller = gmail ? new ImapEmailPoller(gmail, ingest, outreachFilter(pool), env.EMAIL_POLL_MS) : undefined;
if (brevo && senderEmail) registry.register(new EmailChannelAdapter(senderEmail, brevo));
else if (brevo) console.error("Set BREVO_SENDER_EMAIL or GMAIL_USER to enable Brevo.");
else if (gmail) registry.register(new EmailChannelAdapter(gmail.user, createSmtp(gmail)));

const scheduler = createScheduler({ registry });
runtime.discord = listener;
runtime.email = poller;
runtime.scheduler = scheduler;
const server = app.listen(env.PORT, "0.0.0.0", () => {
  console.log("API listening on port", env.PORT);
  if (listener) console.log("Discord DM quiet window (ms)", env.DISCORD_DEBOUNCE_MS, "max wait (ms)", env.DISCORD_MAX_WAIT_MS);
  void listener?.start().catch(() => console.error("Discord login failed. Check bot token and gateway intents."));
  poller?.start();
  scheduler.start();
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const drained = Promise.allSettled([
    scheduler.stop().finally(() => listener?.stop()), poller?.stop(),
  ]);
  server.close(async () => {
    for (const result of await drained) {
      if (result.status === "rejected") console.error("Integration shutdown failed.");
    }
    await closePool();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
