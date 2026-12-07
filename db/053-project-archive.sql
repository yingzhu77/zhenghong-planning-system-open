BEGIN;

-- Archives publish approved metadata and one approved file, if available.
-- Original keys, source links and unreviewed extracted text stay outside this index.
CREATE TABLE IF NOT EXISTS app_private.project_archive_items (
 id uuid PRIMARY KEY,
 project_id text REFERENCES public.projects(id),
 title text NOT NULL CHECK(char_length(btrim(title)) BETWEEN 1 AND 200 AND title !~ '[[:cntrl:]]'),
 category text NOT NULL CHECK(char_length(btrim(category)) BETWEEN 1 AND 100 AND category !~ '[[:cntrl:]]'),
 coverage jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(coverage)='array' AND jsonb_array_length(coverage)<=100),
 aliases text[] NOT NULL DEFAULT '{}' CHECK(cardinality(aliases)<=50),
 credential_number text NOT NULL DEFAULT '' CHECK(char_length(credential_number)<=200),
 summary text NOT NULL DEFAULT '' CHECK(char_length(summary)<=1000),
 version text NOT NULL DEFAULT '' CHECK(char_length(version)<=100),
 status text NOT NULL CHECK(status IN ('available','missing_original','pending_redaction','ownership_pending')),
 requires_redaction boolean NOT NULL DEFAULT true,
 file_variant text,
 storage_key text UNIQUE,
 file_sha256 text,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(project_id IS NOT NULL OR status='ownership_pending'),
 CHECK(status<>'pending_redaction' OR requires_redaction),
 CHECK((status='available' AND file_variant IS NOT NULL
   AND file_variant=CASE WHEN requires_redaction THEN 'redacted' ELSE 'ordinary' END
   AND storage_key IS NOT NULL AND storage_key IN ('project-archive/'||id||'.pdf','project-archive/'||id||'.png','project-archive/'||id||'.jpg')
   AND file_sha256 IS NOT NULL AND file_sha256 ~ '^[a-f0-9]{64}$')
  OR (status<>'available' AND file_variant IS NULL AND storage_key IS NULL AND file_sha256 IS NULL))
);
CREATE INDEX IF NOT EXISTS project_archive_items_project ON app_private.project_archive_items(project_id,category);

