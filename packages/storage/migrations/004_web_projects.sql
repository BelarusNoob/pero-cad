CREATE TABLE web_sessions (
  token_hash text PRIMARY KEY,
  owner_key text NOT NULL,
  invite_hash text,
  expires_at timestamptz NOT NULL
);

CREATE INDEX web_sessions_expiry ON web_sessions (expires_at);

CREATE TABLE web_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  name text NOT NULL,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX web_projects_by_owner ON web_projects (owner_key, updated_at DESC);
CREATE UNIQUE INDEX web_one_demo_per_owner ON web_projects (owner_key) WHERE is_demo;

CREATE TABLE web_turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES web_projects(id) ON DELETE CASCADE,
  position bigint GENERATED ALWAYS AS IDENTITY,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  request jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'ready', 'clarify', 'failed')),
  reply_text text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  UNIQUE (project_id, request_key),
  UNIQUE (project_id, id),
  CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((status IN ('ready', 'clarify', 'failed')) = (completed_at IS NOT NULL))
);

CREATE INDEX web_turns_by_project ON web_turns (project_id, position);
CREATE INDEX web_turns_pending ON web_turns (position) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX web_one_turn_per_project
  ON web_turns (project_id) WHERE status IN ('queued', 'running');

CREATE TABLE web_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id uuid NOT NULL REFERENCES web_turns(id) ON DELETE CASCADE,
  position int NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 8388608),
  UNIQUE (turn_id, position)
);

CREATE TABLE web_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  turn_id uuid NOT NULL UNIQUE,
  number int NOT NULL CHECK (number > 0),
  spec jsonb NOT NULL,
  scene jsonb NOT NULL,
  estimate jsonb NOT NULL,
  glb bytea NOT NULL CHECK (octet_length(glb) > 0),
  b3d bytea NOT NULL CHECK (octet_length(b3d) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, number),
  FOREIGN KEY (project_id, turn_id) REFERENCES web_turns(project_id, id) ON DELETE CASCADE
);
