CREATE TABLE cad_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  kind text NOT NULL DEFAULT 'import' CHECK (kind = 'import'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, owner_key)
);

CREATE INDEX cad_projects_by_owner ON cad_projects (owner_key, updated_at DESC, id);

CREATE TABLE cad_import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  position bigint GENERATED ALWAYS AS IDENTITY,
  project_id uuid NOT NULL,
  owner_key text NOT NULL,
  base_revision_id uuid,
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  source_name text NOT NULL CHECK (char_length(source_name) BETWEEN 1 AND 255),
  source_format text NOT NULL CHECK (source_format IN ('b3d', 'skp')),
  source bytea CHECK (octet_length(source) BETWEEN 1 AND 33554432),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed')),
  error text CHECK (char_length(error) BETWEEN 1 AND 1000),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  UNIQUE (owner_key, request_key),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE,
  CHECK ((status = 'running') = (lease_token IS NOT NULL)),
  CHECK ((status = 'running') = (lease_until IS NOT NULL)),
  CHECK ((status IN ('ready', 'failed')) = (completed_at IS NOT NULL)),
  CHECK ((status = 'failed') = (error IS NOT NULL)),
  CHECK ((status = 'failed') = (source IS NULL))
);

CREATE INDEX cad_import_jobs_project_latest ON cad_import_jobs (project_id, position DESC);
CREATE INDEX cad_import_jobs_pending ON cad_import_jobs (position) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX cad_one_active_import_per_project
  ON cad_import_jobs (project_id) WHERE status IN ('queued', 'running');

CREATE TABLE cad_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  import_job_id uuid NOT NULL UNIQUE,
  number int NOT NULL CHECK (number > 0),
  scene jsonb NOT NULL CHECK (jsonb_typeof(scene) = 'object'),
  glb bytea NOT NULL CHECK (octet_length(glb) > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id, number),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, import_job_id) REFERENCES cad_import_jobs(project_id, id) ON DELETE CASCADE
);

ALTER TABLE cad_import_jobs ADD FOREIGN KEY (project_id, base_revision_id)
  REFERENCES cad_revisions(project_id, id);
