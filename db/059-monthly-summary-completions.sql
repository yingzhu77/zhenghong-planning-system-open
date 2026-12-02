BEGIN;

-- A summary row and a formal monthly plan item have independent identifiers.
-- Return only one-to-one pairs under the same assignment and reporting scope.
CREATE OR REPLACE FUNCTION app_private.monthly_summary_plan_matches(target uuid)
RETURNS TABLE(summary_item_id text, plan_id uuid, plan_item_id text, method text)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH pairs AS (
    SELECT a->>'source_id' AS sid,p.id AS pid,b->>'source_id' AS bid,
      CASE WHEN a->>'source_id'=b->>'source_id' THEN 'identifier' ELSE 'fields' END AS basis,
      count(*) OVER (PARTITION BY a->>'source_id') AS forward_count,
      count(*) OVER (PARTITION BY p.id,b->>'source_id') AS reverse_count
    FROM public.monthly_plan_summaries s
    JOIN public.monthly_plans p ON p.project_id=s.project_id AND p.plan_month=s.plan_month
      AND p.confirmed_by=s.owner_id AND p.line=s.line AND p.report_scope_id IS NOT DISTINCT FROM s.report_scope_id
      AND p.scope_project_ids IS NOT DISTINCT FROM s.scope_project_ids
    CROSS JOIN LATERAL jsonb_array_elements(s.items) a
    CROSS JOIN LATERAL jsonb_array_elements(p.items) b
    WHERE s.id=target AND app_private.has_approved_role(ARRAY['ops'])
      AND app_private.can_read_project(s.project_id)
      AND (s.report_scope_id IS NULL OR app_private.can_read_report_scope(s.scope_project_ids))
      AND (a->>'project_id' IS NULL OR a->>'project_id'=b->>'project_id')
      AND a->>'name'=b->>'name' AND (
        a->>'source_id'=b->>'source_id' OR (
          (a->>'project_id') IS NOT DISTINCT FROM (b->>'project_id')
          AND nullif(a->>'mod','')=b->>'mod' AND nullif(a->>'due','')=b->>'due'))
  ) SELECT sid,pid,bid,basis FROM pairs WHERE forward_count=1 AND reverse_count=1;
