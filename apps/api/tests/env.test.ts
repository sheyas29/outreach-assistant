import { expect, it, vi } from "vitest";

it("trims integration credentials and addresses before configuring providers", async () => {
  const values = {
    BREVO_API_KEY: "brevo", BREVO_SENDER_EMAIL: "sender@example.org",
    DISCORD_BOT_TOKEN: "discord", GEMINI_API_KEY: "gemini",
    GMAIL_USER: "gmail@example.org", GMAIL_APP_PASSWORD: "password",
  };
  try {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/outreach");
    for (const [key, value] of Object.entries(values)) vi.stubEnv(key, `  ${value}\r\n`);
    const { env } = await import("../src/env.ts");
    expect(env).toMatchObject(values);
  } finally {
    vi.unstubAllEnvs();
  }
});
