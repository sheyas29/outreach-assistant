import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordChannelAdapter, createDiscordClient, discordListener } from "../src/channels/discord.ts";
import { discordDebounce } from "../src/channels/discordDebounce.ts";
import { EmailChannelAdapter } from "../src/channels/email.ts";
import { ImapEmailPoller, parseReply, withInbox } from "../src/channels/emailPoller.ts";

const payload = { body: "Hello", idempotencyKey: "key", enrollmentId: "enrollment", recipient: "123" };
const dm = (id: string, sender = "123") => ({ id, author: { id: sender, bot: false }, guild: null, content: id });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Discord", () => {
  it("slides the quiet window, ignores bots and guilds, and drains a separate author on shutdown", async () => {
    vi.useFakeTimers();
    const client = createDiscordClient();
    vi.spyOn(client, "login").mockResolvedValue("token");
    const destroy = vi.spyOn(client, "destroy").mockResolvedValue();
    const ingest = vi.fn().mockResolvedValue({});
    const listener = discordListener(client, "token", ingest);
    await listener.start();
    const emit = (event: unknown) => client.emit("messageCreate", event as never);
    emit({ ...dm("bot"), author: { id: "bot", bot: true } });
    emit({ ...dm("guild"), guild: {} });
    emit(dm("one"));
    await vi.advanceTimersByTimeAsync(2000);
    emit(dm("two"));
    await vi.advanceTimersByTimeAsync(2000);
    emit(dm("three"));
    await vi.advanceTimersByTimeAsync(5999);
    expect(ingest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ingest).toHaveBeenCalledExactlyOnceWith({
      channel: "discord", sender: "123", providerEventId: "three", providerMessageId: "three", body: "one\ntwo\nthree",
    });
    emit(dm("pending", "456"));
    await listener.stop();
    emit(dm("late"));
    await vi.advanceTimersByTimeAsync(12000);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest).toHaveBeenLastCalledWith(expect.objectContaining({ sender: "456", body: "pending" }));
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("caps a continuously renewed burst at twelve seconds", async () => {
    vi.useFakeTimers();
    const ingest = vi.fn().mockResolvedValue({});
    const buffer = discordDebounce(ingest);
    buffer.receive(dm("a"));
    await vi.advanceTimersByTimeAsync(5000);
    buffer.receive(dm("b"));
    await vi.advanceTimersByTimeAsync(5000);
    buffer.receive(dm("c"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(ingest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ingest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "a\nb\nc" }));
  });

  it("validates the contact, fetches the user and returns the accepted DM ID", async () => {
    const send = vi.fn().mockResolvedValue({ id: "provider" });
    const fetch = vi.fn().mockResolvedValue({ send });
    const adapter = new DiscordChannelAdapter({ users: { fetch } });
    expect(await adapter.send({ ...payload, recipient: " " })).toMatchObject({ code: "MISSING_CONTACT", retryable: false });
    expect(await adapter.send({ ...payload, recipient: "oops" })).toMatchObject({ code: "INVALID_RECIPIENT" });
    expect(await adapter.send(payload)).toEqual({ ok: true, providerMessageId: "provider" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("123");
    expect(send).toHaveBeenCalledExactlyOnceWith("Hello");
  });

  it("defers delivery while the gateway connects and keeps unknown outcomes pending for review", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("unknown outcome"));
    const isReady = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const adapter = new DiscordChannelAdapter({ users: { fetch }, isReady });
    expect(await adapter.send(payload)).toMatchObject({ ok: false, retryable: true, code: "NETWORK_ERROR" });
    expect(fetch).not.toHaveBeenCalled();
    await expect(adapter.send(payload)).rejects.toThrow("Unknown Discord delivery outcome");
  });

  it.each([
    [{ status: 403, code: 50007 }],
    [{ status: 403, rawError: { code: "50007" } }],
  ])("preserves Discord diagnostics and prioritizes closed DMs for %j", async error => {
    const send = vi.fn().mockRejectedValue(error);
    const adapter = new DiscordChannelAdapter({ users: { fetch: async () => ({ send }) } });
    expect(await adapter.send(payload)).toMatchObject({
      ok: false, code: "CLOSED_DM", retryable: false, message: expect.stringMatching(/403.*50007/),
    });
  });

  it.each([
    [{ status: 403, code: 50001 }, "CHANNEL_UNCONFIGURED", false],
    [{ code: 50007 }, "CLOSED_DM", false],
    [{ code: 10013 }, "INVALID_RECIPIENT", false],
    [{ status: 429 }, "RATE_LIMITED", true],
    [{ name: "RateLimitError[/users]" }, "RATE_LIMITED", true],
    [{ status: 503 }, "PROVIDER_5XX", true],
    [{ code: "ECONNRESET" }, "NETWORK_ERROR", true],
  ] as const)("maps %j to %s", async (error, code, retryable) => {
    const adapter = new DiscordChannelAdapter({ users: { fetch: vi.fn().mockRejectedValue(error) } });
    expect(await adapter.send(payload)).toMatchObject({ ok: false, code, retryable });
  });
});

