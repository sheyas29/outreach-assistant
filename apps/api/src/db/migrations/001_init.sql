CREATE TABLE streamers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  discord_id text UNIQUE,
  email text,
  contact_preferences jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  goal text NOT NULL,
  workflow_json jsonb NOT NULL CHECK (jsonb_typeof(workflow_json) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaigns,
  streamer_id uuid NOT NULL REFERENCES streamers,
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'waiting', 'awaiting_reply', 'completed', 'opted_out', 'failed')
  ),
  next_action_at timestamptz,
  last_inbound_at timestamptz,
  current_node_id text,
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  context_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, streamer_id)
);

CREATE INDEX enrollments_due ON enrollments (next_action_at)
  WHERE status IN ('active', 'waiting', 'awaiting_reply');

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid REFERENCES enrollments,
  channel text NOT NULL CHECK (btrim(channel) <> ''),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  sender text,
  recipient text,
  body text NOT NULL,
  delivery_status text NOT NULL,
  idempotency_key text UNIQUE,
  provider_message_id text,
  provider_event_id text,
  email_message_id text,
  in_reply_to text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, provider_event_id),
  CHECK (direction = 'inbound' OR (
    enrollment_id IS NOT NULL AND idempotency_key IS NOT NULL AND btrim(idempotency_key) <> ''
  ))
);

CREATE INDEX messages_email_thread ON messages (email_message_id)
  WHERE email_message_id IS NOT NULL;

CREATE TABLE activity_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid REFERENCES enrollments,
  message_id uuid REFERENCES messages,
  event_type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
