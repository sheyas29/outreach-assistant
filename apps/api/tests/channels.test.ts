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
    const close = vi.fn();
    const client = {
      connect: vi.fn().mockRejectedValue(new Error("connection failed")), mailboxOpen: vi.fn(),
      search: vi.fn(), fetchOne: vi.fn(), messageFlagsAdd: vi.fn(),
      logout: vi.fn().mockRejectedValue(new Error("offline")), close,
    };
    await expect(withInbox(client)).rejects.toThrow("connection failed");
    expect(close).toHaveBeenCalledOnce();
    expect(client.mailboxOpen).not.toHaveBeenCalled();
  });

  it("serializes polls, skips self mail and leaves failed ingestion unseen for the next client", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ingest = vi.fn().mockRejectedValueOnce(new Error("DB unavailable")).mockResolvedValueOnce({});
    const client = vi.fn(() => ({
      connect: vi.fn().mockResolvedValue(undefined), mailboxOpen: vi.fn().mockResolvedValue(undefined),
      search: vi.fn().mockResolvedValue([1, 2]),
      fetchOne: vi.fn(async (uid: number) => ({ source: uid === 1 ? Buffer.from("From: ME@example.org\r\n\r\nSelf") : source })),
      messageFlagsAdd: vi.fn().mockResolvedValue(true), logout: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
    }));
    const poller = new ImapEmailPoller(auth, ingest, 15000, client);
    poller.start();
    expect(poller.active).toBe(true);
    await Promise.all([poller.poll(), poller.poll()]);
    expect(client).toHaveBeenCalledOnce();
    expect(client.mock.results[0]!.value.messageFlagsAdd).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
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
