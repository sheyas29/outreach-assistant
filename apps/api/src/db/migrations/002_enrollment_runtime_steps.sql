CREATE TABLE enrollment_runtime_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES enrollments,
  origin_step_id text NOT NULL,
  source text NOT NULL DEFAULT 'operator_continue' CHECK (source = 'operator_continue'),
  type text NOT NULL CHECK (type IN ('human_reply', 'wait_recheck')),
  mode text CHECK (mode IN ('review_reminder', 'send_followup')),
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'executing', 'completed', 'cancelled', 'failed')),
  channel text CHECK (channel IN ('discord', 'email')),
  fallback_channel text CHECK (fallback_channel IN ('discord', 'email') AND fallback_channel <> channel),
  body text,
  delay_seconds integer NOT NULL CHECK (delay_seconds BETWEEN 0 AND 2592000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scheduled_at timestamptz NOT NULL,
  executed_at timestamptz,
  cancelled_reason text,
  CHECK ((type = 'human_reply' AND mode IS NULL AND delay_seconds = 0) OR
         (type = 'wait_recheck' AND mode IS NOT NULL AND delay_seconds > 0)),
  CHECK (CASE WHEN mode = 'review_reminder' THEN body IS NULL AND channel IS NULL AND fallback_channel IS NULL
              ELSE channel IS NOT NULL AND body IS NOT NULL AND btrim(body) <> '' END)
);

CREATE INDEX runtime_history ON enrollment_runtime_steps (enrollment_id, created_at, id);
CREATE UNIQUE INDEX runtime_pending ON enrollment_runtime_steps (enrollment_id, type)
  WHERE status IN ('scheduled', 'executing');
CREATE INDEX enrollment_decisions ON activity_logs (enrollment_id, created_at DESC, id DESC);
