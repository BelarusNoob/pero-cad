CREATE TABLE cad_offcut_label_issues (
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  cutting_version integer NOT NULL CHECK (cutting_version > 0),
  PRIMARY KEY (project_id, revision_id, cutting_version),
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE
);

CREATE TABLE cad_offcut_labels (
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  cutting_version integer NOT NULL,
  label_key text NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  PRIMARY KEY (project_id, revision_id, label_key),
  UNIQUE (project_id, revision_id, cutting_version, position),
  FOREIGN KEY (project_id, revision_id, cutting_version)
    REFERENCES cad_offcut_label_issues(project_id, revision_id, cutting_version) ON DELETE CASCADE
);
