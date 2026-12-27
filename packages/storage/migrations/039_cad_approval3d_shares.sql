CREATE TABLE cad_approval3d_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL REFERENCES cad_approval3d_revisions ON DELETE CASCADE,
  token_hash text UNIQUE
);

CREATE UNIQUE INDEX cad_approval3d_active_share ON cad_approval3d_shares (revision_id) WHERE token_hash IS NOT NULL;
CREATE INDEX cad_approval3d_share_history ON cad_approval3d_shares (revision_id);

CREATE TABLE cad_approval3d_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  share_id uuid NOT NULL REFERENCES cad_approval3d_shares ON DELETE CASCADE,
  request_key uuid NOT NULL,
  author text NOT NULL CHECK (char_length(btrim(author)) BETWEEN 1 AND 80),
  text text NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (share_id, request_key)
);
