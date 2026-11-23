BEGIN;

-- Only the publishable body of an individual draft is stored here. Collaborative
-- references are derived from an authorized room and never copied as raw Yjs.
CREATE TABLE IF NOT EXISTS app_private.live_report_references (
 project_id text NOT NULL REFERENCES public.projects(id),
 line text NOT NULL CHECK(length(btrim(line)) BETWEEN 1 AND 100),
 report_scope_id text REFERENCES app_private.report_scopes(id),
 scope_project_ids text[] NOT NULL,
 week date NOT NULL CHECK(extract(isodow FROM week)=1),
 author_id text NOT NULL REFERENCES public.profiles(user_id),
 kind text NOT NULL DEFAULT 'ordinary' CHECK(kind='ordinary'),
 revision integer NOT NULL CHECK(revision>0),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 content jsonb NOT NULL CHECK(jsonb_typeof(content)='object'),
 UNIQUE NULLS NOT DISTINCT(project_id,week,report_scope_id,line,author_id)
);
REVOKE ALL ON app_private.live_report_references FROM PUBLIC,app_runtime;
ALTER TABLE app_private.live_report_references ENABLE ROW LEVEL SECURITY;

-- No default or backfill: an existing body has no known last-save time.
ALTER TABLE app_private.weekly_collaboration_drafts ADD COLUMN IF NOT EXISTS reference_body_updated_at timestamptz;
ALTER TABLE app_private.collaboration_monthly_drafts ADD COLUMN IF NOT EXISTS reference_body_updated_at timestamptz;
CREATE OR REPLACE FUNCTION app_private.stamp_weekly_reference_body()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.reference_body_updated_at:=CASE WHEN NEW.cells<>'{}' OR COALESCE(NEW.unplanned_items,'[]')<>'[]'
   OR NEW.supplement_items<>'[]' OR NEW.followup_feedback<>'{}' OR NEW.outgoing_coordination->'rows'<>'[]'
   THEN clock_timestamp() END;
 ELSIF (NEW.cells,NEW.unplanned_items,NEW.supplement_items,NEW.followup_feedback,NEW.outgoing_coordination)
  IS DISTINCT FROM (OLD.cells,OLD.unplanned_items,OLD.supplement_items,OLD.followup_feedback,OLD.outgoing_coordination) THEN
  NEW.reference_body_updated_at:=clock_timestamp();
 ELSE NEW.reference_body_updated_at:=OLD.reference_body_updated_at;
 END IF;
 RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION app_private.stamp_monthly_reference_body()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.reference_body_updated_at:=CASE WHEN NEW.items<>'[]' THEN clock_timestamp() END;
 ELSIF (NEW.items,NEW.confirmed_id) IS DISTINCT FROM (OLD.items,OLD.confirmed_id) THEN
  NEW.reference_body_updated_at:=clock_timestamp();
 ELSE NEW.reference_body_updated_at:=OLD.reference_body_updated_at;
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS stamp_weekly_reference_body ON app_private.weekly_collaboration_drafts;
CREATE TRIGGER stamp_weekly_reference_body BEFORE INSERT OR UPDATE ON app_private.weekly_collaboration_drafts
 FOR EACH ROW EXECUTE FUNCTION app_private.stamp_weekly_reference_body();
DROP TRIGGER IF EXISTS stamp_monthly_reference_body ON app_private.collaboration_monthly_drafts;
CREATE TRIGGER stamp_monthly_reference_body BEFORE INSERT OR UPDATE ON app_private.collaboration_monthly_drafts
 FOR EACH ROW EXECUTE FUNCTION app_private.stamp_monthly_reference_body();
REVOKE ALL ON FUNCTION app_private.stamp_weekly_reference_body(),app_private.stamp_monthly_reference_body() FROM PUBLIC,app_runtime;