describe("Brevo", () => {
  const mail = { ...payload, recipient: "sky@example.org" };
  const config = { apiKey: "test", name: "Agency", replyTo: "me@example.org" };
  const adapter = new EmailChannelAdapter("sender@example.org", config);

  it("routes replies to Gmail and stores the provider's normalized Message-ID", async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ messageId: "sent@example.org" }, { status: 201 }));
    vi.stubGlobal("fetch", request);
    expect(adapter.isConfigured()).toBe(true);
    expect(await adapter.send({ ...mail, inReplyTo: "parent", references: ["root", "<parent>"] }))
      .toEqual({ ok: true, providerMessageId: "sent@example.org", emailMessageId: "<sent@example.org>" });
    expect(request).toHaveBeenCalledExactlyOnceWith("https://api.brevo.com/v3/smtp/email", expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "api-key": config.apiKey }),
    }));
    expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({
      sender: { email: "sender@example.org", name: config.name }, to: [{ email: mail.recipient }],
      replyTo: { email: config.replyTo }, subject: "Re: Collaboration", textContent: mail.body,
      headers: { "In-Reply-To": "<parent>", References: "<root> <parent>" },
    });
  });

  it("includes Brevo diagnostics without echoing credentials", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      code: "unauthorized", message: "Unauthorized IP\nfor key " + config.apiKey,
    }, { status: 401 })));
    expect(await adapter.send(mail)).toMatchObject({
      code: "CHANNEL_UNCONFIGURED",
      message: "Check Brevo credentials. Brevo returned HTTP 401. unauthorized: Unauthorized IP for key [redacted]",
    });
  });

  it("does not invent a thread ID for an ambiguous acceptance", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 201 })));
    await expect(adapter.send(mail)).rejects.toThrow("Message-ID");
  });

  it.each([
    [400, "INVALID_RECIPIENT", false], [422, "INVALID_RECIPIENT", false],
    [401, "CHANNEL_UNCONFIGURED", false], [403, "CHANNEL_UNCONFIGURED", false],
    [429, "RATE_LIMITED", true], [503, "PROVIDER_5XX", true], [0, "NETWORK_ERROR", true],
  ] as const)("maps HTTP %i or a network failure", async (status, code, retryable) => {
    vi.stubGlobal("fetch", status ? vi.fn().mockResolvedValue(new Response(null, { status }))
      : vi.fn().mockRejectedValue(new TypeError("offline")));
    expect(await adapter.send(mail)).toMatchObject({ ok: false, code, retryable });
  });
});

