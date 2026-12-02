BEGIN;

CREATE TABLE IF NOT EXISTS app_private.admin_import_diagnostics (
  id uuid PRIMARY KEY,
  actor_id text NOT NULL REFERENCES public.profiles(user_id),
  project_id text NOT NULL REFERENCES public.projects(id),
  report_scope_id text,
  months text[] NOT NULL CHECK (cardinality(months) BETWEEN 1 AND 2),
  created_at timestamptz NOT NULL DEFAULT now(),
  file_name text NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
  preview jsonb NOT NULL CHECK (jsonb_typeof(preview)='object'),
  failure_code text,
  operation_id uuid,
  destinations jsonb,
  saved_at timestamptz,
  withdrawn_at timestamptz,
  UNIQUE(actor_id,operation_id)
);
CREATE INDEX IF NOT EXISTS admin_import_diagnostics_history ON app_private.admin_import_diagnostics(project_id,report_scope_id,created_at DESC,id);
ALTER TABLE app_private.admin_import_diagnostics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_private.admin_import_diagnostics FROM PUBLIC,app_runtime;
GRANT SELECT, INSERT(id,actor_id,project_id,report_scope_id,months,file_name,file_sha256,preview,failure_code),
  UPDATE(operation_id,destinations,saved_at) ON app_private.admin_import_diagnostics TO app_runtime;
DROP POLICY IF EXISTS admin_import_diagnostics_read ON app_private.admin_import_diagnostics;
CREATE POLICY admin_import_diagnostics_read ON app_private.admin_import_diagnostics FOR SELECT TO app_runtime
  USING(app_private.has_approved_role(ARRAY['ops']));
DROP POLICY IF EXISTS admin_import_diagnostics_insert ON app_private.admin_import_diagnostics;
CREATE POLICY admin_import_diagnostics_insert ON app_private.admin_import_diagnostics FOR INSERT TO app_runtime
  WITH CHECK(actor_id=auth.uid() AND app_private.has_approved_role(ARRAY['ops']));
DROP POLICY IF EXISTS admin_import_diagnostics_save ON app_private.admin_import_diagnostics;
CREATE POLICY admin_import_diagnostics_save ON app_private.admin_import_diagnostics FOR UPDATE TO app_runtime
  USING(actor_id=auth.uid() AND operation_id IS NULL AND failure_code IS NULL AND app_private.has_approved_role(ARRAY['ops']))
  WITH CHECK(actor_id=auth.uid() AND app_private.has_approved_role(ARRAY['ops']));

-- Also follows withdrawals by older compatible API images.
CREATE OR REPLACE FUNCTION app_private.track_admin_import_withdrawal()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE app_private.admin_import_diagnostics SET withdrawn_at=NEW.withdrawn_at
  WHERE actor_id=NEW.source_actor_id AND operation_id=NEW.source_operation_id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.track_admin_import_withdrawal() FROM PUBLIC,app_runtime;
DROP TRIGGER IF EXISTS track_admin_import_withdrawal ON app_private.admin_monthly_batch_withdrawals;
CREATE TRIGGER track_admin_import_withdrawal AFTER INSERT ON app_private.admin_monthly_batch_withdrawals
  FOR EACH ROW EXECUTE FUNCTION app_private.track_admin_import_withdrawal();

COMMIT;