-- Resolve the same active scope as a new report, including the legacy
-- comprehensive-week exception. An explicit single-project request cannot
-- stand in for a merged request. Runtime cannot choose the member list.
CREATE OR REPLACE FUNCTION app_private.live_reference_projects(pid text,scope_id text,target_week date,allow_phase_history boolean DEFAULT false)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE group_scope app_private.report_scopes%ROWTYPE; ids text[]; merged boolean:=false;
BEGIN
 IF target_week IS NULL OR extract(isodow FROM target_week)<>1 THEN
  RAISE EXCEPTION '请选择有效的报告周' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.profiles p JOIN app_private.auth_users a USING(user_id)
    WHERE p.user_id=auth.uid() AND p.role='pm' AND p.status='approved' AND NOT a.disabled AND NOT a.must_change_password)
 THEN RAISE EXCEPTION '没有本周填报预览权限' USING ERRCODE='42501'; END IF;
 SELECT s.* INTO group_scope FROM app_private.report_scopes s WHERE pid=ANY(s.project_ids) ORDER BY s.id LIMIT 1;
 IF FOUND THEN
  merged:=group_scope.reporting_mode='professional' OR (target_week>=group_scope.effective_week AND NOT EXISTS(
   SELECT 1 FROM public.reports r WHERE r.project_id=ANY(group_scope.project_ids) AND r.report_scope_id IS NULL
    AND app_private.report_week_start(r.period,r.submitted_at)=target_week));
 END IF;
 IF merged THEN
  -- The original phase may have submitted reports visible through normal RLS.
  -- Allow the listing to continue with no draft markers for that phase.
  IF scope_id IS NULL AND allow_phase_history AND app_private.can_read_project(pid) THEN RETURN NULL; END IF;
  IF scope_id IS DISTINCT FROM group_scope.id OR pid IS DISTINCT FROM group_scope.anchor_project_id THEN
   RAISE EXCEPTION '请选择已授权的完整合并填报范围' USING ERRCODE='42501'; END IF;
  ids:=group_scope.project_ids;
 ELSE
  IF scope_id IS NOT NULL THEN
   IF allow_phase_history AND group_scope.id=scope_id AND group_scope.anchor_project_id=pid
     AND app_private.can_read_report_scope(group_scope.project_ids) THEN RETURN NULL; END IF;
   RAISE EXCEPTION '当前填报范围无效' USING ERRCODE='42501';
  END IF;
  ids:=ARRAY[pid];
 END IF;
 IF EXISTS(SELECT 1 FROM unnest(ids) x(id) WHERE NOT EXISTS(
  SELECT 1 FROM public.project_members m JOIN public.projects j ON j.id=m.project_id
  WHERE m.user_id=auth.uid() AND m.project_id=x.id AND m.role_in_project='pm' AND j.active))
 THEN
  IF allow_phase_history AND NOT EXISTS(SELECT 1 FROM unnest(ids) x(id) WHERE NOT app_private.can_read_project(x.id))
  THEN RETURN NULL; END IF;
  RAISE EXCEPTION '没有此项目的完整填报预览权限' USING ERRCODE='42501';
 END IF;
 RETURN ids;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.live_reference_writer(candidate text,pid text,module text,scope_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM public.profiles p JOIN app_private.auth_users a USING(user_id)
  JOIN public.project_members m USING(user_id) JOIN public.projects j ON j.id=m.project_id
  LEFT JOIN app_private.report_scopes s ON s.id=scope_id
  WHERE p.user_id=candidate AND p.role='pm' AND p.status='approved' AND NOT a.disabled AND NOT a.must_change_password
   AND j.id=pid AND j.active AND m.role_in_project='pm'
   AND (scope_id IS NULL OR (s.anchor_project_id=pid AND NOT EXISTS(SELECT 1 FROM unnest(s.project_ids) x(id)
    WHERE NOT EXISTS(SELECT 1 FROM public.project_members sm JOIN public.projects sj ON sj.id=sm.project_id
     WHERE sm.user_id=candidate AND sm.project_id=x.id AND sm.role_in_project='pm' AND sj.active))))
   AND CASE WHEN module='综合' THEN j.project_type='res' AND (scope_id IS NULL OR s.reporting_mode='comprehensive')
    WHEN s.reporting_mode='comprehensive' THEN false
    ELSE EXISTS(SELECT 1 FROM public.project_reporting_grants g WHERE g.user_id=candidate AND g.project_id=pid
       AND g.line=module AND module=ANY(j.reporting_professions))
      OR CASE WHEN j.project_type='com' THEN
       app_private.weekly_collaboration_eligible(candidate,pid,module,scope_id)
      ELSE module=p.discipline AND module=ANY(ARRAY['开发报建','设计','工程','成本','招采','营销','商管运营','客服','财务']) END END);
