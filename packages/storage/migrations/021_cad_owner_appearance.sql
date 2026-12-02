ALTER TABLE cad_revisions
  DROP CONSTRAINT cad_revisions_import_job_id_key,
  ADD COLUMN appearance_parent_revision_id uuid,
  ADD COLUMN appearance_parent_revision_number int,
  ADD CONSTRAINT cad_appearance_parent_lookup UNIQUE (project_id, id, import_job_id, number),
  ADD CONSTRAINT cad_appearance_same_source_parent_fk
    FOREIGN KEY (project_id, appearance_parent_revision_id, import_job_id, appearance_parent_revision_number)
    REFERENCES cad_revisions(project_id, id, import_job_id, number),
  ADD CONSTRAINT cad_appearance_preceding_revision_check CHECK (
    (appearance_parent_revision_id IS NULL) = (appearance_parent_revision_number IS NULL)
    AND (appearance_parent_revision_id IS NULL OR (
      kind = 'import' AND appearance_parent_revision_number = number - 1
    ))
  );

CREATE UNIQUE INDEX cad_original_revision_by_import_job
  ON cad_revisions (import_job_id) WHERE appearance_parent_revision_id IS NULL AND import_job_id IS NOT NULL;

CREATE TABLE cad_owner_appearance_assets (
  image_sha256 text PRIMARY KEY CHECK (image_sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 8388608),
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
  CHECK (image_sha256 = encode(sha256(bytes), 'hex'))
);

CREATE TABLE cad_owner_appearance (
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  part_id text NOT NULL CHECK (part_id ~ '^[A-Za-z0-9._~:/-]{1,200}$'),
  decor_id text NOT NULL CHECK (decor_id ~ '^facade-[a-z0-9-]{1,56}$'),
  image_sha256 text NOT NULL REFERENCES cad_owner_appearance_assets(image_sha256),
  scale_mm double precision NOT NULL CHECK (scale_mm > 0 AND scale_mm < 'Infinity'::double precision),
  scale_mm_y double precision NOT NULL CHECK (scale_mm_y > 0 AND scale_mm_y < 'Infinity'::double precision),
  rotation_deg double precision NOT NULL CHECK (
    rotation_deg > '-Infinity'::double precision AND rotation_deg < 'Infinity'::double precision
  ),
  PRIMARY KEY (revision_id, part_id),
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE
);

CREATE INDEX cad_owner_appearance_image_scope ON cad_owner_appearance (revision_id, image_sha256);

CREATE TABLE cad_owner_appearance_requests (
  owner_key text NOT NULL,
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  project_id uuid NOT NULL,
  PRIMARY KEY (owner_key, request_key),
  FOREIGN KEY (project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE
);
