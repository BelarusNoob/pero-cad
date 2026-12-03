ALTER TABLE cad_assembly_assignments ADD CONSTRAINT cad_assembly_assignment_feedback_identity
  UNIQUE (id, project_id, organization_id, assembler_id);

CREATE TABLE cad_assembly_feedback (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  assignment_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  assembler_id uuid NOT NULL,
  author_email text NOT NULL,
  operation_id uuid NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('comment', 'ready')),
  text text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (assembler_id, operation_id),
  FOREIGN KEY (assignment_id, project_id, organization_id, assembler_id)
    REFERENCES cad_assembly_assignments(id, project_id, organization_id, assembler_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE,
  CHECK ((kind='comment' AND text IS NOT NULL AND char_length(text) BETWEEN 1 AND 2000)
    OR (kind='ready' AND text IS NULL))
);

CREATE INDEX cad_assembly_feedback_history ON cad_assembly_feedback (assignment_id, revision_id, kind, position);
CREATE INDEX cad_assembly_feedback_project_revision ON cad_assembly_feedback (project_id, revision_id, assignment_id);