$$;

CREATE OR REPLACE FUNCTION app_private.live_reference_status(pid text,module text,scope_id text,target_week date,candidate text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE WHEN EXISTS(SELECT 1 FROM public.reports r
  WHERE r.project_id=pid AND r.line=module AND (r.author_id=candidate OR scope_id IS NOT NULL AND module='综合')
   AND r.report_scope_id IS NOT DISTINCT FROM scope_id
   AND app_private.weekly_collaboration_existing_report_week(r.period,r.submitted_at)=target_week) THEN 'submitted'
  WHEN EXISTS(SELECT 1 FROM app_private.weekly_collaboration_drafts d
   WHERE d.project_id=pid AND d.line=module AND d.week=target_week) THEN 'collaborative'
  ELSE 'editable' END;
$$;

-- The application also validates canonical plain text, dates and the Quill
-- deltas before saving. Restrict JSON at the durable boundary so raw reports,
-- reference identities, attachments and collaboration history cannot be stored.
CREATE OR REPLACE FUNCTION app_private.valid_live_reference_body(body jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE section text; rows jsonb; item jsonb; allowed text[]; rich jsonb; entry record; op jsonb;
BEGIN
 IF body IS NULL OR jsonb_typeof(body)<>'object' OR octet_length(body::text)>2097152 OR
   body - ARRAY['items','nodes','handover','coord_items','followups','rich_text'] <> '{}'::jsonb THEN RETURN false; END IF;
 FOREACH section IN ARRAY ARRAY['items','nodes','handover','coord_items','followups'] LOOP
  rows:=body->section;
  IF rows IS NULL THEN CONTINUE; END IF;
  IF jsonb_typeof(rows)<>'array' OR jsonb_array_length(rows)>500 THEN RETURN false; END IF;
  allowed:=CASE section WHEN 'items' THEN ARRAY['project_id','mod','name','due','prog','blocker','actual_completion_date']
   WHEN 'nodes' THEN ARRAY['project_id','name','plan','forecast','prog']
   WHEN 'handover' THEN ARRAY['project_id','to','what','due'] WHEN 'coord_items' THEN ARRAY['project_id','who','what','by']
   ELSE ARRAY['project_id','title','what','due','effective_due','status','progress','owner_name','source_author','source_period','source_type'] END;
  FOR item IN SELECT value FROM jsonb_array_elements(rows) LOOP
   IF jsonb_typeof(item)<>'object' OR item-allowed<>'{}'::jsonb THEN RETURN false; END IF;
   IF EXISTS(SELECT 1 FROM jsonb_each(item) v WHERE jsonb_typeof(v.value)<>'string') THEN RETURN false; END IF;
  END LOOP;
 END LOOP;
 rich:=body->'rich_text';
 IF rich IS NULL THEN RETURN true; END IF;
 IF jsonb_typeof(rich)<>'object' OR rich-ARRAY['v','fields']<>'{}'::jsonb OR
   rich->'v' IS DISTINCT FROM '1'::jsonb OR jsonb_typeof(rich->'fields') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 FOR entry IN SELECT * FROM jsonb_each(rich->'fields') LOOP
  IF entry.key !~ '^(biz\.(items\.(0|[1-9][0-9]{0,2})\.(mod|name|prog|blocker)|nodes\.(0|[1-9][0-9]{0,2})\.(name|prog)|handover\.(0|[1-9][0-9]{0,2})\.what|followups\.(0|[1-9][0-9]{0,2})\.(what|progress))|coord_items\.(0|[1-9][0-9]{0,2})\.what)$'
    OR jsonb_typeof(entry.value)<>'object' OR entry.value-ARRAY['ops']<>'{}'::jsonb OR
    jsonb_typeof(entry.value->'ops') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  FOR op IN SELECT value FROM jsonb_array_elements(entry.value->'ops') LOOP
   IF jsonb_typeof(op)<>'object' OR op-ARRAY['insert','attributes']<>'{}'::jsonb OR jsonb_typeof(op->'insert') IS DISTINCT FROM 'string' THEN RETURN false; END IF;
   IF op?'attributes' AND (jsonb_typeof(op->'attributes')<>'object' OR (op->'attributes')-ARRAY['bold','color']<>'{}'::jsonb
    OR (op->'attributes'?'bold' AND op->'attributes'->'bold'<>'true'::jsonb)
    OR (op->'attributes'?'color' AND op->'attributes'->>'color' IS DISTINCT FROM '#d81e06')) THEN RETURN false; END IF;
  END LOOP;
  IF (body #>> string_to_array(regexp_replace(entry.key,'^biz\.',''),'.')) IS DISTINCT FROM
    (SELECT COALESCE(string_agg(value->>'insert','' ORDER BY position),'')
     FROM jsonb_array_elements(entry.value->'ops') WITH ORDINALITY AS parts(value,position))
  THEN RETURN false; END IF;
 END LOOP;
 RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.own_live_report_reference(pid text,module text,scope_id text,target_week date)
RETURNS TABLE(revision integer,updated_at timestamptz,content jsonb,status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ids text[]; state text;
BEGIN
 ids:=app_private.live_reference_projects(pid,scope_id,target_week);
 IF target_week<>date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date THEN
  RAISE EXCEPTION '仅本周可以同步填报草稿' USING ERRCODE='23514'; END IF;
 IF NOT app_private.live_reference_writer(auth.uid(),pid,module,scope_id) OR NOT app_private.can_write_report(pid,module,auth.uid())
 THEN RAISE EXCEPTION '无权同步该专业的周报' USING ERRCODE='42501'; END IF;
 state:=app_private.live_reference_status(pid,module,scope_id,target_week,auth.uid());
 RETURN QUERY SELECT COALESCE(r.revision,0),r.updated_at,r.content,state
 FROM (SELECT 1) initial LEFT JOIN app_private.live_report_references r ON state='editable'
  AND (r.project_id,r.week,r.line,r.author_id)=(pid,target_week,module,auth.uid())
  AND r.report_scope_id IS NOT DISTINCT FROM scope_id AND r.scope_project_ids=ids;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.save_live_report_reference(pid text,module text,scope_id text,target_week date,expected_revision integer,payload jsonb)
RETURNS TABLE(revision integer,updated_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ids text[]; prior record;
BEGIN
 IF expected_revision IS NULL OR expected_revision<0 OR NOT app_private.valid_live_reference_body(payload) THEN
  RAISE EXCEPTION '周报预览内容或版本无效' USING ERRCODE='23514'; END IF;
 ids:=app_private.live_reference_projects(pid,scope_id,target_week);
 PERFORM app_private.lock_weekly_collaboration_write(pid,module,target_week);
 SELECT * INTO prior FROM app_private.own_live_report_reference(pid,module,scope_id,target_week);
 IF prior.status<>'editable' THEN RAISE EXCEPTION '本周已提交或已启用协同' USING ERRCODE='P5101'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_each(payload-ARRAY['rich_text']) section,
   LATERAL jsonb_array_elements(section.value) item WHERE NULLIF(item->>'project_id','') IS NOT NULL AND NOT ((item->>'project_id')=ANY(ids)))
 THEN RAISE EXCEPTION '周报正文中的项目不在填报范围内' USING ERRCODE='42501'; END IF;
 IF prior.content=payload AND expected_revision<=prior.revision THEN RETURN QUERY SELECT prior.revision,prior.updated_at; RETURN; END IF;
 IF prior.revision<>expected_revision THEN RAISE EXCEPTION '本周预览已更新，请重新读取' USING ERRCODE='P5101'; END IF;
 RETURN QUERY INSERT INTO app_private.live_report_references AS r(project_id,week,report_scope_id,scope_project_ids,line,author_id,content,revision)
 VALUES(pid,target_week,scope_id,ids,module,auth.uid(),payload,expected_revision+1)
 ON CONFLICT(project_id,week,report_scope_id,line,author_id) DO UPDATE SET content=excluded.content,
  revision=r.revision+1,updated_at=clock_timestamp(),scope_project_ids=excluded.scope_project_ids
 RETURNING r.revision,r.updated_at;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.list_live_report_references(pid text,scope_id text,target_week date)
RETURNS TABLE(project_id text,line text,report_scope_id text,scope_project_ids text[],week date,
 author_id text,author_name text,kind text,revision integer,updated_at timestamptz,content jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ids text[];
BEGIN
 ids:=app_private.live_reference_projects(pid,scope_id,target_week,true);
 IF ids IS NULL OR target_week<>date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date THEN RETURN; END IF;
 RETURN QUERY WITH declared AS MATERIALIZED (
  SELECT r.line,r.author_id FROM public.reports r WHERE r.project_id=pid AND r.report_scope_id IS NOT DISTINCT FROM scope_id
   AND app_private.weekly_collaboration_existing_report_week(r.period,r.submitted_at)=target_week
 ), rooms AS MATERIALIZED (
  SELECT d.project_id,d.line,d.report_scope_id,d.week,d.submitter_id,d.published_report_id,d.revision,
   d.reference_body_updated_at,d.unplanned_items IS NULL AS uses_month
  FROM app_private.weekly_collaboration_drafts d WHERE d.project_id=pid AND d.week=target_week
 )
 SELECT r.project_id,r.line,r.report_scope_id,r.scope_project_ids,r.week,r.author_id,p.name,r.kind,r.revision,r.updated_at,r.content
 FROM app_private.live_report_references r JOIN public.profiles p ON p.user_id=r.author_id
 WHERE r.project_id=pid AND r.week=target_week AND r.report_scope_id IS NOT DISTINCT FROM scope_id AND r.scope_project_ids=ids
  AND r.author_id<>auth.uid() AND app_private.live_reference_writer(r.author_id,pid,r.line,scope_id)
  AND NOT EXISTS(SELECT 1 FROM rooms d WHERE d.line=r.line)
  AND NOT EXISTS(SELECT 1 FROM declared s WHERE s.line=r.line AND (s.author_id=r.author_id OR scope_id IS NOT NULL AND r.line='综合'))
 UNION ALL
 SELECT d.project_id,d.line,d.report_scope_id,ids,d.week,d.submitter_id,p.name,'collaborative'::text,d.revision,
  greatest(d.reference_body_updated_at,m.reference_body_updated_at),NULL::jsonb
 FROM rooms d JOIN public.profiles p ON p.user_id=d.submitter_id
 LEFT JOIN app_private.collaboration_monthly_drafts m ON d.uses_month AND m.project_id=d.project_id AND m.line=d.line
  AND m.report_scope_id IS NOT DISTINCT FROM d.report_scope_id AND m.owner_id=d.submitter_id
  AND m.plan_month=date_trunc('month',d.week)::date
  AND NOT app_private.collaboration_monthly_draft_unavailable(pid,d.line,scope_id,target_week,m.plan_month)
  AND app_private.weekly_collaboration_room_access(d.submitter_id,pid,d.line,scope_id,m.origin_week)='member'
 WHERE d.report_scope_id IS NOT DISTINCT FROM scope_id
  AND d.submitter_id<>auth.uid() AND d.published_report_id IS NULL AND app_private.live_reference_writer(d.submitter_id,pid,d.line,scope_id)
  AND app_private.weekly_collaboration_room_access(d.submitter_id,pid,d.line,scope_id,target_week)='member'
  AND app_private.weekly_collaboration_room_access(auth.uid(),pid,d.line,scope_id,target_week)<>'excluded'
  AND NOT EXISTS(SELECT 1 FROM declared s WHERE s.line=d.line AND s.author_id=d.submitter_id);
END;
$$;

REVOKE ALL ON FUNCTION app_private.live_reference_projects(text,text,date,boolean),app_private.live_reference_writer(text,text,text,text),
 app_private.live_reference_status(text,text,text,date,text),app_private.valid_live_reference_body(jsonb),
 app_private.own_live_report_reference(text,text,text,date),app_private.save_live_report_reference(text,text,text,date,integer,jsonb),
 app_private.list_live_report_references(text,text,date) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION app_private.own_live_report_reference(text,text,text,date),
 app_private.save_live_report_reference(text,text,text,date,integer,jsonb),app_private.list_live_report_references(text,text,date) TO app_runtime;

COMMIT;
