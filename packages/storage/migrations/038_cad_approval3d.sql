CREATE TABLE cad_approval3d_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  name text NOT NULL,
  current_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX cad_approval3d_owner_updated ON cad_approval3d_projects (owner_key, updated_at DESC, id);

CREATE TABLE cad_approval3d_revisions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES cad_approval3d_projects ON DELETE CASCADE,
  base_id uuid,
  number integer NOT NULL CHECK (number > 0),
  note text NOT NULL,
  answer text NOT NULL,
  spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
  scene jsonb NOT NULL CHECK (jsonb_typeof(scene) = 'object'),
  image_ids uuid[] NOT NULL CHECK (cardinality(image_ids) <= 4),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id, number),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, base_id) REFERENCES cad_approval3d_revisions (project_id, id)
);

ALTER TABLE cad_approval3d_projects ADD FOREIGN KEY (id, current_id)
  REFERENCES cad_approval3d_revisions (project_id, id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE cad_approval3d_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES cad_approval3d_projects ON DELETE CASCADE,
  name text NOT NULL,
  mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  bytes bytea NOT NULL
);

-- До успешного сохранения project_id пуст, а revision_id резервирует единственный ход.
CREATE TABLE cad_approval3d_turns (
  owner_key text NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision_id uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id uuid,
  PRIMARY KEY (owner_key, request_key),
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_approval3d_revisions (project_id, id) ON DELETE CASCADE
);
