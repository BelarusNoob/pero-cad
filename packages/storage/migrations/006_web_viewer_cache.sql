-- The downloaded CAD and original preview in a historical revision remain immutable.
ALTER TABLE web_revisions ADD COLUMN preview_version integer NOT NULL DEFAULT 1;
CREATE TABLE web_derived_previews (
  revision_id uuid NOT NULL REFERENCES web_revisions(id) ON DELETE CASCADE,
  version integer NOT NULL,
  glb bytea NOT NULL,
  PRIMARY KEY(revision_id,version)
);
