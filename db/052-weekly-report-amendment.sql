BEGIN;

-- Operation receipts are written by the amendment guard after checking the
-- report and every protected source. Ordinary runtime inserts cannot mint one.
ALTER TABLE app_private.weekly_collaboration_operations DROP CONSTRAINT IF EXISTS weekly_collaboration_operations_kind_check;
ALTER TABLE app_private.weekly_collaboration_operations ADD CONSTRAINT weekly_collaboration_operations_kind_check
 CHECK(kind IN ('designate','items','edit','publish','withdraw','amend'));
DROP POLICY IF EXISTS weekly_amend_receipt_reserved ON app_private.weekly_collaboration_operations;
CREATE POLICY weekly_amend_receipt_reserved ON app_private.weekly_collaboration_operations AS RESTRICTIVE
 FOR INSERT TO app_runtime WITH CHECK(kind<>'amend');

CREATE OR REPLACE FUNCTION app_private.weekly_amendment_sources(r public.reports)
RETURNS TABLE(section text,pos integer,source_key text,owner_id text)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT 'items',i.n::int-1,
 CASE WHEN COALESCE(CASE WHEN (r.biz->'monthly_plan_ids') ? (i.row->>'monthly_plan_id') THEN i.row->>'monthly_plan_id'
                 ELSE r.biz->>'monthly_plan_id' END,'')<>'' THEN
  'monthly:'||r.project_id||':'||CASE WHEN (r.biz->'monthly_plan_ids') ? (i.row->>'monthly_plan_id')
       THEN i.row->>'monthly_plan_id' ELSE r.biz->>'monthly_plan_id' END||':'||(i.row->>'source_id')
 ELSE 'plan:'||r.project_id||':'||r.id::text||':items:'||(i.row->>'source_id') END,r.author_id
 FROM jsonb_array_elements(r.biz->'items') WITH ORDINALITY i(row,n)
 UNION ALL SELECT 'nodes',i.n::int-1,CASE WHEN i.row->>'milestone_id' ~ '^[1-9][0-9]*$' THEN
  'milestone:'||COALESCE(NULLIF(i.row->>'project_id',''),r.project_id)||':'||(i.row->>'milestone_id')
 ELSE 'plan:'||r.project_id||':'||r.id::text||':nodes:'||(i.row->>'source_id') END,r.author_id
 FROM jsonb_array_elements(r.biz->'nodes') WITH ORDINALITY i(row,n)
 UNION ALL SELECT 'followups',i.n::int-1,i.row->>'source_key',COALESCE(NULLIF(i.row->>'owner_id',''),r.author_id)
 FROM jsonb_array_elements(r.biz->'followups') WITH ORDINALITY i(row,n);
$$;
REVOKE ALL ON FUNCTION app_private.weekly_amendment_sources(public.reports) FROM PUBLIC,app_runtime;

