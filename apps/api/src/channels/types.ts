export type PermanentCode =
  | "MISSING_CONTACT" | "CLOSED_DM" | "INVALID_RECIPIENT" | "CHANNEL_UNCONFIGURED";
export type TransientCode = "RATE_LIMITED" | "NETWORK_ERROR" | "PROVIDER_5XX";

export type SendResult =
  | { ok: true; providerMessageId: string; emailMessageId?: string }
  | { ok: false; code: PermanentCode; retryable: false; message: string }
  | { ok: false; code: TransientCode; retryable: true; message: string };

export interface SendPayload {
  recipient: string;
  body: string;
  idempotencyKey: string;
  enrollmentId: string;
  inReplyTo?: string;
  references?: string[];
}

export interface ChannelAdapter {
  readonly channel: string;
  isConfigured(): boolean;
  send(payload: SendPayload): Promise<SendResult>;
}
