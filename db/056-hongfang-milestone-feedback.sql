BEGIN;

CREATE TABLE IF NOT EXISTS app_private.hongfang_milestone_feedback (
 milestone_id bigint NOT NULL CHECK (milestone_id>0),
 week_start date NOT NULL CHECK (extract(isodow FROM week_start)=1),
 line text NOT NULL CHECK (length(line) BETWEEN 1 AND 100),
 author_id text NOT NULL,
 author_name text NOT NULL,
 revision integer NOT NULL CHECK (revision>0),
 progress text NOT NULL CHECK (length(progress)<=12000),
 blocker text NOT NULL CHECK (length(blocker)<=12000),
 saved_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (milestone_id,week_start,line,author_id,revision)
);
-- Source and author IDs remain on old feedback if a baseline or a profile is retired.
CREATE INDEX IF NOT EXISTS hongfang_milestone_feedback_line_week
 ON app_private.hongfang_milestone_feedback (line,week_start DESC);

CREATE OR REPLACE FUNCTION app_private.hongfang_feedback_read(target_line text,target_week date)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app_private.management_read_project_allowed('hf') OR (
  app_private.can_read_project('hf') AND (
   app_private.has_approved_role(ARRAY['ops','president','pzo']) OR
   app_private.weekly_collaboration_room_access(auth.uid(),'hf',target_line,NULL,target_week) IN ('member','unconfigured')
  ));
$$;

CREATE OR REPLACE FUNCTION app_private.hongfang_feedback_write(target_line text,target_week date)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app_private.can_write_report('hf',target_line,auth.uid()) AND CASE
  WHEN target_week=date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date THEN
   app_private.weekly_collaboration_room_access(auth.uid(),'hf',target_line,NULL,target_week) IN ('member','unconfigured')
  WHEN target_week=date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date+7 THEN
   app_private.weekly_collaboration_room_access(auth.uid(),'hf',target_line,NULL,target_week)='member'
  ELSE false END;
$$;

ALTER TABLE app_private.hongfang_milestone_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_private.hongfang_milestone_feedback FROM PUBLIC;
GRANT SELECT, INSERT ON app_private.hongfang_milestone_feedback TO app_runtime;
DROP POLICY IF EXISTS hongfang_feedback_read ON app_private.hongfang_milestone_feedback;
CREATE POLICY hongfang_feedback_read ON app_private.hongfang_milestone_feedback FOR SELECT TO app_runtime
 USING (app_private.hongfang_feedback_read(line,week_start));
DROP POLICY IF EXISTS hongfang_feedback_add ON app_private.hongfang_milestone_feedback;
CREATE POLICY hongfang_feedback_add ON app_private.hongfang_milestone_feedback FOR INSERT TO app_runtime
 WITH CHECK (author_id=auth.uid() AND app_private.hongfang_feedback_write(line,week_start)
  AND author_name=(SELECT p.name FROM public.profiles p WHERE p.user_id=auth.uid())
  AND EXISTS (SELECT 1 FROM public.milestones m WHERE m.id=hongfang_milestone_feedback.milestone_id
    AND m.project_id='hf' AND m.biz_line=hongfang_milestone_feedback.line));

-- Colleagues see the effective node state without receiving another applicant's
-- completion request, evidence, or review notes. The API checks current source
-- validity using the same fingerprint contract as project-plan statistics.
CREATE OR REPLACE FUNCTION app_private.hongfang_milestone_approvals(target_line text,target_week date)
RETURNS TABLE (milestone_id text,request_type text,source_version text,title text,what text,due text,
 source_owner text,requested_due text,completion_date text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.id::text,r.request_type,r.source_version,r.title,r.what,r.due,r.source_snapshot->>'who_id',
  r.requested_due::text,r.completion_date::text
 FROM public.completion_requests r JOIN public.milestones m ON r.source_key='milestone:hf:'||m.id::text
 WHERE r.project_id='hf' AND r.kind='milestone' AND r.status='approved' AND m.project_id='hf'
  AND (target_line='' OR m.biz_line=target_line OR target_line='__unassigned__' AND COALESCE(m.biz_line,'')='')
  AND app_private.hongfang_feedback_read(target_line,target_week)
 ORDER BY r.approved_at DESC,r.id DESC;
$$;

REVOKE ALL ON FUNCTION app_private.hongfang_feedback_read(text,date),app_private.hongfang_feedback_write(text,date),
 app_private.hongfang_milestone_approvals(text,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.hongfang_feedback_read(text,date),app_private.hongfang_feedback_write(text,date),
 app_private.hongfang_milestone_approvals(text,date) TO app_runtime;

COMMIT;