$$;
REVOKE ALL ON FUNCTION app_private.monthly_summary_plan_matches(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.monthly_summary_plan_matches(uuid) TO app_runtime;

CREATE OR REPLACE FUNCTION app_private.guard_monthly_summary_completion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  evidence jsonb := NEW.source_snapshot->'monthly_summary_review';
  summary public.monthly_plan_summaries%ROWTYPE;
  plan public.monthly_plans%ROWTYPE;
  item jsonb;
  item_number integer;
  target jsonb;
  actor_name text;
  basis text;
BEGIN
  SELECT name INTO STRICT actor_name FROM public.profiles WHERE user_id=auth.uid() AND status='approved' AND role='ops' FOR SHARE;
  SELECT * INTO STRICT summary FROM public.monthly_plan_summaries WHERE id=(evidence->>'summary_id')::uuid FOR SHARE;
  SELECT * INTO STRICT plan FROM public.monthly_plans WHERE id=(evidence->>'plan_id')::uuid FOR SHARE;
  SELECT method INTO basis FROM app_private.monthly_summary_plan_matches(summary.id)
    WHERE summary_item_id=evidence->>'summary_item_id' AND plan_id=plan.id AND plan_item_id=NEW.source_id;
  SELECT value,ordinality INTO item,item_number FROM jsonb_array_elements(summary.items) WITH ORDINALITY
    WHERE value->>'source_id'=evidence->>'summary_item_id';
  SELECT value INTO target FROM jsonb_array_elements(plan.items) WHERE value->>'source_id'=NEW.source_id;
  IF basis IS NULL OR NOT app_private.can_assign_monthly_plan(summary.owner_id,summary.project_id,summary.line,summary.report_scope_id)
    OR NEW.project_id IS DISTINCT FROM summary.project_id OR NEW.owner_id IS DISTINCT FROM summary.owner_id
    OR NEW.kind<>'plan' OR NEW.request_type<>'completion' OR NEW.report_id IS NOT NULL OR NEW.status<>'approved'
    OR NEW.source_key IS DISTINCT FROM ('monthly:'||summary.project_id||':'||plan.id::text||':'||NEW.source_id)
    OR NEW.source_snapshot ? 'completion_feedback' OR NEW.source_snapshot->>'id' IS DISTINCT FROM plan.id::text
    OR NEW.what IS DISTINCT FROM target->>'name' OR NEW.due IS DISTINCT FROM target->>'due'
    OR item->>'progress' IS DISTINCT FROM NEW.completion_note OR nullif(btrim(item->>'progress'),'') IS NULL
    OR evidence->'whole_item_confirmed' IS DISTINCT FROM 'true'::jsonb
    OR NEW.completion_date IS NULL OR NEW.completion_date>(now() AT TIME ZONE 'Asia/Shanghai')::date THEN
      RAISE EXCEPTION '月度汇总、计划来源或销项权限已变化' USING ERRCODE='42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.completion_requests c WHERE c.source_key=NEW.source_key AND c.owner_id=NEW.owner_id
    AND (c.request_type='completion' OR c.status='pending')) THEN
    RAISE EXCEPTION '事项已有销项或审核记录' USING ERRCODE='23514';
  END IF;
  NEW.source_snapshot:=jsonb_set(NEW.source_snapshot,'{monthly_summary_review}',jsonb_build_object(
    'summary_id',summary.id,'summary_version',summary.version,'summary_item_id',item->>'source_id',
    'summary_item',item,'item_number',item_number,'plan_id',plan.id,'plan_item_id',NEW.source_id,'match',basis,
    'whole_item_confirmed',true,'actor_id',auth.uid(),'recognition',evidence->>'recognition'));
  NEW.owner_name:=plan.confirmed_name;
  NEW.reviewer_id:=auth.uid(); NEW.reviewer_name:=actor_name; NEW.reviewed_at:=now(); NEW.approved_at:=now();
  NEW.history:='[]'::jsonb; NEW.revision:=1; NEW.created_at:=now(); NEW.updated_at:=now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.guard_monthly_summary_completion() FROM PUBLIC;
DROP TRIGGER IF EXISTS guard_completion_request ON public.completion_requests;
DROP TRIGGER IF EXISTS guard_completion_owner_insert ON public.completion_requests;
DROP TRIGGER IF EXISTS guard_monthly_summary_completion ON public.completion_requests;
CREATE TRIGGER guard_completion_request BEFORE UPDATE ON public.completion_requests
  FOR EACH ROW EXECUTE FUNCTION app_private.guard_completion_request();
CREATE TRIGGER guard_completion_owner_insert BEFORE INSERT ON public.completion_requests FOR EACH ROW
  WHEN (NOT (NEW.source_snapshot ? 'monthly_summary_review')) EXECUTE FUNCTION app_private.guard_completion_request();
CREATE TRIGGER guard_monthly_summary_completion BEFORE INSERT ON public.completion_requests FOR EACH ROW
  WHEN (NEW.source_snapshot ? 'monthly_summary_review') EXECUTE FUNCTION app_private.guard_monthly_summary_completion();
DROP POLICY IF EXISTS completion_monthly_summary_insert ON public.completion_requests;
CREATE POLICY completion_monthly_summary_insert ON public.completion_requests FOR INSERT TO app_runtime
  WITH CHECK (status='approved' AND kind='plan' AND source_snapshot ? 'monthly_summary_review'
    AND reviewer_id=auth.uid() AND app_private.has_approved_role(ARRAY['ops']) AND app_private.can_read_project(project_id));
COMMIT;
