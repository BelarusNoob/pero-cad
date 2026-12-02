CREATE TABLE cad_library_folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_key text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120 AND name=btrim(name)),
  parent_id uuid,
  UNIQUE (id, owner_key),
  FOREIGN KEY (parent_id, owner_key) REFERENCES cad_library_folders (id, owner_key),
  CHECK (parent_id IS DISTINCT FROM id)
);

CREATE INDEX cad_library_folders_by_owner_parent ON cad_library_folders (owner_key, parent_id);

ALTER TABLE cad_projects
  ADD COLUMN folder_id uuid,
  ADD COLUMN order_number text CHECK (char_length(order_number) BETWEEN 1 AND 120 AND order_number=btrim(order_number)),
  ADD COLUMN price_byn numeric(12,2) CHECK (price_byn BETWEEN 0 AND 9999999999.99),
  ADD CONSTRAINT cad_projects_library_folder_fk
    FOREIGN KEY (folder_id, owner_key) REFERENCES cad_library_folders (id, owner_key);

CREATE INDEX cad_projects_by_library_folder ON cad_projects (owner_key, folder_id);
