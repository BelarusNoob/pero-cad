ALTER TABLE web_accounts
  ADD CONSTRAINT web_accounts_id_organization_key UNIQUE (id, organization_id);

CREATE TABLE cad_assembly_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  project_kind text NOT NULL DEFAULT 'import' CHECK (project_kind = 'import'),
  assembler_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  owner_key text GENERATED ALWAYS AS ('organization:' || organization_id::text) STORED,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY (project_id, revision_id) REFERENCES cad_revisions(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, project_kind) REFERENCES cad_projects(id, kind) ON DELETE CASCADE,
  FOREIGN KEY (project_id, owner_key) REFERENCES cad_projects(id, owner_key) ON DELETE CASCADE,
  FOREIGN KEY (assembler_id, organization_id) REFERENCES web_accounts(id, organization_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX cad_active_assembly_assignment
  ON cad_assembly_assignments (project_id, assembler_id) WHERE revoked_at IS NULL;
CREATE INDEX cad_assembly_assignments_by_assembler
  ON cad_assembly_assignments (assembler_id, assigned_at DESC, id) WHERE revoked_at IS NULL;
CREATE INDEX cad_assembly_assignments_by_revision ON cad_assembly_assignments (project_id, revision_id);
