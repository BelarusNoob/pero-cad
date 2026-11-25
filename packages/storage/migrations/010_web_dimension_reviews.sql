CREATE TABLE web_dimension_reviews (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  version integer NOT NULL CHECK (version > 0),
  project_id uuid NOT NULL,
  turn_id uuid NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('pending', 'declined', 'confirmed', 'superseded')),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object' AND draft ? 'groups' AND jsonb_typeof(draft->'groups') = 'array' AND draft ? 'snapshot'),
  brief text NOT NULL,
  source_attachment_ids uuid[] NOT NULL DEFAULT '{}' CHECK (array_position(source_attachment_ids, NULL) IS NULL),
  decision_turn_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (id, version),
  UNIQUE (project_id, id, version),
  FOREIGN KEY (project_id, turn_id) REFERENCES web_turns(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, decision_turn_id) REFERENCES web_turns(project_id, id) ON DELETE CASCADE,
  CHECK (state <> 'confirmed' OR decision_turn_id IS NOT NULL)
);

CREATE UNIQUE INDEX web_one_unsettled_dimension_review
  ON web_dimension_reviews(project_id) WHERE state IN ('pending', 'declined');

ALTER TABLE web_revisions ADD CONSTRAINT web_revision_project_identity UNIQUE (project_id, id);

CREATE TABLE web_revision_dimension_reviews (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  review_id uuid NOT NULL,
  review_version integer NOT NULL,
  FOREIGN KEY (project_id, id) REFERENCES web_revisions(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, review_id, review_version) REFERENCES web_dimension_reviews(project_id, id, version) ON DELETE CASCADE
);
