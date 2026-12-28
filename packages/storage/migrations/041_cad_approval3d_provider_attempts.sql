-- Резерв переживает удаление незавершённого хода, проекта и смену суток.
-- Связь с ключом запроса только через отпечаток, без имени владельца и текста.
CREATE TABLE cad_approval3d_provider_attempts (
  turn_hash text NOT NULL CHECK (turn_hash ~ '^[0-9a-f]{64}$'),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 4),
  run_id uuid NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  profile_id text NOT NULL CHECK (profile_id IN (
    'openai:gpt-6.3-astra', 'openai:gpt-6.2-sol', 'openai:gpt-6.1-terra', 'openai:gpt-6-luna',
    'go:deepseek-v4.1-flash', 'go:glm-5.3-flash'
  )),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','failed','invalid','answered')),
  actual text CHECK (actual = profile_id),
  input_tokens bigint CHECK (input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  PRIMARY KEY (turn_hash, attempt),
  CHECK (
    (state IN ('reserved','failed') AND actual IS NULL AND input_tokens IS NULL AND output_tokens IS NULL)
    OR
    (state IN ('invalid','answered') AND actual IS NOT NULL AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL)
  )
);

CREATE INDEX cad_approval3d_openai_day ON cad_approval3d_provider_attempts (reserved_at)
  WHERE starts_with(profile_id, 'openai:');
