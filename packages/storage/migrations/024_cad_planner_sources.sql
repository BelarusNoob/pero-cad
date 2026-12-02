CREATE TABLE cad_planner_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES cad_projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('room-plan', 'furniture-diagram', 'reference')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  page_count integer NOT NULL CHECK (page_count BETWEEN 1 AND 50),
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 12582912),
  bytes bytea NOT NULL CHECK (octet_length(bytes) = byte_length),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, kind, sha256)
);

CREATE TABLE cad_planner_renditions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES cad_planner_sources(id) ON DELETE CASCADE,
  page integer NOT NULL CHECK (page BETWEEN 1 AND 50),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  width_px integer NOT NULL CHECK (width_px BETWEEN 1 AND 1800),
  height_px integer NOT NULL CHECK (height_px BETWEEN 1 AND 1800),
  png bytea NOT NULL CHECK (octet_length(png) BETWEEN 1 AND 12582912),
  labels jsonb NOT NULL CHECK (jsonb_typeof(labels) = 'array'),
  UNIQUE (source_id, page)
);

CREATE FUNCTION preserve_planner_source_inputs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'planner'
    AND NOT COALESCE(jsonb_typeof(NEW.planner_snapshot->'sourceInputs') = 'array', false)
    AND EXISTS (
      SELECT 1 FROM cad_revisions previous
      WHERE previous.project_id = NEW.project_id AND previous.number = NEW.number - 1
        AND jsonb_typeof(previous.planner_snapshot->'sourceInputs') = 'array'
        AND previous.planner_snapshot->'sourceInputs' <> '[]'::jsonb
    )
  THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Сохраните связь с чертежом через актуальный конструктор.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cad_planner_source_inputs_guard
  BEFORE INSERT ON cad_revisions
  FOR EACH ROW EXECUTE FUNCTION preserve_planner_source_inputs();
