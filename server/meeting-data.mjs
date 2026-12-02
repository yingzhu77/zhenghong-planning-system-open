import { assertTable, withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';
import { MONTHLY_PLAN_COLUMNS, monthlyPlanMonth } from './monthly-plans.mjs';
import { MONTHLY_SUMMARY_SELECT } from './monthly-plan-summaries.mjs';
import { annotateReportProgress } from './reported-completions.mjs';
import { sanitizeSchemeRows } from './scheme-protection.mjs';

const invalid = () => { throw new HttpError(400, '会议项目或期间不正确', 'invalid_meeting_data'); };
function fields(body, allowed) {
  if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(key=>!allowed.includes(key))) invalid();
}
function projects(input) {
  if (!Array.isArray(input) || !input.length || input.length>200 || new Set(input).size!==input.length
      || input.some(id=>typeof id!=='string' || !id.trim() || id.length>200 || /[\u0000-\u001f\u007f]/.test(id))) invalid();
  return input;
}
function months(input) {
  if (input===undefined) return [];
  if (!Array.isArray(input) || input.length>2) invalid();
  for (const value of input) monthlyPlanMonth(value);
  return [...new Set(input)];
}
function readAsManager(pool,user,ids,read) {
  return withIdentity(pool,user.id,async client=>{
    const role=await client.query("SELECT app_private.has_approved_role(ARRAY['ops','president','pzo']) AS allowed");
    if (!role.rows[0].allowed) throw new HttpError(403,'当前账号无权查看计划总览','meeting_data_forbidden');
    if (ids) {
      const visible=await client.query('SELECT id FROM public.projects WHERE id=ANY($1::text[])',[ids]);
      if (visible.rows.length!==ids.length) throw new HttpError(403,'项目读取权限已变化，请重新选择','meeting_data_forbidden');
    }
    return read(client);
  },{repeatableReadOnly:true});
}

// The original report label (including old week numbers without a year) is
// interpreted relative to submission in Shanghai. Never infer it from today.
const weekOf = `COALESCE(scope_week,app_private.report_week_start(
  regexp_replace(regexp_replace(period,'[[:space:]]+',' ','g'),'第 *0*([0-9]{1,2}) *周','第\\1周'),submitted_at))`;
const selectedScope = `project_id=ANY($1::text[]) AND (report_scope_id IS NULL OR
  (project_id=ANY(scope_project_ids) AND scope_project_ids <@ $1::text[]))`;
const projectionColumns='id,project_id,period,scope_week,line,author_id,author_name,submitted_at,updated_at,biz,coord_items,coord,change_text,dev_text,projection,impact,speed_items,effect_items,next_items,rich_text,report_scope_id,scope_project_ids';

export function meetingPeriods(pool,user,body={}) {
  fields(body,['project_ids']);
  const ids=body.project_ids===undefined?null:projects(body.project_ids);
  return readAsManager(pool,user,ids,async client=>(await client.query(`
    SELECT DISTINCT ON (week) week::text,period FROM (
      SELECT ${weekOf} AS week,period,id FROM public.reports
      WHERE submitted_at IS NOT NULL ${ids?'AND '+selectedScope:''}
    ) periods WHERE week IS NOT NULL ORDER BY week DESC,id`,ids?[ids]:[])).rows);
}

