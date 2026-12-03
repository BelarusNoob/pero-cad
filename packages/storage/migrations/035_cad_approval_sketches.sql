CREATE TABLE cad_approval_sketches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  source jsonb NOT NULL CHECK (
    jsonb_typeof(source) = 'object' AND source ? 'kind'
    AND jsonb_typeof(source->'kind') = 'string' AND source->>'kind' IN ('blank', 'model')
  ),
  projection jsonb NOT NULL CHECK (jsonb_typeof(projection) = 'object'),
  draft jsonb NOT NULL CHECK (
    jsonb_typeof(draft) = 'object' AND draft ? 'title' AND jsonb_typeof(draft->'title') = 'string'
  ),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX cad_approval_sketches_owner_updated ON cad_approval_sketches (owner_key, updated_at DESC, id);
