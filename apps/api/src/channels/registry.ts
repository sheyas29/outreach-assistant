import type { ChannelAdapter, SendResult } from "./types.ts";

export function unconfigured(channel: string): SendResult {
  return {
    ok: false, code: "CHANNEL_UNCONFIGURED", retryable: false,
    message: `No configured delivery adapter for ${channel}.`,
  };
}

export class ChannelRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(adapters: ChannelAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: ChannelAdapter) {
    this.adapters.set(adapter.channel, adapter);
  }

  get(channel: string): ChannelAdapter {
    return this.adapters.get(channel) ?? {
      channel,
      isConfigured: () => false,
      send: async () => unconfigured(channel),
    };
  }
}