describe("Gmail", () => {
  const auth = { user: "me@example.org", pass: "test" };
  const mail = { ...payload, recipient: "sky@example.org" };
  const source = Buffer.from("From: Sky <SKY@example.org>\r\n\r\nHello\r\n> quote\r\nOn Tuesday,\r\nMe wrote:\r\nSTOP");
  it("sends a generated Message-ID and normalizes references without duplicating the parent", async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: "accepted@example.org" });
    const adapter = new EmailChannelAdapter(auth.user, { sendMail });
    expect(await adapter.send({ ...mail, recipient: "" })).toMatchObject({ code: "MISSING_CONTACT", retryable: false });
    expect(await adapter.send({ ...mail, inReplyTo: "parent", references: ["<root>", "<parent>"] }))
      .toEqual({ ok: true, providerMessageId: "accepted@example.org", emailMessageId: "<accepted@example.org>" });
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messageId: expect.stringMatching(/^<outreach-[\da-f-]{36}@example\.org>$/),
      inReplyTo: "<parent>", references: ["<root>", "<parent>"], text: "Hello", to: mail.recipient,
    }));
  });

  it.each([
    [{ responseCode: 550, command: "RCPT TO" }, "INVALID_RECIPIENT", false],
    [{ responseCode: 450, code: "EENVELOPE" }, "NETWORK_ERROR", true],
    [{ code: "ETIMEDOUT" }, "NETWORK_ERROR", true],
    [{ code: "EAUTH", responseCode: 535 }, "CHANNEL_UNCONFIGURED", false],
  ] as const)("maps SMTP %j to %s", async (error, code, retryable) => {
    const adapter = new EmailChannelAdapter(auth.user, { sendMail: vi.fn().mockRejectedValue(error) });
    expect(await adapter.send(mail)).toMatchObject({ ok: false, code, retryable });
  });

  it("removes wrapped quotes and uses UID when there is no Message-ID", async () => {
    expect(await parseReply(source, 20, auth.user)).toMatchObject({
      sender: mail.recipient, providerEventId: "imap-uid:20", body: "Hello",
    });
  });

  it("closes a failed IMAP connection when logout is unavailable", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const close = vi.fn();
    const client = {
      connect: vi.fn().mockRejectedValue(new Error("connection failed")), mailboxOpen: vi.fn(),
      search: vi.fn(), fetchAll: vi.fn(), fetchOne: vi.fn(), messageFlagsAdd: vi.fn(),
      logout: vi.fn().mockRejectedValue(new Error("offline")), close,
    };
    await expect(withInbox(client)).rejects.toThrow("connection failed");
    expect(close).toHaveBeenCalledOnce();
    expect(client.mailboxOpen).not.toHaveBeenCalled();
    expect(error.mock.calls).toEqual([["Gmail IMAP failed to", "connect"], ["Gmail IMAP logout failed."]]);
  });

  it("screens the newest reply first and scopes ignored UIDs to the mailbox validity", async () => {
    const thread = "<123@smtp-relay.mailin.fr>";
    const headers = Buffer.from([
      "From: Sky <SKY@example.org>", "References: " + thread, "In-Reply-To: " + thread, "", "",
    ].join("\r\n"));
    let unread = [...Array.from({ length: 273 }, (_, i) => i + 1), 3370];
    let uidValidity = 1n;
    const client = {
      connect: async () => {}, mailboxOpen: async () => ({ uidValidity }), search: async () => unread,
      fetchAll: vi.fn(async (uids: number[]) => [...uids].reverse().map(uid => ({
        uid, headers: uid === 3370 ? headers : Buffer.from("From: personal@example.org\r\n\r\n"),
      }))),
      fetchOne: vi.fn(async () => ({ source: Buffer.concat([headers, Buffer.from("Please unsubscribe me.")]) })),
      messageFlagsAdd: vi.fn().mockResolvedValue(true), logout: async () => {}, close() {},
    };
    const ingest = vi.fn();
    const relevant = vi.fn(async (event: { sender: string }) => event.sender === "sky@example.org");
    const poller = new ImapEmailPoller(auth, ingest, relevant, 15000, () => client);
    await poller.poll();
    expect(relevant.mock.calls[0]![0]).toMatchObject({ sender: "sky@example.org", inReplyTo: thread, references: [thread] });
    expect(ingest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "Please unsubscribe me." }));
    expect(client.fetchAll.mock.calls[0]![0]).toHaveLength(25);
    unread = [273, 3371];
    await poller.poll();
    expect(client.fetchAll.mock.calls[1]![0]).toEqual([3371]);
    uidValidity++;
    await poller.poll();
    expect(client.fetchAll.mock.calls[2]![0]).toEqual([3371, 273]);
    expect(client.fetchOne).toHaveBeenCalledExactlyOnceWith(3370, { source: true }, { uid: true });
    expect(client.messageFlagsAdd).toHaveBeenCalledExactlyOnceWith(3370, ["\\Seen"], { uid: true });
  });

  it("serializes polls, skips self mail and leaves failed ingestion unseen for the next client", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ingest = vi.fn().mockRejectedValueOnce(new Error("DB unavailable")).mockResolvedValueOnce({});
    const client = vi.fn(() => ({
      connect: vi.fn().mockResolvedValue(undefined), mailboxOpen: vi.fn().mockResolvedValue({ uidValidity: 1n }),
      search: vi.fn().mockResolvedValue([1, 2]),
      fetchAll: async () => [{ uid: 1, headers: Buffer.from("From: ME@example.org\r\n\r\n") }, { uid: 2, headers: source }],
      fetchOne: async () => ({ source }),
      messageFlagsAdd: vi.fn().mockResolvedValue(true), logout: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
    }));
    const poller = new ImapEmailPoller(auth, ingest, async () => true, 15000, client);
    poller.start();
    expect(poller.active).toBe(true);
    await Promise.all([poller.poll(), poller.poll()]);
    expect(client).toHaveBeenCalledOnce();
    expect(client.mock.results[0]!.value.messageFlagsAdd).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith("Gmail IMAP failed to", "ingest reply", "for UID", 2);
    await poller.poll();
    await poller.stop();
    expect(poller.active).toBe(false);
    expect(client).toHaveBeenCalledTimes(2);
    expect(ingest).toHaveBeenCalledTimes(2);
    for (const { value } of client.mock.results) {
      expect(value.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
      expect(value.logout).toHaveBeenCalledOnce();
    }
    expect(client.mock.results[1]!.value.messageFlagsAdd).toHaveBeenCalledExactlyOnceWith(2, ["\\Seen"], { uid: true });
  });
});
