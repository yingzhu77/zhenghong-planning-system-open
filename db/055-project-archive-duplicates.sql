BEGIN;

ALTER TABLE app_private.project_archive_items ADD COLUMN IF NOT EXISTS duplicate_of uuid;
CREATE UNIQUE INDEX IF NOT EXISTS project_archive_items_id_project ON app_private.project_archive_items (id, project_id);
CREATE INDEX IF NOT EXISTS project_archive_items_duplicate ON app_private.project_archive_items (duplicate_of, project_id)
 WHERE duplicate_of IS NOT NULL;

ALTER TABLE app_private.project_archive_items
 DROP CONSTRAINT IF EXISTS project_archive_items_duplicate_check,
 DROP CONSTRAINT IF EXISTS project_archive_items_duplicate_fk,
 DROP CONSTRAINT IF EXISTS project_archive_items_published_file_check;
ALTER TABLE app_private.project_archive_items
 ADD CONSTRAINT project_archive_items_duplicate_check
  CHECK (duplicate_of IS NULL OR (id<>duplicate_of AND project_id IS NOT NULL AND status='missing_original')),
 ADD CONSTRAINT project_archive_items_duplicate_fk
  FOREIGN KEY (duplicate_of, project_id) REFERENCES app_private.project_archive_items(id, project_id),
 ADD CONSTRAINT project_archive_items_published_file_check CHECK (
  (status='available' AND file_variant IS NOT NULL
   AND file_variant=CASE WHEN requires_redaction THEN 'redacted' ELSE 'ordinary' END
   AND storage_key IS NOT NULL
   AND (storage_key IN ('project-archive/'||id||'.pdf','project-archive/'||id||'.png','project-archive/'||id||'.jpg')
    OR (file_variant='ordinary' AND storage_key IN ('project-archive/'||id||'-original.pdf',
     'project-archive/'||id||'-original.png','project-archive/'||id||'-original.jpg','project-archive/'||id||'-original.ofd')))
   AND file_sha256 IS NOT NULL AND file_sha256 ~ '^[a-f0-9]{64}$')
  OR (status<>'available' AND file_variant IS NULL AND storage_key IS NULL AND file_sha256 IS NULL)
 );

COMMIT;
