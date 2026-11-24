-- Миграция 001: схема BAZIS AI по ТЗ раздел 18.
-- Инварианты:
--  * (workspace_id, client_request_id) уникальны — дедупликация запросов;
--  * один активный мутирующий turn на document binding;
--  * (job_id, payload_hash) уникальны — неизменность выданного job;
--  * уникальная внешняя связка runtime/session.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  username text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','operator','viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, username)
);

CREATE TABLE workstations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workstation_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  token_digest text NOT NULL UNIQUE,        -- sha256(token); сам токен не хранится
  issued_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE agent_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  agent_instance_id text NOT NULL,          -- идемпотентность создания сессии
  document_binding uuid,                    -- активный документ БАЗИС (v6)
  capabilities jsonb NOT NULL DEFAULT '{}',
  last_seen timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workstation_id, agent_instance_id)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('proposed','applied-unverified','verified','needs-reconciliation')),
  spec jsonb NOT NULL,
  geometry_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, revision)
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','bot','system')),
  text text NOT NULL,
  images jsonb,
  client_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, client_request_id)
);

CREATE TABLE turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  message_id uuid REFERENCES messages(id),
  status text NOT NULL DEFAULT 'ACCEPTED',
  phase text NOT NULL DEFAULT 'ACCEPTED',
  generation bigint NOT NULL DEFAULT 1,
  provider_profile_revision bigint,
  deadline_at timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  cancel_generation bigint,
  result_text text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Один активный мутирующий turn на проект (не на документ: v5 не знает
-- document identity; v6 усилит до document binding).
CREATE UNIQUE INDEX one_active_turn_per_project
  ON turns (project_id)
  WHERE status NOT IN ('SUCCEEDED','FAILED','CANCELLED','NEEDS_INPUT','OUTCOME_UNKNOWN');

CREATE TABLE opencode_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  runtime_instance text NOT NULL,
  opencode_session_id text NOT NULL,
  turn_id uuid REFERENCES turns(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider_profile_revision bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (runtime_instance, opencode_session_id)
);

CREATE TABLE provider_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  profile jsonb NOT NULL,                   -- без секретов: secretRef вместо ключа
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE provider_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES provider_profiles(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_id, revision)
);

CREATE TABLE secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  ref text NOT NULL UNIQUE,                -- ссылка в конфигурации
  encrypted_value bytea NOT NULL,           -- AES-256-GCM под MASTER_KEY
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE catalog_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  catalog jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, revision)
);

CREATE TABLE asset_blobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sha256 text NOT NULL UNIQUE,
  kind text NOT NULL,                       -- fastener-db и т.п.
  size_bytes bigint NOT NULL,
  origin text,
  bazis_version text,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scene_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  document_binding uuid,
  coordinate_profile text,
  complete boolean NOT NULL,
  normalized_hash text NOT NULL,
  raw jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  input_revision bigint NOT NULL,
  plan jsonb NOT NULL,
  plan_hash text NOT NULL,
  diff_hash text NOT NULL,
  generation bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES plans(id),
  scope text NOT NULL,
  diff_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decision text CHECK (decision IN ('approved','rejected'))
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  agent_session_id uuid REFERENCES agent_sessions(id),
  method text NOT NULL,
  protocol int NOT NULL DEFAULT 5,
  payload jsonb NOT NULL,                  -- неизменяемый конверт
  payload_hash text NOT NULL,
  expected_scene_hash text,
  status text NOT NULL DEFAULT 'QUEUED',
  lease_owner text,
  lease_until timestamptz,
  generation bigint NOT NULL DEFAULT 1,
  delivered_at timestamptz,
  result_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, payload_hash)
);

CREATE INDEX jobs_pending ON jobs (status, created_at) WHERE status = 'QUEUED';

CREATE TABLE job_results (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  ok boolean NOT NULL,
  duplicate boolean NOT NULL DEFAULT false,
  outcome text,
  stats jsonb,
  error text,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  seq bigint NOT NULL,                     -- монотонный в рамках turn
  agent_session_id uuid REFERENCES agent_sessions(id),
  kind text NOT NULL,                      -- ui | job
  payload jsonb NOT NULL,
  ack_state text NOT NULL DEFAULT 'PENDING',  -- PENDING | DELIVERED
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (turn_id, seq)
);

CREATE TABLE provider_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  turn_id uuid REFERENCES turns(id) ON DELETE SET NULL,
  profile_revision bigint NOT NULL,
  model_id text NOT NULL,
  cost_status text NOT NULL CHECK (cost_status IN ('actual','estimated','unknown')),
  cost numeric,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  actor text,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
