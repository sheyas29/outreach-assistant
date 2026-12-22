import { threadKeys } from "./emailThread.ts";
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
  mailboxOpen(path: string): Promise<{ uidValidity: bigint }>;
  search(query: { seen: false }, options: { uid: true }): Promise<number[] | false | undefined>;
  fetchAll(uids: number[], query: { headers: string[] }, options: { uid: true }):
    Promise<{ uid: number; headers?: Buffer }[]>;
  fetchOne(uid: number, query: { source: true }, options: { uid: true }): Promise<{ source?: Buffer } | false>;
  messageFlagsAdd(uid: number, flags: string[], options: { uid: true }): Promise<boolean>;
  logout(): Promise<void>;
  close(): void;
}

export async function withInbox(client: Inbox, work?: (client: Inbox, validity: bigint) => Promise<void>) {
  let stage = "connect";
  try {
    await client.connect();
    stage = "open INBOX";
    const mailbox = await client.mailboxOpen("INBOX");
    stage = "search unread mail or fetch headers";
    await work?.(client, mailbox.uidValidity);
  } catch (error) {
    console.error("Gmail IMAP failed to", stage);
    throw error;
  } finally {
    try {
      await client.logout();
    } catch {
      console.error("Gmail IMAP logout failed.");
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
    const thread = threadKeys(event);
    const result = await pool.query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM streamers WHERE lower(btrim(email, ' <>')) = $1)
        OR EXISTS (SELECT 1 FROM messages WHERE channel = 'email' AND direction = 'outbound'
                   AND lower(btrim(email_message_id, ' <>')) = ANY($2::text[]))`,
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
  private validity?: bigint;
  private skipped = new Set<number>();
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
    this.current ??= withInbox(this.createClient(), async (client, validity) => {
      if (this.validity !== validity) {
        this.skipped.clear();
        this.validity = validity;
      }
      const unread = await client.search({ seen: false }, { uid: true });
      if (!unread) throw new Error("IMAP search returned no result");
      // Bound backfill so arrivals during this scan get a fresh search next tick.
      const batch = unread.filter(uid => !this.skipped.has(uid)).sort((a, b) => b - a).slice(0, 25);
      this.skipped = new Set(unread.filter(uid => this.skipped.has(uid)));
      if (!batch.length || this.stopping) return;

      // ImapFlow uses BODY.PEEK. Finish FETCH before issuing any STORE commands.
      const rows = await client.fetchAll(batch, {
        headers: ["From", "Message-ID", "In-Reply-To", "References"],
      }, { uid: true });
      const headers = new Map(rows.map(row => [row.uid, row.headers]));
      for (const uid of batch) {
        if (this.stopping) break;
        let stage = "read headers";
        try {
          const header = headers.get(uid);
          if (!header) throw new Error("Missing IMAP headers");
          const preview = await parseReply(header, uid, this.user);
          stage = "check outreach match";
          if (!preview || !(await this.relevant(preview))) {
            this.skipped.add(uid);
            continue;
          }
          stage = "fetch and parse reply";
          const mail = await client.fetchOne(uid, { source: true }, { uid: true });
          if (!mail || !mail.source) throw new Error("Missing IMAP source");
          const event = await parseReply(mail.source, uid, this.user);
          if (!event) continue;
          stage = "ingest reply";
          await this.ingest(event);
          stage = "mark seen";
          const marked = await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
          if (!marked) console.warn("Could not mark processed IMAP UID as seen", uid);
        } catch {
          console.error("Gmail IMAP failed to", stage, "for UID", uid);
        }
      }
    }).finally(() => { this.current = undefined; });
    return this.current;
  }

  start() {
    if (this.active) return;
    this.stopping = false;
    const run = () => {
      if (!this.current) void this.poll().catch(() => { /* Logged by withInbox. */ });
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
