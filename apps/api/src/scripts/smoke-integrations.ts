import { parseArgs } from "node:util";
import { createGemini, generateWorkflowFromPrompt } from "../ai/gemini.ts";
import { createDiscordClient } from "../channels/discord.ts";
import { createSmtp } from "../channels/email.ts";
import { createImap, withInbox } from "../channels/emailPoller.ts";
import { brevo, env, integrations, senderEmail } from "../env.ts";

const { values } = parseArgs({
  options: { live: { type: "boolean" }, "discord-user": { type: "string" } },
});
console.log("Configured integrations", integrations);
if (!values.live) {
  console.log("Add --live for network checks and --discord-user <id> for a Discord lookup. No messages are sent.");
  process.exit(0);
}

async function check(label: string, run: () => Promise<unknown>) {
  try {
    await run();
    console.log(label, "OK");
  } catch {
    console.error(label, "FAILED");
    process.exitCode = 1;
  }
}

const ai = createGemini(env.GEMINI_API_KEY, env.GEMINI_MODEL);
if (ai) {
  await check(`Gemini (${ai.model})`, () => generateWorkflowFromPrompt({
    prompt: "Invite a streamer to a call by Discord with email fallback. End on reply or after one day.",
  }, ai));
}

const user = values["discord-user"];
if (env.DISCORD_BOT_TOKEN && user) {
  const client = createDiscordClient();
  client.rest.setToken(env.DISCORD_BOT_TOKEN);
  await check("Discord user lookup", () => client.users.fetch(user));
  await client.destroy();
} else if (env.DISCORD_BOT_TOKEN) {
  console.log("Discord lookup skipped. Supply --discord-user <id>.");
}

if (brevo) {
  const { apiKey } = brevo;
  await check("Brevo account", async () => {
    const response = await fetch("https://api.brevo.com/v3/account", {
      headers: { "api-key": apiKey }, signal: AbortSignal.timeout(15000), redirect: "error",
    });
    if (!response.ok || !senderEmail) throw new Error("Check Brevo credentials and sender.");
  });
}

if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD) {
  const auth = { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD };
  if (!brevo) await check("Gmail SMTP", () => createSmtp(auth).verify());
  await check("Gmail IMAP", () => withInbox(createImap(auth)));
}
