ALTER TABLE cad_projects
  DROP CONSTRAINT cad_projects_kind_check,
  ADD CONSTRAINT cad_projects_kind_check CHECK (kind IN ('import', 'planner')),
  ADD CONSTRAINT cad_projects_id_kind_key UNIQUE (id, kind);

ALTER TABLE cad_revisions
  ALTER COLUMN import_job_id DROP NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'import',
  ADD COLUMN planner_snapshot jsonb,
  ADD CONSTRAINT cad_revisions_project_kind_fk
    FOREIGN KEY (project_id, kind) REFERENCES cad_projects(id, kind) ON DELETE CASCADE,
  ADD CONSTRAINT cad_revisions_origin_check CHECK (
    (kind = 'import' AND import_job_id IS NOT NULL AND planner_snapshot IS NULL)
    OR (kind = 'planner' AND import_job_id IS NULL AND planner_snapshot IS NOT NULL
        AND jsonb_typeof(planner_snapshot) = 'object')
  );

-- Старый сервер при откате тоже может публиковать только импортированные модели.
ALTER TABLE cad_reviews
  ADD COLUMN project_kind text NOT NULL DEFAULT 'import',
  ADD CONSTRAINT cad_reviews_project_kind_check CHECK (project_kind = 'import'),
  ADD CONSTRAINT cad_reviews_project_kind_fk
    FOREIGN KEY (project_id, project_kind) REFERENCES cad_projects(id, kind) ON DELETE CASCADE;

CREATE TABLE cad_planner_requests (
  owner_key text NOT NULL,
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  project_id uuid NOT NULL,
  PRIMARY KEY (owner_key, request_key),
  FOREIGN KEY (project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE
);
