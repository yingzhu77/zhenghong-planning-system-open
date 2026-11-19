BEGIN;

-- Check all linked weeks, including weeks not visible to the current editor.
CREATE OR REPLACE FUNCTION app_private.collaboration_monthly_item_in_use(draft_id uuid,item_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(SELECT 1 FROM app_private.collaboration_monthly_drafts m
  WHERE m.id=draft_id AND app_private.weekly_collaboration_room_access(auth.uid(),m.project_id,m.line,m.report_scope_id,m.origin_week)='member')
 OR EXISTS(SELECT 1 FROM app_private.weekly_collaboration_drafts w
  LEFT JOIN public.reports r ON r.id=w.published_report_id
  WHERE w.shared_monthly_plan_id=draft_id
   AND (w.cells ?| ARRAY[item_id||':prog',item_id||':blocker',item_id||':actual_date']
    OR r.biz->'items' @> jsonb_build_array(jsonb_build_object('source_id',item_id))));
$$;
REVOKE ALL ON FUNCTION app_private.collaboration_monthly_item_in_use(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.collaboration_monthly_item_in_use(uuid,text) TO app_runtime;

COMMIT;
