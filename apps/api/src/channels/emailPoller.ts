import type { Pool } from "pg";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { Ingest, InboundMessage } from "../engine/inbound.ts";
import { normalizeMessageId, type GmailAuth } from "./email.ts";

export function createImap(auth: GmailAuth) {
  const client = new ImapFlow({
    host: "imap.gmail.com", port: 993, secure: true, auth, logger: false,
    connectionTimeout: 15000, socketTimeout: 30000,
  });
  client.on("error", () => console.error("Gmail IMAP connection error."));
  return client;
}

interface Inbox {
  connect(): Promise<unknown>;
  mailboxOpen(path: string): Promise<unknown>;
  search(query: { seen: false }, options: { uid: true }): Promise<number[] | false | undefined>;
  fetchOne(uid: number, query: { source: true }, options: { uid: true }): Promise<{ source?: Buffer } | false>;
  messageFlagsAdd(uid: number, flags: string[], options: { uid: true }): Promise<boolean>;
  logout(): Promise<void>;
  close(): void;
}

export async function withInbox(client: Inbox, work?: (client: Inbox) => Promise<void>) {
  try {
    await client.connect();
    await client.mailboxOpen("INBOX");
    await work?.(client);
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export async function parseReply(source: Buffer, uid: number, self: string): Promise<InboundMessage | undefined> {
  const mail = await simpleParser(source);
  const sender = mail.from?.value[0]?.address?.trim().toLowerCase();
  if (!sender || sender === self.toLowerCase()) return;
  const id = normalizeMessageId(mail.messageId);
  const references = [mail.references ?? []].flat().map(normalizeMessageId).filter(id => id !== undefined);
  const body = (mail.text ?? "").replace(/\r\n/g, "\n")
    .split(/^\s*(?:On .{1,500}(?:\n.{0,500})? wrote:|-----Original Message-----)\s*$/im)[0]!
    .split("\n").filter(line => !/^\s*>/.test(line)).join("\n").trim();
  return {
    channel: "email", sender, body, providerEventId: id ?? `imap-uid:${uid}`,
    providerMessageId: id, emailMessageId: id, inReplyTo: normalizeMessageId(mail.inReplyTo), references,
  };
}

export function outreachFilter(pool: Pool) {
  return async (event: InboundMessage) => {
    const thread = [event.inReplyTo, ...(event.references ?? [])].filter(Boolean);
    const result = await pool.query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM streamers WHERE lower(trim(email)) = $1)
        OR EXISTS (SELECT 1 FROM messages WHERE channel = 'email' AND direction = 'outbound'
                   AND email_message_id = ANY($2::text[]))`,
      [event.sender, thread]);
    return result.rowCount === 1;
  };
}

export class ImapEmailPoller {
  private readonly createClient: () => Inbox;
  private readonly relevant: (event: InboundMessage) => Promise<boolean>;
  private readonly ingest: Ingest;
  private readonly user: string;
  private readonly intervalMs: number;
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private stopping = false;

  constructor(auth: GmailAuth, ingest: Ingest, relevant: (event: InboundMessage) => Promise<boolean>,
    intervalMs = 15000, createClient: () => Inbox = () => createImap(auth)) {
    this.user = auth.user;
    this.ingest = ingest;
    this.relevant = relevant;
    this.intervalMs = intervalMs;
    this.createClient = createClient;
  }

  get active() { return !!this.timer; }

  poll() {
    this.current ??= withInbox(this.createClient(), async client => {
      const uids = await client.search({ seen: false }, { uid: true });
      for (const uid of uids || []) {
        if (this.stopping) break;
        try {
          // Run commands separately. Issuing STORE inside an IMAP fetch iterator can deadlock.
          const mail = await client.fetchOne(uid, { source: true }, { uid: true });
          if (!mail || !mail.source) continue;
          const event = await parseReply(mail.source, uid, this.user);
          if (!event || !(await this.relevant(event))) continue;
          await this.ingest(event);
          const marked = await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
          if (!marked) console.warn("Could not mark processed IMAP UID as seen", uid);
        } catch {
          console.error("IMAP processing failed for UID", uid);
        }
      }
    }).finally(() => { this.current = undefined; });
    return this.current;
  }

  start() {
    if (this.active) return;
    this.stopping = false;
    const run = () => {
      if (!this.current) void this.poll().catch(() => console.error("Gmail IMAP poll failed."));
    };
    this.timer = setInterval(run, this.intervalMs);
    run();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.current;
  }
}
