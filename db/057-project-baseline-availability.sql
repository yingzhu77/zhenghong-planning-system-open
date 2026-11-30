BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid='public.projects'::regclass AND attname='baseline_plan_enabled' AND NOT attisdropped
  ) THEN
    ALTER TABLE public.projects ADD COLUMN baseline_plan_enabled boolean NOT NULL DEFAULT true;
    UPDATE public.projects SET baseline_plan_enabled=false WHERE id='hf';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION app_private.baseline_plan_enabled(pid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((SELECT baseline_plan_enabled FROM public.projects WHERE id=pid),false);
$$;
REVOKE ALL ON FUNCTION app_private.baseline_plan_enabled(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.baseline_plan_enabled(text) TO app_runtime;

DROP POLICY IF EXISTS baseline_plan_available ON public.milestones;
CREATE POLICY baseline_plan_available ON public.milestones AS RESTRICTIVE FOR ALL TO app_runtime
  USING (app_private.baseline_plan_enabled(project_id))
  WITH CHECK (app_private.baseline_plan_enabled(project_id));

DROP POLICY IF EXISTS baseline_plan_available ON public.plan_versions;
CREATE POLICY baseline_plan_available ON public.plan_versions AS RESTRICTIVE FOR ALL TO app_runtime
  USING (app_private.baseline_plan_enabled(project_id))
  WITH CHECK (app_private.baseline_plan_enabled(project_id));

DROP POLICY IF EXISTS baseline_plan_available ON public.plan_changes;
CREATE POLICY baseline_plan_available ON public.plan_changes AS RESTRICTIVE FOR ALL TO app_runtime
  USING (app_private.baseline_plan_enabled(project_id))
  WITH CHECK (app_private.baseline_plan_enabled(project_id));

DROP POLICY IF EXISTS baseline_plan_available ON app_private.hongfang_milestone_feedback;
CREATE POLICY baseline_plan_available ON app_private.hongfang_milestone_feedback AS RESTRICTIVE FOR ALL TO app_runtime
  USING (app_private.baseline_plan_enabled('hf'))
  WITH CHECK (app_private.baseline_plan_enabled('hf'));

COMMIT;
