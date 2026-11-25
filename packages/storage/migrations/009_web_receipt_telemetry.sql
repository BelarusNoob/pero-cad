ALTER TABLE web_model_receipts
  ADD COLUMN operation text,
  ADD COLUMN duration_ms integer CHECK (duration_ms >= 0),
  ADD COLUMN prompt_tokens integer CHECK (prompt_tokens >= 0),
  ADD COLUMN completion_tokens integer CHECK (completion_tokens >= 0),
  ADD COLUMN reasoning_tokens integer CHECK (reasoning_tokens >= 0),
  ADD COLUMN cached_tokens integer CHECK (cached_tokens >= 0),
  ADD CONSTRAINT web_receipt_operation_validated CHECK (
    operation IS NULL OR (operation ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' AND validation IS NOT DISTINCT FROM 'command-validated')
  ),
  ADD CONSTRAINT web_receipt_telemetry_terminal CHECK (
    status <> 'running' OR (operation IS NULL AND duration_ms IS NULL AND prompt_tokens IS NULL
      AND completion_tokens IS NULL AND reasoning_tokens IS NULL AND cached_tokens IS NULL)
  );