CREATE OR REPLACE FUNCTION app_private.weekly_amendment_info(pid text,module text,scope_id text,target_week date)
RETURNS TABLE(report_id bigint,can_amend boolean,has_automatic boolean,hard_blocked boolean,locked jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH eligible AS MATERIALIZED (
  SELECT r FROM app_private.weekly_collaboration_drafts d JOIN public.reports r ON r.id=d.published_report_id
  JOIN app_private.auth_users a ON a.user_id=d.submitter_id
  WHERE (d.project_id,d.line,d.week)=(pid,module,target_week) AND d.report_scope_id IS NOT DISTINCT FROM scope_id
   AND d.submitter_id=auth.uid() AND NOT a.disabled AND NOT a.must_change_password
   AND (r.project_id,r.line,r.author_id)=(pid,module,d.submitter_id) AND r.report_scope_id IS NOT DISTINCT FROM scope_id
   AND (scope_id IS NULL OR EXISTS(SELECT 1 FROM app_private.report_scopes s WHERE s.id=scope_id AND s.anchor_project_id=pid
        AND s.project_ids=r.scope_project_ids AND app_private.can_read_report_scope(s.project_ids)))
   AND target_week=date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date
   AND app_private.weekly_collaboration_existing_report_week(r.period,r.submitted_at)=target_week
   AND r.biz->'weekly_collaboration'=jsonb_build_object('week',to_char(d.week,'YYYY-MM-DD'),'revision',d.published_revision)
   AND app_private.weekly_collaboration_room_access(auth.uid(),pid,module,scope_id,target_week)='member'
 ), sources AS MATERIALIZED (SELECT s.* FROM eligible e,app_private.weekly_amendment_sources(e.r) s),
 automatic AS MATERIALIZED (
  SELECT c.id,c.source_key,c.owner_id FROM eligible e JOIN public.completion_requests c
   ON c.source_snapshot->'completion_feedback'->>'report_id'=(e.r).id::text AND c.source_snapshot ? 'completion_feedback'
   WHERE c.request_type='completion' AND c.status='approved'
 ), flags AS (
  SELECT (e.r).id AS report_id,EXISTS(SELECT 1 FROM automatic) AS automatic,
   EXISTS(SELECT 1 FROM public.completion_requests c WHERE c.report_id=(e.r).id AND NOT EXISTS(
    SELECT 1 FROM automatic a WHERE a.id=c.id AND (SELECT count(*) FROM sources s
     WHERE (s.source_key,s.owner_id)=(a.source_key,a.owner_id))=1))
   OR EXISTS(SELECT 1 FROM app_private.hongfang_weekly_drafts h WHERE h.published_report_id=(e.r).id)
   OR EXISTS(SELECT 1 FROM automatic a WHERE (SELECT count(*) FROM sources s WHERE (s.source_key,s.owner_id)=(a.source_key,a.owner_id))<>1) AS blocked
  FROM eligible e
 )
 SELECT f.report_id,f.automatic AND NOT f.blocked,f.automatic,f.blocked,COALESCE((
  SELECT jsonb_agg(jsonb_build_object('source_key',c.source_key,'owner_id',c.owner_id) ORDER BY c.source_key,c.owner_id)
   FROM public.completion_requests c WHERE c.status='approved' AND c.request_type='completion'
   AND EXISTS(SELECT 1 FROM sources s WHERE (s.source_key,s.owner_id)=(c.source_key,c.owner_id))
 ),'[]'::jsonb) FROM flags f;
$$;
REVOKE ALL ON FUNCTION app_private.weekly_amendment_info(text,text,text,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.weekly_amendment_info(text,text,text,date) TO app_runtime;

CREATE OR REPLACE FUNCTION app_private.guard_weekly_amendment(oldr public.reports,newr public.reports,d app_private.weekly_collaboration_drafts,request jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE rights record; original jsonb; changed jsonb; section_name text; keys text[]; before_item jsonb; after_item jsonb;
 allowed_fields text[]:='{}'; frozen text[]; i integer; id uuid; request_hash text; delta record; ops jsonb; rendered text; path text[];
 ids text[]:=COALESCE(oldr.scope_project_ids,ARRAY[oldr.project_id]); actor text:=auth.uid(); actor_name text;
BEGIN
 IF d.submitter_id IS DISTINCT FROM actor OR oldr.author_id IS DISTINCT FROM actor OR
   app_private.weekly_collaboration_room_access(actor,d.project_id,d.line,d.report_scope_id,d.week)<>'member'
 THEN RAISE EXCEPTION '仅本周原提交负责人可修订' USING ERRCODE='42501'; END IF;
 IF (request->>'report_id')::bigint IS DISTINCT FROM oldr.id OR d.published_report_id IS DISTINCT FROM oldr.id
  OR d.revision IS DISTINCT FROM (request->>'revision')::int OR d.week<>date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date
  OR newr.biz->'weekly_collaboration' IS DISTINCT FROM jsonb_build_object('week',to_char(d.week,'YYYY-MM-DD'),'revision',d.revision)
 THEN RAISE EXCEPTION '周报或房间版本已变化' USING ERRCODE='P5201'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('report-evidence:'||oldr.id::text,0));
 SELECT * INTO rights FROM app_private.weekly_amendment_info(d.project_id,d.line,d.report_scope_id,d.week);
 IF NOT FOUND OR NOT rights.can_amend THEN RAISE EXCEPTION '已提交周报的关联或自动销项状态不允许修订' USING ERRCODE='P5202'; END IF;
 SELECT p.name INTO actor_name FROM public.profiles p WHERE p.user_id=actor;
 SELECT COALESCE(array_agg(s.section||'.'||s.pos),'{}') INTO frozen FROM app_private.weekly_amendment_sources(oldr) s
 JOIN jsonb_to_recordset(rights.locked) a(source_key text,owner_id text) USING(source_key,owner_id);
 id:=(request->>'operation_id')::uuid;request_hash:=request->>'request_hash';
 IF id IS NULL OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION '修订操作标识无效' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(newr)-ARRAY['biz','coord','coord_items','rich_text']) IS DISTINCT FROM (to_jsonb(oldr)-ARRAY['biz','coord','coord_items','rich_text'])
  OR jsonb_typeof(newr.biz) IS DISTINCT FROM 'object'
  OR (newr.biz-ARRAY['items','followups','attachments','weekly_collaboration']) IS DISTINCT FROM (oldr.biz-ARRAY['items','followups','attachments','weekly_collaboration'])
 THEN RAISE EXCEPTION '报告原身份、范围及来源不得变更' USING ERRCODE='P5202'; END IF;
 FOREACH section_name IN ARRAY ARRAY['items','followups'] LOOP
  original:=COALESCE(oldr.biz->section_name,'[]');changed:=COALESCE(newr.biz->section_name,'[]');
  IF jsonb_typeof(changed) IS DISTINCT FROM 'array' OR jsonb_array_length(original)<>jsonb_array_length(changed)
  THEN RAISE EXCEPTION '原报告事项不得增删或改换来源' USING ERRCODE='P5202'; END IF;
  keys:=CASE section_name WHEN 'items' THEN ARRAY['prog','blocker','actual_completion_date']
   ELSE ARRAY['progress','status','filled_by','filled_by_name'] END;
  FOR i IN 0..jsonb_array_length(original)-1 LOOP
   before_item:=original->i;after_item:=changed->i;
   IF (section_name||'.'||i)=ANY(frozen) THEN
    IF before_item IS DISTINCT FROM after_item THEN RAISE EXCEPTION '已销项事项及证据原文不可修改' USING ERRCODE='P5202'; END IF;
    CONTINUE;
   END IF;
   IF jsonb_typeof(after_item) IS DISTINCT FROM 'object' OR (before_item-keys) IS DISTINCT FROM (after_item-keys) THEN
    RAISE EXCEPTION '原事项身份、计划和归属不可修改' USING ERRCODE='P5202'; END IF;
   IF section_name='items' THEN
    allowed_fields:=allowed_fields||ARRAY['biz.items.'||i||'.prog','biz.items.'||i||'.blocker'];
    IF (before_item->'prog' IS DISTINCT FROM after_item->'prog' AND (jsonb_typeof(after_item->'prog') IS DISTINCT FROM 'string' OR length(btrim(after_item->>'prog')) NOT BETWEEN 1 AND 12000))
       OR (after_item->'blocker' IS DISTINCT FROM before_item->'blocker' AND after_item?'blocker' AND (jsonb_typeof(after_item->'blocker')<>'string' OR length(after_item->>'blocker')>12000)) THEN
     RAISE EXCEPTION '请填写有效的当周进展与卡点' USING ERRCODE='23514'; END IF;
    IF after_item->'actual_completion_date' IS DISTINCT FROM before_item->'actual_completion_date' AND COALESCE(after_item->>'actual_completion_date','')<>'' AND
      ((after_item->>'actual_completion_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR (after_item->>'actual_completion_date')::date>(now() AT TIME ZONE 'Asia/Shanghai')::date)
     THEN RAISE EXCEPTION '实际完成日期无效' USING ERRCODE='23514'; END IF;
   ELSE
    allowed_fields:=array_append(allowed_fields,'biz.followups.'||i||'.progress');
    IF before_item IS DISTINCT FROM after_item AND (jsonb_typeof(after_item->'progress') IS DISTINCT FROM 'string' OR length(after_item->>'progress')>10000
      OR COALESCE(after_item->>'status','') NOT IN ('open','in_progress','completed')
      OR after_item->>'filled_by' IS DISTINCT FROM actor OR after_item->>'filled_by_name' IS DISTINCT FROM actor_name) THEN
     RAISE EXCEPTION '反馈修订须使用当前负责人及有效状态' USING ERRCODE='23514'; END IF;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH section_name IN ARRAY ARRAY['coord_items','attachments'] LOOP
  original:=CASE section_name WHEN 'coord_items' THEN oldr.coord_items ELSE COALESCE(oldr.biz->'attachments','[]') END;
  changed:=CASE section_name WHEN 'coord_items' THEN newr.coord_items ELSE COALESCE(newr.biz->'attachments','[]') END;
  IF jsonb_typeof(changed) IS DISTINCT FROM 'array' OR jsonb_array_length(changed)<jsonb_array_length(original)
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(original) WITH ORDINALITY x(row,n) WHERE x.row IS DISTINCT FROM changed->(x.n::int-1))
  THEN RAISE EXCEPTION '已送达协调及原附件只能追加' USING ERRCODE='P5202'; END IF;
 END LOOP;
 FOR i IN jsonb_array_length(oldr.coord_items)..jsonb_array_length(newr.coord_items)-1 LOOP
  after_item:=newr.coord_items->i;
  IF jsonb_typeof(after_item) IS DISTINCT FROM 'object' OR after_item-ARRAY['source_id','who_id','who','project_id','what','by']<>'{}'
    OR COALESCE(after_item->>'source_id','') !~ '^[A-Za-z0-9_-]{1,200}$'
    OR (SELECT count(*) FROM jsonb_array_elements(newr.coord_items) c WHERE c->>'source_id'=after_item->>'source_id')<>1
    OR NOT COALESCE(after_item->>'project_id'=ANY(ids),false) OR COALESCE(after_item->>'who_id','') IN ('',actor)
    OR jsonb_typeof(after_item->'what') IS DISTINCT FROM 'string' OR length(btrim(after_item->>'what')) NOT BETWEEN 1 AND 10000
    OR EXISTS(SELECT 1 FROM unnest(ids) project WHERE NOT EXISTS(SELECT 1 FROM app_private.project_people(project) p
       WHERE p.user_id=after_item->>'who_id' AND p.name=after_item->>'who')) THEN
   RAISE EXCEPTION '新增协调的来源、项目、接收人或内容无效' USING ERRCODE='23514'; END IF;
  allowed_fields:=array_append(allowed_fields,'coord_items.'||i||'.what');
 END LOOP;
 IF newr.coord_items IS DISTINCT FROM oldr.coord_items THEN
  IF newr.coord IS DISTINCT FROM (SELECT string_agg((v->>'who')||'：'||(v->>'what'),E'\n' ORDER BY n) FROM jsonb_array_elements(newr.coord_items) WITH ORDINALITY x(v,n))
   THEN RAISE EXCEPTION '协调摘要与明细不一致' USING ERRCODE='23514'; END IF;
 ELSIF newr.coord IS DISTINCT FROM oldr.coord THEN RAISE EXCEPTION '已送达协调摘要不可替换' USING ERRCODE='P5202';
 END IF;
 IF jsonb_typeof(newr.rich_text) IS DISTINCT FROM 'object' OR newr.rich_text-ARRAY['v','fields']<>'{}' OR
    (newr.rich_text<>'{}' AND (newr.rich_text->'v' IS DISTINCT FROM '1'::jsonb OR jsonb_typeof(newr.rich_text->'fields') IS DISTINCT FROM 'object'))
 THEN RAISE EXCEPTION '报告文字格式无效' USING ERRCODE='23514'; END IF;
 FOR delta IN SELECT COALESCE(o.key,n.key) AS key,n.value FROM jsonb_each(COALESCE(oldr.rich_text->'fields','{}')) o
  FULL JOIN jsonb_each(COALESCE(newr.rich_text->'fields','{}')) n ON n.key=o.key WHERE o.value IS DISTINCT FROM n.value LOOP
  IF NOT delta.key=ANY(allowed_fields) THEN RAISE EXCEPTION '已销项证据及固定正文的格式不可改动' USING ERRCODE='P5202'; END IF;
  IF delta.value IS NULL THEN CONTINUE; END IF;
  ops:=delta.value->'ops';path:=string_to_array(delta.key,'.');
  rendered:=jsonb_build_object('biz',newr.biz,'coord_items',newr.coord_items)#>>path;
  IF jsonb_typeof(delta.value)<>'object' OR delta.value-ARRAY['ops']<>'{}' OR jsonb_typeof(ops) IS DISTINCT FROM 'array'
    OR jsonb_array_length(ops)>2000 OR EXISTS(SELECT 1 FROM jsonb_array_elements(ops) o WHERE
       jsonb_typeof(o)<>'object' OR o-ARRAY['insert','attributes']<>'{}' OR jsonb_typeof(o->'insert') IS DISTINCT FROM 'string'
       OR o?'attributes' AND (jsonb_typeof(o->'attributes')<>'object' OR (o->'attributes')-ARRAY['bold','color']<>'{}'
        OR o->'attributes'?'bold' AND o->'attributes'->'bold'<>'true' OR o->'attributes'?'color' AND o->'attributes'->>'color' IS DISTINCT FROM '#d81e06'))
    OR rendered IS DISTINCT FROM (SELECT COALESCE(string_agg(v->>'insert','' ORDER BY n),'') FROM jsonb_array_elements(ops) WITH ORDINALITY x(v,n))
   THEN RAISE EXCEPTION '修订文字与加粗标红格式不一致' USING ERRCODE='23514'; END IF;
 END LOOP;
 INSERT INTO app_private.weekly_collaboration_operations(project_id,line,week,operation_id,actor_id,actor_name,kind,revision,payload_hash)
 VALUES(d.project_id,d.line,d.week,id,actor,actor_name,'amend',d.revision+1,request_hash);
 UPDATE app_private.weekly_collaboration_drafts w SET revision=d.revision+1,published_revision=d.revision
 WHERE (w.project_id,w.line,w.week)=(d.project_id,d.line,d.week) AND w.revision=d.revision;
END;
$$;
REVOKE ALL ON FUNCTION app_private.guard_weekly_amendment(public.reports,public.reports,app_private.weekly_collaboration_drafts,jsonb) FROM PUBLIC,app_runtime;

CREATE OR REPLACE FUNCTION app_private.guard_weekly_collaboration_report()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target_week date; calendar_week date; draft app_private.weekly_collaboration_drafts%ROWTYPE;
BEGIN
 IF NEW.line<>'综合' THEN
  IF TG_OP='UPDATE' THEN
   target_week:=app_private.weekly_collaboration_existing_report_week(OLD.period,OLD.submitted_at);
  ELSE
   calendar_week:=app_private.report_week_start(NEW.period,NEW.submitted_at);
   IF calendar_week IS NULL AND NEW.project_id='hf' AND NEW.line='设计部' THEN
    RAISE EXCEPTION '弘坊设计部周报需要有效的报告周' USING ERRCODE='P3801';
   END IF;
   target_week:=app_private.weekly_collaboration_existing_report_week(NEW.period,NEW.submitted_at);
  END IF;
  PERFORM app_private.lock_weekly_collaboration_write(NEW.project_id,NEW.line,target_week);
  SELECT * INTO draft FROM app_private.weekly_collaboration_drafts d
   WHERE d.project_id=NEW.project_id AND d.line=NEW.line AND d.week=target_week;
  IF FOUND THEN
   IF TG_OP='UPDATE' AND NULLIF(current_setting('app.weekly_amend_request',true),'') IS NOT NULL THEN
    PERFORM app_private.guard_weekly_amendment(OLD,NEW,draft,current_setting('app.weekly_amend_request')::jsonb);
    RETURN NEW;
   END IF;
   -- An original unscoped historical record cannot acquire the merged scope.
   IF TG_OP='UPDATE' AND OLD.report_scope_id IS DISTINCT FROM draft.report_scope_id
    AND OLD.biz->'weekly_collaboration' IS NULL AND NEW.biz->'weekly_collaboration' IS NULL THEN
    RETURN NEW;
   END IF;
   IF TG_OP='INSERT' AND calendar_week=target_week
    AND app_private.weekly_collaboration_submission(to_jsonb(NEW),target_week,false) THEN
    RETURN NEW;
   END IF;
   RAISE EXCEPTION '该项目专业本周已启用协同，请由负责人在本期填报中统一提交' USING ERRCODE='P3801';
  END IF;
 END IF;
 IF NEW.biz ? 'weekly_collaboration' THEN
  RAISE EXCEPTION '协同提交标记只能由本期填报的协同功能生成' USING ERRCODE='P3801';
 END IF;
 RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.guard_weekly_collaboration_report() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app_private.amend_weekly_collaboration_report(
 pid text,module text,scope_id text,target_week date,target_report_id bigint,expected_revision integer,operation_id uuid,proposed jsonb,request_hash text)
RETURNS public.reports LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE d app_private.weekly_collaboration_drafts%ROWTYPE; oldr public.reports%ROWTYPE; saved public.reports%ROWTYPE; prior record;
BEGIN
 IF expected_revision IS NULL OR expected_revision<1 OR operation_id IS NULL OR proposed IS NULL OR
   jsonb_typeof(proposed)<>'object' OR proposed-ARRAY['biz','coord_items','coord','rich_text']<>'{}'
   OR NOT proposed ?& ARRAY['biz','coord_items','coord','rich_text'] OR jsonb_typeof(proposed->'biz') IS DISTINCT FROM 'object'
   OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION '修订内容或版本格式无效' USING ERRCODE='23514'; END IF;
 PERFORM app_private.lock_weekly_collaboration_write(pid,module,target_week);
 PERFORM pg_advisory_xact_lock(hashtextextended('report-evidence:'||target_report_id::text,0));
 SELECT w.* INTO d FROM app_private.weekly_collaboration_drafts w WHERE (w.project_id,w.line,w.week)=(pid,module,target_week) FOR UPDATE;
 IF NOT FOUND OR d.submitter_id IS DISTINCT FROM auth.uid() OR d.report_scope_id IS DISTINCT FROM scope_id OR
  app_private.weekly_collaboration_room_access(auth.uid(),pid,module,scope_id,target_week)<>'member'
 THEN RAISE EXCEPTION '仅原提交负责人可修订当前周报' USING ERRCODE='42501'; END IF;
 IF d.published_report_id IS DISTINCT FROM target_report_id OR target_report_id IS NULL OR
   d.week<>date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date
 THEN RAISE EXCEPTION '正式报告或周期已变化' USING ERRCODE='P5201'; END IF;
 SELECT r.* INTO oldr FROM public.reports r WHERE r.id=target_report_id FOR UPDATE;
 IF NOT FOUND OR (oldr.project_id,oldr.line,oldr.author_id) IS DISTINCT FROM (pid,module,auth.uid())
   OR oldr.report_scope_id IS DISTINCT FROM scope_id THEN RAISE EXCEPTION '正式报告原归属已变化' USING ERRCODE='P5201'; END IF;
 SELECT op.actor_id,op.kind,op.payload_hash INTO prior FROM app_private.weekly_collaboration_operations op
  WHERE (op.project_id,op.line,op.week,op.operation_id)=(pid,module,target_week,$7);
 IF FOUND THEN
  IF (prior.actor_id,prior.kind,prior.payload_hash) IS NOT DISTINCT FROM (auth.uid(),'amend'::text,request_hash) THEN RETURN oldr; END IF;
  RAISE EXCEPTION '该操作编号已使用' USING ERRCODE='P5201';
 END IF;
 IF d.revision<>expected_revision THEN RAISE EXCEPTION '报告已更新，请刷新后再修订' USING ERRCODE='P5201'; END IF;
 PERFORM set_config('app.weekly_amend_request',jsonb_build_object('report_id',target_report_id,'revision',expected_revision,
  'operation_id',operation_id,'request_hash',request_hash)::text,true);
 UPDATE public.reports SET biz=jsonb_set(proposed->'biz','{weekly_collaboration}',jsonb_build_object('week',to_char(d.week,'YYYY-MM-DD'),'revision',d.revision)),
  rich_text=proposed->'rich_text',coord_items=proposed->'coord_items',coord=proposed->>'coord'
 WHERE id=target_report_id RETURNING * INTO saved;
 PERFORM set_config('app.weekly_amend_request','',true);
 IF NOT FOUND OR saved.id IS NULL THEN RAISE EXCEPTION '无权修订此报告' USING ERRCODE='42501'; END IF;
 RETURN saved;
END;
$$;
REVOKE ALL ON FUNCTION app_private.amend_weekly_collaboration_report(text,text,text,date,bigint,integer,uuid,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.amend_weekly_collaboration_report(text,text,text,date,bigint,integer,uuid,jsonb,text) TO app_runtime;
COMMIT;
