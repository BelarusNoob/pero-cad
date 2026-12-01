ALTER TABLE cad_revisions
  ADD COLUMN planner_b3d bytea,
  ADD CONSTRAINT cad_revisions_planner_b3d_check CHECK (
    planner_b3d IS NULL OR (
      kind = 'planner'
      AND octet_length(planner_b3d) BETWEEN 5 AND 33554432
      AND substring(planner_b3d FROM 1 FOR 4) = decode('425a3835', 'hex')
    )
  );
