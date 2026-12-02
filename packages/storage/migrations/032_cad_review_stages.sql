ALTER TABLE cad_reviews ADD CONSTRAINT cad_review_publication_identity UNIQUE (project_id, id, revision_id);

CREATE TABLE cad_review_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  review_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  -- При перепубликации хеш ссылки переходит в новую строку cad_reviews,
  -- а этап сохраняет исходные review_id и revision_id.
  review_token_hash bytea NOT NULL CHECK (octet_length(review_token_hash) = 32),
  sequence integer NOT NULL CHECK (sequence > 0),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120 AND label=btrim(label)),
  comment text CHECK (char_length(comment) BETWEEN 1 AND 2000 AND comment=btrim(comment)),
  price_byn numeric(12,2) CHECK (price_byn BETWEEN 0 AND 9999999999.99),
  photo bytea,
  photo_mime_type text,
  photo_sha256 text,
  request_key text NOT NULL CHECK (request_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (photo IS NULL AND photo_mime_type IS NULL AND photo_sha256 IS NULL) OR
    (photo IS NOT NULL AND octet_length(photo) BETWEEN 1 AND 8388608 AND
      photo_mime_type IS NOT NULL AND photo_mime_type IN ('image/jpeg', 'image/png') AND
      photo_sha256 IS NOT NULL AND photo_sha256=encode(sha256(photo), 'hex'))
  ),
  FOREIGN KEY (project_id, review_id, revision_id) REFERENCES cad_reviews(project_id, id, revision_id) ON DELETE CASCADE,
  UNIQUE (project_id, review_token_hash, sequence),
  UNIQUE (project_id, review_token_hash, request_key)
);

CREATE INDEX cad_review_stages_publication ON cad_review_stages (project_id, review_id, revision_id);
