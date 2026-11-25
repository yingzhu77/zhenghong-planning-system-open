BEGIN;

CREATE OR REPLACE FUNCTION app_private.project_archive_can_read(pid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT pid IS NOT NULL AND EXISTS (
  SELECT 1 FROM public.profiles p JOIN app_private.auth_users u ON u.user_id=p.user_id
  WHERE p.user_id=auth.uid() AND p.status='approved' AND NOT u.disabled AND (
   p.role='ops'
   OR EXISTS (SELECT 1 FROM app_private.project_archive_grants g WHERE g.user_id=p.user_id)
   OR (p.role='viewer' AND p.viewer_access='materials' AND p.viewer_scope='all')
   OR (p.role='pzo' AND p.project_id=pid)
   OR EXISTS (SELECT 1 FROM public.project_members m WHERE m.user_id=p.user_id AND m.project_id=pid)
  )
 );
$$;

-- Keep approved editions and originals in distinct immutable files so an
-- existing edition stays readable until a new catalog entry is committed.
ALTER TABLE app_private.project_archive_items
 DROP CONSTRAINT IF EXISTS project_archive_items_check2,
 DROP CONSTRAINT IF EXISTS project_archive_items_published_file_check;
ALTER TABLE app_private.project_archive_items
 ADD CONSTRAINT project_archive_items_published_file_check CHECK (
  (status='available' AND file_variant IS NOT NULL
   AND file_variant=CASE WHEN requires_redaction THEN 'redacted' ELSE 'ordinary' END
   AND storage_key IS NOT NULL
   AND (storage_key IN ('project-archive/'||id||'.pdf','project-archive/'||id||'.png','project-archive/'||id||'.jpg')
    OR (file_variant='ordinary' AND storage_key IN ('project-archive/'||id||'-original.pdf',
     'project-archive/'||id||'-original.png','project-archive/'||id||'-original.jpg')))
   AND file_sha256 IS NOT NULL AND file_sha256 ~ '^[a-f0-9]{64}$')
  OR (status<>'available' AND file_variant IS NULL AND storage_key IS NULL AND file_sha256 IS NULL)
 );

COMMIT;
