import { randomUUID } from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { z } from "zod";
import type { ChannelAdapter, SendPayload, SendResult } from "./types.ts";

export interface GmailAuth { user: string; pass: string }

export function createSmtp(auth: GmailAuth) {
  return nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true, auth,
    connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 30000,
  });
}

export function normalizeMessageId(value?: string) {
  const id = value?.trim().replace(/^<([^<>]+)>$/, "$1");
  return id && !/[\s<>]/.test(id) ? `<${id}>` : undefined;
}

interface Smtp {
  sendMail(options: SendMailOptions): Promise<{ messageId: string }>;
}

interface Brevo { apiKey: string; name: string; replyTo?: string }

async function sendBrevo(config: Brevo, from: string, to: string, subject: string, textContent: string,
  inReplyTo: string | undefined, references: Set<string>): Promise<SendResult> {
  let response: Response;
  try {
    response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "api-key": config.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        sender: { email: from, name: config.name }, to: [{ email: to }],
        replyTo: config.replyTo ? { email: config.replyTo } : undefined,
        subject, textContent,
        headers: references.size ? { "In-Reply-To": inReplyTo, References: [...references].join(" ") } : undefined,
      }),
    });
  } catch {
    return { ok: false, code: "NETWORK_ERROR", retryable: true, message: "Brevo connection failed." };
  }
  const { status } = response;
  let message = `Brevo returned HTTP ${status}.`;
  if (!response.ok) {
    const error = z.object({ code: z.string().optional(), message: z.string().optional() })
      .safeParse(await response.json().catch(() => null));
    if (error.success) {
      const detail = [error.data.code, error.data.message].filter(Boolean).join(": ")
        .replaceAll(config.apiKey, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 240);
      if (detail) message += " " + detail;
    }
  }
  if (status === 401 || status === 403) {
    return { ok: false, code: "CHANNEL_UNCONFIGURED", retryable: false, message: "Check Brevo credentials. " + message };
  }
  if (status === 429) return { ok: false, code: "RATE_LIMITED", retryable: true, message };
  if (status === 408) return { ok: false, code: "NETWORK_ERROR", retryable: true, message };
  if (status >= 500) return { ok: false, code: "PROVIDER_5XX", retryable: true, message };
  if (!response.ok) return { ok: false, code: "INVALID_RECIPIENT", retryable: false, message };

  // A successful response may already have delivered mail. Never invent an ID or retry blindly.
  const result = z.object({ messageId: z.string() }).safeParse(await response.json().catch(() => null));
  const emailMessageId = result.success && normalizeMessageId(result.data.messageId);
  if (!result.success || !emailMessageId) throw new Error("Brevo returned no usable Message-ID.");
  return { ok: true, providerMessageId: result.data.messageId, emailMessageId };
}

export class EmailChannelAdapter implements ChannelAdapter {
  readonly channel = "email";
  private readonly from: string;
  private readonly transport: Smtp | Brevo;

  constructor(from: string, transport: Smtp | Brevo) {
    this.from = from;
    this.transport = transport;
  }

  isConfigured() {
    return Boolean(this.from && ("sendMail" in this.transport || this.transport.apiKey));
  }

  async send(payload: SendPayload): Promise<SendResult> {
    const to = payload.recipient.trim();
    if (!to) return { ok: false, code: "MISSING_CONTACT", retryable: false, message: "Missing email address." };
    const invalid = { ok: false, code: "INVALID_RECIPIENT", retryable: false, message: "Invalid or rejected address." } as const;
    if (!z.email().safeParse(to).success) return invalid;
    const inReplyTo = normalizeMessageId(payload.inReplyTo);
    const references = new Set(payload.references?.map(normalizeMessageId).filter(id => id !== undefined));
    if (inReplyTo) references.add(inReplyTo);
    const subject = inReplyTo ? "Re: Collaboration" : "Collaboration";
    if ("apiKey" in this.transport) {
      return sendBrevo(this.transport, this.from, to, subject, payload.body, inReplyTo, references);
    }
    const messageId = `<outreach-${randomUUID()}@${this.from.split("@")[1]}>`;
    try {
      const info = await this.transport.sendMail({
        from: this.from, to, text: payload.body, subject,
        messageId, inReplyTo, references: references.size ? [...references] : undefined,
      });
      return { ok: true, providerMessageId: info.messageId, emailMessageId: normalizeMessageId(info.messageId) ?? messageId };
    } catch (error) {
      const { responseCode, code, command } = error as { responseCode?: number; code?: string; command?: string };
      if (responseCode && responseCode >= 400 && responseCode < 500) {
        return { ok: false, code: "NETWORK_ERROR", retryable: true, message: `Temporary SMTP failure (${responseCode}).` };
      }
      if (code === "EAUTH" || command?.startsWith("AUTH") || responseCode === 535) {
        return { ok: false, code: "CHANNEL_UNCONFIGURED", retryable: false, message: "Check Gmail credentials." };
      }
      if (code === "EENVELOPE" || (responseCode && responseCode >= 500 && responseCode < 600 &&
          (command === "RCPT TO" || [550, 551, 553].includes(responseCode)))) return invalid;
      if (/^(E(CONN|HOST|NET|AI_|NOTFOUND|TIMEDOUT|PIPE|SOCKET|DNS|TIMEOUT))/.test(String(code))) {
        return { ok: false, code: "NETWORK_ERROR", retryable: true, message: "SMTP connection failed." };
      }
      throw new Error("Unknown SMTP delivery outcome.");
    }
  }
}
