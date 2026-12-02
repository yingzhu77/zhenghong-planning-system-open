BEGIN;

-- Project material search may publish these scalar fields across project boundaries.
-- Never serialize an unexpected object or array as an excerpt.
CREATE OR REPLACE FUNCTION app_private.material_search_scalar(record jsonb, field text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(record->field) IN ('string','number') THEN record->>field ELSE '' END
$$;
REVOKE ALL ON FUNCTION app_private.material_search_scalar(jsonb,text) FROM PUBLIC,app_runtime;

CREATE OR REPLACE FUNCTION app_private.project_material_search_records(selected_project text)
RETURNS TABLE(project_id text, project_name text, kind text, title text, content text,
  scope text, edition text, source text, source_page text, note text, status text,
  archive_id uuid, can_open_archive boolean, keywords text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('app.material_search_trial',true) IS DISTINCT FROM 'on'
     OR NOT EXISTS (SELECT 1 FROM public.profiles p JOIN app_private.auth_users u ON u.user_id=p.user_id
       WHERE p.user_id=auth.uid() AND p.status='approved' AND NOT u.disabled AND NOT u.must_change_password) THEN
    RAISE EXCEPTION 'Material search unavailable to this account' USING ERRCODE='42501';
  END IF;
  RETURN QUERY
  WITH schemes AS (
    SELECT p.id, p.name, m.fields->'scheme_catalog' AS catalog
    FROM public.projects p JOIN public.project_master m ON m.project_id=p.id
    WHERE (selected_project IS NULL OR p.id=selected_project)
      AND m.fields->'scheme_catalog'->'version'='1'::jsonb
  ), excerpts AS (
    SELECT s.*, f.fact
    FROM schemes s CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(s.catalog->'facts')='array' THEN s.catalog->'facts' ELSE '[]'::jsonb END) f(fact)
    WHERE jsonb_typeof(f.fact->'label')='string' AND btrim(f.fact->>'label')<>''
  )
  SELECT e.id,e.name,'fact'::text,e.fact->>'label',
    concat(coalesce(nullif(app_private.material_search_scalar(e.fact,'value'),''),'未载明'),app_private.material_search_scalar(e.fact,'unit')),
    coalesce(nullif(app_private.material_search_scalar(e.fact,'scope'),''),app_private.material_search_scalar(e.catalog,'scope')),
    app_private.material_search_scalar(e.catalog,'edition'),app_private.material_search_scalar(e.catalog->'source','name'),
    CASE WHEN app_private.material_search_scalar(e.fact,'page') ~ '^[1-9][0-9]{0,6}$' AND EXISTS(
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.catalog->'pages')='array' THEN e.catalog->'pages' ELSE '[]'::jsonb END) pg
      WHERE pg->>'page'=e.fact->>'page') THEN e.fact->>'page' ELSE '' END,
    app_private.material_search_scalar(e.fact,'note'),app_private.material_search_scalar(e.fact,'status'),NULL::uuid,false,
    app_private.material_search_scalar(e.fact,'group') FROM excerpts e
  UNION ALL
  SELECT s.id,s.name,'overview',coalesce(nullif(app_private.material_search_scalar(s.catalog,'kind'),''),'方案概况'),
    app_private.material_search_scalar(s.catalog,'summary'),app_private.material_search_scalar(s.catalog,'scope'),
    app_private.material_search_scalar(s.catalog,'edition'),app_private.material_search_scalar(s.catalog->'source','name'),
    '','','',NULL::uuid,false,'概况 概要 方案'
    FROM schemes s WHERE btrim(app_private.material_search_scalar(s.catalog,'summary'))<>''
  UNION ALL
  SELECT p.id,p.name,'archive',a.title,a.summary,
    (SELECT string_agg(concat_ws(' ',nullif(app_private.material_search_scalar(r,'phase'),''),
      nullif(app_private.material_search_scalar(r,'parcel'),''),
      (SELECT string_agg(b #>> '{}',' ') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'buildings')='array'
          THEN r->'buildings' ELSE '[]'::jsonb END) b WHERE jsonb_typeof(b)='string')),'；')
      FROM jsonb_array_elements(a.coverage) r),
    a.version,a.category,'',a.credential_number,a.status,a.id,app_private.project_archive_can_read(p.id),
    concat_ws(' ',array_to_string(a.aliases,' '),(SELECT string_agg(d.title,' ') FROM app_private.project_archive_items d
      WHERE d.duplicate_of=a.id AND d.project_id=a.project_id AND d.status<>'ownership_pending'))
  FROM app_private.project_archive_items a JOIN public.projects p ON p.id=a.project_id
  WHERE a.status<>'ownership_pending' AND a.duplicate_of IS NULL AND (selected_project IS NULL OR p.id=selected_project);
END;
$$;
REVOKE ALL ON FUNCTION app_private.project_material_search_records(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.project_material_search_records(text) TO app_runtime;
COMMIT;
