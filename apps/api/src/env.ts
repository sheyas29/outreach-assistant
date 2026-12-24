import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { z } from "zod";

const file = new URL("../../../.env", import.meta.url);
if (existsSync(file)) loadEnvFile(file);

const trimmed = z.string().trim();
const optional = trimmed.optional();
const optionalEmail = trimmed.pipe(z.union([z.literal(""), z.email()])).optional();
const interval = z.coerce.number().int().positive().max(2_147_483_647);
const schema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SIGNUP_INVITE_CODE: optional,
  ALLOWED_ORIGINS: z.string().default(process.env.WEB_ORIGIN ?? "http://localhost:5173")
    .transform(value => value.split(",").map(origin => origin.trim()).filter(Boolean))
    .pipe(z.array(z.url({ protocol: /^https?$/ }).refine(url => !new URL(url).hostname.includes("*"))).min(1)),
  DISCORD_BOT_TOKEN: optional,
  DISCORD_DEBOUNCE_MS: interval.default(6000),
  DISCORD_MAX_WAIT_MS: interval.default(12000),
  BREVO_API_KEY: optional,
  BREVO_SENDER_EMAIL: optionalEmail,
  BREVO_SENDER_NAME: optional.transform(value => value || "Outreach Assistant"),
  GMAIL_USER: optionalEmail,
  GMAIL_APP_PASSWORD: optional,
  EMAIL_POLL_MS: interval.default(15000),
  GEMINI_API_KEY: optional,
  GEMINI_MODEL: optional.transform(value => value || "gemini-3.5-flash-lite"),
  GEMINI_FALLBACK_MODELS: optional.transform(value => value?.split(",").map(model => model.trim()).filter(Boolean)),
});

const result = schema.safeParse(process.env);
if (!result.success) {
  throw new Error("Missing or invalid environment variables: " +
    result.error.issues.map(issue => issue.path.join(".")).join(", "));
}
export const env = result.data;
export const brevo = env.BREVO_API_KEY ? {
  apiKey: env.BREVO_API_KEY, name: env.BREVO_SENDER_NAME, replyTo: env.GMAIL_USER,
} : undefined;
export const senderEmail = env.BREVO_SENDER_EMAIL || env.GMAIL_USER;
export const integrations = {
  discord: Boolean(env.DISCORD_BOT_TOKEN),
  email: Boolean(brevo ? senderEmail : env.GMAIL_USER && env.GMAIL_APP_PASSWORD),
  gemini: Boolean(env.GEMINI_API_KEY),
};
