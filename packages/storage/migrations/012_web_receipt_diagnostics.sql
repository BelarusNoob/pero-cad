ALTER TABLE web_model_receipts
  ADD COLUMN reasoning_effort text CHECK (
    reasoning_effort IS NULL OR (provider_id = 'opencode-go' AND reasoning_effort IN ('max', 'high', 'low'))
  ),
  ADD COLUMN attempted_operation text,
  ADD COLUMN rejection_kind text,
  ADD COLUMN schema_path text,
  ADD CONSTRAINT web_receipt_rejection_diagnostic CHECK (
    (attempted_operation IS NULL AND rejection_kind IS NULL AND schema_path IS NULL) OR (
      status = 'failed' AND error_code IS NOT DISTINCT FROM 'MODEL_INVALID' AND operation IS NULL
      AND attempted_operation IS NOT NULL AND attempted_operation ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'
      AND rejection_kind IS NOT NULL AND rejection_kind IN (
        'invalid-json', 'invalid-field', 'count-mismatch', 'unmatched-source', 'invalid-observation'
      )
      AND (schema_path IS NULL OR (length(schema_path) <= 150
        AND schema_path ~ '^[A-Za-z_][A-Za-z0-9_]{0,39}([.]([A-Za-z_][A-Za-z0-9_]{0,39}|[0-9]{1,4})){0,15}$'))
    )
  );
