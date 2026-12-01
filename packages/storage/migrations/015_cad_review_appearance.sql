ALTER TABLE cad_reviews
  ADD COLUMN allow_appearance boolean NOT NULL DEFAULT false,
  ADD COLUMN appearance_version integer NOT NULL DEFAULT 0 CHECK (appearance_version >= 0),
  ADD CHECK (allow_appearance OR appearance_version = 0);

CREATE TABLE cad_review_appearance (
  review_id uuid NOT NULL REFERENCES cad_reviews(id) ON DELETE CASCADE,
  part_id text NOT NULL,
  decor_id text NOT NULL,
  PRIMARY KEY (review_id, part_id)
);
