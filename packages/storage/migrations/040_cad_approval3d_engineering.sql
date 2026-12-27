-- Решения сотрудника хранятся отдельно от клиентской сцены и исходных данных ИИ.
CREATE TABLE cad_approval3d_engineering (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL REFERENCES cad_approval3d_revisions ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  owner_key text NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  decision jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (revision_id, number),
  UNIQUE (owner_key, request_key)
);
