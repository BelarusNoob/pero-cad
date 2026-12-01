ALTER TABLE cad_reviews
  ADD COLUMN allow_comments boolean NOT NULL DEFAULT false,
  ADD COLUMN comments_version integer NOT NULL DEFAULT 0 CHECK (comments_version >= 0),
  ADD CHECK (allow_comments OR comments_version = 0);

CREATE TABLE cad_review_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id uuid NOT NULL REFERENCES cad_reviews(id) ON DELETE CASCADE,
  position bigint GENERATED ALWAYS AS IDENTITY,
  part_id text NOT NULL,
  part_name text NOT NULL,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000),
  view jsonb NOT NULL CHECK (jsonb_typeof(view) = 'object'),
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (review_id, request_key)
);

CREATE INDEX cad_review_comments_order ON cad_review_comments (review_id, position);
