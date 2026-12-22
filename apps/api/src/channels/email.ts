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

export class EmailChannelAdapter implements ChannelAdapter {
  readonly channel = "email";
  private readonly from: string;
  private readonly smtp: Smtp;

  constructor(from: string, smtp: Smtp) {
    this.from = from;
    this.smtp = smtp;
  }

  isConfigured() { return true; }

  async send(payload: SendPayload): Promise<SendResult> {
    const to = payload.recipient.trim();
    if (!to) return { ok: false, code: "MISSING_CONTACT", retryable: false, message: "Missing email address." };
    const invalid = { ok: false, code: "INVALID_RECIPIENT", retryable: false, message: "Invalid or rejected address." } as const;
    if (!z.email().safeParse(to).success) return invalid;
    const messageId = `<outreach-${randomUUID()}@${this.from.split("@")[1]}>`;
    const inReplyTo = normalizeMessageId(payload.inReplyTo);
    const references = new Set(payload.references?.map(normalizeMessageId).filter(id => id !== undefined));
    if (inReplyTo) references.add(inReplyTo);
    try {
      const info = await this.smtp.sendMail({
        from: this.from, to, text: payload.body, subject: inReplyTo ? "Re: Collaboration" : "Collaboration",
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
