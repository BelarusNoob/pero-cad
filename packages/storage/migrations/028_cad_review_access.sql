ALTER TABLE cad_reviews
  ADD COLUMN allow_original boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_drawings boolean NOT NULL DEFAULT false;

CREATE TABLE cad_review_embeds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES cad_projects(id) ON DELETE CASCADE,
  -- Хеш ссылки переходит в новую публикацию при смене редакции.
  review_token_hash bytea NOT NULL CHECK (octet_length(review_token_hash) = 32),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);

CREATE UNIQUE INDEX cad_active_embed_per_review_link
  ON cad_review_embeds (project_id, review_token_hash) WHERE revoked_at IS NULL;
CREATE INDEX cad_review_embeds_by_project ON cad_review_embeds (project_id);
