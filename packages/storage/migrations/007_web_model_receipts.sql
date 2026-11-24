CREATE TABLE web_model_receipts (
  id uuid PRIMARY KEY,
  turn_id uuid NOT NULL REFERENCES web_turns(id) ON DELETE CASCADE,
  provider_id text NOT NULL CHECK (provider_id IN ('opencode-go', 'opencode')),
  model_id text NOT NULL CHECK (model_id ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$'),
  stage text CHECK (stage IN ('queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save')),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz CHECK (finished_at >= started_at),
  validation text CHECK (validation IN ('response-completed', 'command-validated')),
  error_code text CHECK (error_code IN ('PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT',
    'PROVIDER_UNAVAILABLE', 'PROVIDER_ERROR', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_CONTEXT_LIMIT',
    'PROVIDER_MODEL_MISMATCH', 'PROVIDER_INTERRUPTED', 'MODEL_INVALID', 'MODEL_UNAVAILABLE')),
  CHECK (
    (status = 'running' AND finished_at IS NULL AND validation IS NULL AND error_code IS NULL) OR
    (status = 'completed' AND finished_at IS NOT NULL AND validation IS NOT NULL AND error_code IS NULL) OR
    (status = 'failed' AND finished_at IS NOT NULL AND validation IS NULL AND error_code IS NOT NULL)
  )
);

CREATE INDEX web_model_receipts_turn ON web_model_receipts (turn_id, started_at, id);
CREATE INDEX web_model_receipts_finished ON web_model_receipts (status, finished_at DESC, id DESC)
  WHERE finished_at IS NOT NULL;