CREATE TABLE IF NOT EXISTS app_private.project_archive_grants (
 user_id text PRIMARY KEY REFERENCES public.profiles(user_id) ON DELETE CASCADE,
 granted_by text NOT NULL,
 granted_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_private.project_archive_grant_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 user_id text NOT NULL,
 actor_id text NOT NULL,
 enabled boolean NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_private.project_archive_access_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project_id text NOT NULL,
 item_id uuid NOT NULL,
 actor_id text NOT NULL,
 file_sha256 text NOT NULL,
 action text NOT NULL CHECK(action IN ('preview','download')),
 created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON app_private.project_archive_items,app_private.project_archive_grants,
 app_private.project_archive_grant_events,app_private.project_archive_access_events FROM PUBLIC,app_runtime;
ALTER TABLE app_private.project_archive_items ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON app_private.project_archive_items TO app_runtime;

CREATE OR REPLACE FUNCTION app_private.project_archive_can_read(pid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT pid IS NOT NULL AND EXISTS (
  SELECT 1 FROM public.profiles p JOIN app_private.auth_users u ON u.user_id=p.user_id
  WHERE p.user_id=auth.uid() AND p.status='approved' AND NOT u.disabled AND (
   EXISTS (SELECT 1 FROM app_private.project_archive_grants g WHERE g.user_id=p.user_id)
   OR (p.role='viewer' AND p.viewer_access='materials' AND p.viewer_scope='all')
   OR (p.role='pzo' AND p.project_id=pid)
   OR EXISTS (SELECT 1 FROM public.project_members m WHERE m.user_id=p.user_id AND m.project_id=pid)
  )
 );
$$;

CREATE OR REPLACE FUNCTION app_private.project_archive_is_operator()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.profiles p JOIN app_private.auth_users u ON u.user_id=p.user_id
  WHERE p.user_id=auth.uid() AND p.status='approved' AND p.role='ops' AND NOT u.disabled
 );
$$;

DROP POLICY IF EXISTS project_archive_read ON app_private.project_archive_items;
CREATE POLICY project_archive_read ON app_private.project_archive_items FOR SELECT TO app_runtime
 USING(status<>'ownership_pending' AND app_private.project_archive_can_read(project_id));

CREATE OR REPLACE FUNCTION app_private.project_archive_projects()
RETURNS TABLE(id text,name text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p.id,p.name FROM public.projects p WHERE app_private.project_archive_can_read(p.id) ORDER BY p.name,p.id;
$$;

CREATE OR REPLACE FUNCTION app_private.project_archive_review()
RETURNS TABLE(id uuid,project_id text,project_name text,title text,category text,coverage jsonb,
 credential_number text,summary text,version text,status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT app_private.project_archive_is_operator() THEN RAISE EXCEPTION 'Archive review denied' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT i.id,i.project_id,p.name,i.title,i.category,i.coverage,
  i.credential_number,i.summary,i.version,i.status
 FROM app_private.project_archive_items i LEFT JOIN public.projects p ON p.id=i.project_id
 WHERE i.status='ownership_pending' ORDER BY i.title,i.id LIMIT 1001;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.list_project_archive_grants(target_user text)
RETURNS TABLE(user_id text,granted_by text,granted_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT app_private.project_archive_is_operator() THEN RAISE EXCEPTION 'Archive grant administration denied' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT g.user_id,g.granted_by,g.granted_at FROM app_private.project_archive_grants g
 WHERE target_user IS NULL OR target_user=g.user_id ORDER BY g.user_id;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.save_project_archive_grant(target_user text,grant_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE changed integer;
BEGIN
 IF target_user IS NULL OR btrim(target_user)='' OR grant_enabled IS NULL THEN
  RAISE EXCEPTION 'Invalid archive grant request' USING ERRCODE='23514';
 END IF;
 IF NOT app_private.project_archive_is_operator() THEN RAISE EXCEPTION 'Archive grant administration denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('project-archive-grant:'||target_user,0));
 IF NOT app_private.project_archive_is_operator() THEN RAISE EXCEPTION 'Archive grant administration denied' USING ERRCODE='42501'; END IF;
 IF grant_enabled THEN
  PERFORM 1 FROM public.profiles p JOIN app_private.auth_users u ON u.user_id=p.user_id
   WHERE p.user_id=target_user AND p.status='approved' AND NOT u.disabled FOR SHARE OF p,u;
  IF NOT FOUND THEN RAISE EXCEPTION 'Archive grant recipient unavailable' USING ERRCODE='42501'; END IF;
  INSERT INTO app_private.project_archive_grants(user_id,granted_by) VALUES(target_user,auth.uid()) ON CONFLICT(user_id) DO NOTHING;
 ELSE
  DELETE FROM app_private.project_archive_grants g WHERE g.user_id=target_user;
 END IF;
 GET DIAGNOSTICS changed = ROW_COUNT;
 IF changed>0 THEN
  INSERT INTO app_private.project_archive_grant_events(user_id,actor_id,enabled) VALUES(target_user,auth.uid(),grant_enabled);
 END IF;
 RETURN jsonb_build_object('user_id',target_user,'enabled',grant_enabled);
END;
$$;

CREATE OR REPLACE FUNCTION app_private.record_project_archive_access(item uuid,pid text,digest text,variant text,item_title text,access_action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO app_private.project_archive_access_events(project_id,item_id,actor_id,file_sha256,action)
 SELECT i.project_id,i.id,auth.uid(),i.file_sha256,access_action FROM app_private.project_archive_items i
 WHERE i.id=item AND i.project_id=pid AND i.status='available' AND i.file_sha256=digest
 AND i.file_variant=variant AND i.title=item_title AND app_private.project_archive_can_read(i.project_id);
 RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION app_private.project_archive_can_read(text),app_private.project_archive_is_operator(),
 app_private.project_archive_projects(),app_private.project_archive_review(),app_private.list_project_archive_grants(text),
 app_private.save_project_archive_grant(text,boolean),
 app_private.record_project_archive_access(uuid,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.project_archive_can_read(text),app_private.project_archive_projects(),
 app_private.project_archive_review(),app_private.list_project_archive_grants(text),app_private.save_project_archive_grant(text,boolean),
 app_private.record_project_archive_access(uuid,text,text,text,text,text) TO app_runtime;

COMMIT;
