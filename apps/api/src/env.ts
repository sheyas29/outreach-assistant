import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { z } from "zod";

const file = new URL("../../../.env", import.meta.url);
if (existsSync(file)) loadEnvFile(file);

const optional = z.string().trim().optional();
const schema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  WEB_ORIGIN: z.url({ protocol: /^https?$/ }).default("http://localhost:5173")
    .transform(value => new URL(value).origin),
  DISCORD_BOT_TOKEN: optional,
  GMAIL_USER: optional,
  GMAIL_APP_PASSWORD: optional,
  GEMINI_API_KEY: optional,
  GEMINI_MODEL: optional,
});

const result = schema.safeParse(process.env);
if (!result.success) {
  throw new Error("Missing or invalid environment variables: " +
    result.error.issues.map(issue => issue.path.join(".")).join(", "));
}
export const env = result.data;
export const integrations = {
  discord: Boolean(env.DISCORD_BOT_TOKEN),
  email: Boolean(env.GMAIL_USER && env.GMAIL_APP_PASSWORD),
  gemini: Boolean(env.GEMINI_API_KEY && env.GEMINI_MODEL),
};
