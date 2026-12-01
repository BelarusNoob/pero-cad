CREATE TABLE cad_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX cad_active_review_per_project ON cad_reviews (project_id) WHERE revoked_at IS NULL;
CREATE INDEX cad_reviews_revision ON cad_reviews (project_id, revision_id);