export function meetingRows(pool,user,body,options={}) {
  fields(body,['project_ids','week','report_months','plan_months','summary_months','line','include_nodes','include_drawings','include_professions','view']);
  const ids=projects(body.project_ids),reportMonths=months(body.report_months);
  const planDates=months(body.plan_months).map(monthlyPlanMonth),summaryDates=months(body.summary_months).map(monthlyPlanMonth);
  const week=body.week ?? null,line=body.line ?? '';
  if (body.week!==undefined) {
    if (typeof week!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(week) || week.startsWith('0000')) invalid();
    const date=new Date(week+'T00:00:00Z');
    if (date.getUTCDay()!==1 || date.toISOString().slice(0,10)!==week) invalid();
  }
  if (typeof line!=='string' || line.length>200 || /[\u0000-\u001f\u007f]/.test(line)) invalid();
  for (const value of [body.include_nodes,body.include_drawings,body.include_professions]) if (value!==undefined && typeof value!=='boolean') invalid();
  if (body.view!==undefined && !['overview','projection'].includes(body.view)) invalid();
  const columns=body.view==='projection'?projectionColumns:assertTable('reports').join(',');
  if (!week && !reportMonths.length && !planDates.length && !summaryDates.length) invalid();
  return readAsManager(pool,user,ids,async client=>{
    const reports=week || reportMonths.length ? (await client.query(`
      SELECT ${columns} FROM public.reports r
      CROSS JOIN LATERAL (SELECT ${weekOf} AS first_day) w
      WHERE ${selectedScope} AND submitted_at IS NOT NULL AND ($2='' OR line=$2)
        -- Skip out-of-period ISO labels before interpreting legacy week numbers.
        -- Up to six days in the next month can belong to its preceding Monday.
        AND (scope_week IS NOT NULL OR period !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          OR period BETWEEN ($3::date)::text AND ($3::date+6)::text
          OR biz->>'monthly_plan_month'=ANY($4::text[])
          OR EXISTS (SELECT 1 FROM unnest($4::text[]) m WHERE period BETWEEN m||'-01'
              AND ((m||'-01')::date + interval '1 month 5 days')::date::text))
        AND (w.first_day=$3::date OR CASE WHEN biz->>'monthly_plan_month' ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
          THEN biz->>'monthly_plan_month' ELSE to_char(w.first_day,'YYYY-MM') END=ANY($4::text[]))
      ORDER BY array_position($1::text[],project_id),id`,[ids,line,week,reportMonths])).rows.map(annotateReportProgress) : [];
    // A historical report may refer to a confirmed plan from a different
    // month. Keep those exact references as well as the requested plan months.
    const references=new Set();
    for (const {biz} of reports) {
      const values=[biz?.monthly_plan_id,...(Array.isArray(biz?.monthly_plan_ids)?biz.monthly_plan_ids:[])];
      for (const value of values) if (typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) references.add(value);
    }
    const plans=planDates.length || references.size ? (await client.query(`
      SELECT ${MONTHLY_PLAN_COLUMNS} FROM public.monthly_plans WHERE ${selectedScope}
        AND ((plan_month=ANY($2::date[]) AND ($3='' OR line=$3)) OR id=ANY($4::uuid[]))
      ORDER BY array_position($1::text[],project_id),plan_month DESC,line,id`,[ids,planDates,line,[...references]])).rows : [];
    const summaries=summaryDates.length ? (await client.query(`
      SELECT ${MONTHLY_SUMMARY_SELECT} FROM public.monthly_plan_summaries WHERE ${selectedScope}
        AND plan_month=ANY($2::date[]) AND ($3='' OR line=$3)
      ORDER BY project_id,line,owner_id,plan_month`,[ids,summaryDates,line])).rows : [];
    const result={reports,plans,summaries};
    if (body.include_professions) {
      const {rows}=await client.query(`WITH authors AS (
          SELECT DISTINCT line,CASE WHEN report_scope_id IS NULL AND line='综合' THEN author_id END AS author
          FROM public.reports WHERE ${selectedScope} AND submitted_at IS NOT NULL
        ), professions AS (
          SELECT CASE WHEN a.line='综合' THEN p.discipline ELSE a.line END AS profession
            FROM authors a LEFT JOIN public.profiles p ON p.user_id=a.author
          UNION SELECT line FROM public.monthly_plans WHERE ${selectedScope}
        ) SELECT DISTINCT profession FROM professions WHERE nullif(btrim(profession),'') IS NOT NULL ORDER BY profession`,[ids]);
      result.professions=rows.map(row=>row.profession);
    }
    if (body.include_nodes) {
      result.nodes=(await client.query(`SELECT id,project_id,name,plan_date,forecast_date,is_key,discipline,
          biz_line,done,sort_order,rich_text,level,owner_name FROM public.milestones m
        WHERE project_id=ANY($1::text[]) AND EXISTS (SELECT 1 FROM public.projects j
          WHERE j.id=m.project_id AND j.baseline_plan_enabled) ORDER BY array_position($1::text[],project_id),id`,[ids])).rows;
    }
    if (body.include_drawings) {
      const {rows}=await client.query(`SELECT id,project_id,kind,name,path,url FROM public.project_drawings
        WHERE project_id=ANY($1::text[]) AND kind LIKE '项目总图%' ORDER BY array_position($1::text[],project_id),id`,[ids]);
      result.drawings=await sanitizeSchemeRows(client,'project_drawings',rows,options);
    }
    return result;
  });
}
