CREATE TABLE cad_resumable_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
  source_name text NOT NULL CHECK (char_length(source_name) BETWEEN 1 AND 255),
  source_format text NOT NULL CHECK (source_format IN ('b3d','skp')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 262144000),
  project_id uuid,
  base_revision_id uuid,
  received_bytes integer NOT NULL DEFAULT 0,
  chunks jsonb NOT NULL DEFAULT '[]'::jsonb,
  expires_at timestamptz NOT NULL,
  spool_removed boolean NOT NULL DEFAULT false,
  completed_project_id uuid,
  source_sha256 text CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  request_hash text CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (owner_key, request_key),
  FOREIGN KEY (project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE,
  FOREIGN KEY (project_id, base_revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (completed_project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE,
  CHECK (project_id IS NOT NULL OR base_revision_id IS NULL),
  CHECK (received_bytes BETWEEN 0 AND size AND (received_bytes = size OR received_bytes % 4194304 = 0)),
  CHECK (jsonb_typeof(chunks) = 'array' AND jsonb_array_length(chunks) = (received_bytes + 4194303) / 4194304),
  CHECK (
    (completed_project_id IS NULL AND source_sha256 IS NULL AND request_hash IS NULL)
    OR (completed_project_id IS NOT NULL AND source_sha256 IS NOT NULL AND request_hash IS NOT NULL
        AND received_bytes = size)
  )
);

CREATE INDEX cad_resumable_uploads_cleanup
  ON cad_resumable_uploads (expires_at, id) WHERE NOT spool_removed;
CREATE INDEX cad_resumable_uploads_project ON cad_resumable_uploads (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX cad_resumable_uploads_completed_project
  ON cad_resumable_uploads (completed_project_id) WHERE completed_project_id IS NOT NULL;
