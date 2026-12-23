ALTER TABLE enrollments DROP CONSTRAINT enrollments_status_check,
  ADD CONSTRAINT enrollments_status_check CHECK (
    status IN ('active', 'waiting', 'awaiting_reply', 'completed', 'stopped', 'opted_out', 'failed')
  );
