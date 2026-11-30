import { reportWeekStart, withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';
import { annotateReportProgress } from './reported-completions.mjs';
import { validateRichText } from './rich-text.mjs';
import { shanghaiDate, validProgressDate } from './progress-status.mjs';

const columns = {
  nodes: ['project_id','name','plan','forecast','prog'],
  items: ['project_id','mod','name','due','prog','blocker','actual_completion_date'],
  handover: ['project_id','to','what','due'],
  coord_items: ['project_id','who','what','by'],
  followups: ['project_id','title','what','due','effective_due','status','progress','owner_name','source_author','source_period','source_type']
};
const sections = Object.keys(columns);
const invalid = () => { throw new HttpError(400,'周报参考内容或填报范围不正确。','invalid_report_reference'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const shortText = (value,limit) => typeof value==='string' && value.length>0 && value.length<=limit && value===value.trim() && !value.includes('\u0000');
const richPath = /^(?:coord_items\.\d+\.what|biz\.(?:items\.\d+\.(?:mod|name|prog|blocker)|nodes\.\d+\.(?:name|prog)|handover\.\d+\.what|followups\.\d+\.(?:what|progress)))$/;

function requestScope(body,write) {
  if (!object(body) || !shortText(body.project_id,200) || write && !shortText(body.line,100)
    || body.report_scope_id!=null && !shortText(body.report_scope_id,200)
    || !/^20\d\d-\d\d-\d\d$/.test(body.week) || reportWeekStart(body.week)!==body.week) invalid();
  return write ? [body.project_id,body.line,body.report_scope_id ?? null,body.week] : [body.project_id,body.report_scope_id ?? null,body.week];
}

function reportBody(content) {
  const {nodes,items,handover,followups,coord_items,rich_text} = content;
  return {biz:{form_version:2,nodes,items,handover,followups},coord_items,rich_text:rich_text || {}};
}

function projectContent(input,strict) {
  const content = {};
  for (const section of sections) {
    const values = input[section] ?? [];
    if (!Array.isArray(values) || values.length>500) invalid();
    content[section]=values.map(value=>{
      if (!object(value) || strict && Object.keys(value).some(key=>!columns[section].includes(key))) invalid();
      const row={};
      for (const field of columns[section]) {
        const text=value[field];
        if (text==null) continue;
        if (typeof text!=='string' || text.includes('\u0000') || text.length>20000) invalid();
        if (strict && field==='actual_completion_date' && text && !validProgressDate(text,shanghaiDate())) invalid();
        row[field]=text;
      }
      return row;
    });
  }
  if (input.rich_text!=null) {
    if (!object(input.rich_text) || Object.keys(input.rich_text.fields ?? {}).some(path=>!richPath.test(path))) invalid();
    const rich=validateRichText('reports',input.rich_text,reportBody(content));
    if (Object.keys(rich.fields || {}).length) content.rich_text=rich;
  }
  return content;
}

function translate(error) {
  if (error.code==='42501') throw new HttpError(403,'当前账号无法查看或保存该填报范围的实时周报。','report_reference_forbidden');
  if (error.code==='P5101') throw new HttpError(409,'服务器上的周报或草稿已更新，请核对后重新保存。','report_reference_conflict');
  if (error.code==='23514') invalid();
  throw error;
}
const run = (pool,user,callback,readOnly=false) =>
  withIdentity(pool,user.id,callback,{repeatableReadOnly:readOnly}).catch(translate);

export async function referenceState(pool,user,body) {
  const scope=requestScope(body,true);
  return run(pool,user,async client=>{
    const row=(await client.query('SELECT revision,updated_at,status FROM app_private.own_live_report_reference($1,$2,$3,$4::date)',scope)).rows[0];
    return row ?? {revision:0,status:'editable',updated_at:null};
  });
}

export async function saveReference(pool,user,body) {
  const scope=requestScope(body,true);
  if (!Number.isSafeInteger(body.expected_revision) || body.expected_revision<0 || body.expected_revision>2147483646
    || Object.keys(body).some(key=>!['project_id','line','report_scope_id','week','expected_revision','rich_text',...sections].includes(key))) invalid();
  const content=projectContent(body,true);
  return run(pool,user,async client=>{
    const result=await client.query('SELECT revision,updated_at FROM app_private.save_live_report_reference($1,$2,$3,$4::date,$5,$6::jsonb)',
      [...scope,body.expected_revision,JSON.stringify(content)]);
    return {...result.rows[0],status:'editable'};
  });
}

async function roomContent(client,viewer,marker,collaboration) {
  await client.query("SELECT set_config('app.current_user_id',$1,true)",[marker.author_id]);
  let readFailed=false;
  try { return await collaboration.referenceBody(client,marker); }
  catch(error){ readFailed=true; throw error; }
  finally {
    try { await client.query("SELECT set_config('app.current_user_id',$1,true)",[viewer.id]); }
    catch(error){ if (!readFailed) throw error; } // An aborted transaction is rolled back by withIdentity.
  }
}

const submittedFields = 'id,project_id,period,author_id,author_name,line,submitted_at,updated_at,report_scope_id,scope_project_ids,biz,rich_text,node_items,change_text,dev_text,dev_level,dev_impact,impact,projection,speed_items,effect_items,next_items,commit_items,coord_items,coord,decision,node_name,node_plan,node_forecast,self_speed,self_effect';

async function addBaselineNodes(client,drafts,week) {
  if (!drafts.length) return;
  const scopeIds=[...new Set(drafts.flatMap(draft=>draft.scope_project_ids))];
  const projects=(await client.query('SELECT id FROM public.projects WHERE id=ANY($1::text[]) AND baseline_plan_enabled',[scopeIds])).rows;
  const ids=new Set(projects.map(project=>project.id));
  if (!ids.size) return;
  const { start, end }=(await client.query(`SELECT day::text AS start,((day+interval '1 month')::date-1)::text AS end
    FROM (SELECT greatest($1::date,least($1::date+6,(now() AT TIME ZONE 'Asia/Shanghai')::date)) AS day) filing`,[week])).rows[0];
  const nodes=(await client.query(`SELECT m.project_id,m.name,m.plan_date::text AS plan,m.forecast_date::text AS forecast,m.standard,
      CASE WHEN j.project_type='com' THEN btrim(m.biz_line) ELSE btrim(m.discipline) END AS profession
    FROM public.milestones m JOIN public.projects j ON j.id=m.project_id
    WHERE m.project_id=ANY($1::text[]) AND m.plan_date BETWEEN $2::date AND $3::date
      AND (j.project_type='com' OR m.is_key) ORDER BY m.plan_date,m.project_id,m.sort_order,m.id`,[[...ids],start,end])).rows;
  // Standalone legacy comprehensive reports use the author's assigned discipline.
  const people=new Map();
  for (const draft of drafts) {
    if (!draft.scope_project_ids.some(pid=>ids.has(pid))) continue;
    let discipline=draft.line;
    if (discipline==='综合' && !draft.report_scope_id) {
      if (!people.has(draft.project_id)) {
        const rows=(await client.query('SELECT user_id,discipline FROM app_private.project_people($1)',[draft.project_id])).rows;
        people.set(draft.project_id,new Map(rows.map(row=>[row.user_id,row.discipline])));
      }
      discipline=people.get(draft.project_id).get(draft.author_id);
    }
    draft.baseline_window={start,end};
    draft.baseline_nodes=nodes.filter(node=>draft.scope_project_ids.includes(node.project_id) && node.profession
      && (draft.report_scope_id && draft.line==='综合' || node.profession===discipline))
      .map(({profession,...node})=>node);
  }
}

export async function liveReferences(pool,user,body,collaboration) {
  const scope=requestScope(body,false);
  return run(pool,user,async client=>{
    // The database verifies the actual viewer, requested project and every
    // configured phase before issuing a marker. All reads share this snapshot.
    const markers=(await client.query(`SELECT m.*,m.week::text AS week,
        CASE WHEN m.kind='collaborative' THEN app_private.collaboration_monthly_draft_unavailable(
          m.project_id,m.line,m.report_scope_id,m.week,date_trunc('month',m.week)::date) ELSE false END AS month_unavailable
      FROM app_private.list_live_report_references($1,$2,$3::date) m`,scope)).rows;
    const access=(await client.query(`SELECT CASE WHEN $2::text IS NULL THEN ARRAY[j.id] ELSE s.project_ids END AS ids
      FROM public.projects j JOIN public.profiles p ON p.user_id=$3 AND p.role='pm' AND p.status='approved'
      LEFT JOIN app_private.report_scopes s ON s.id=$2 AND s.anchor_project_id=j.id
      WHERE j.id=$1 AND ($2 IS NULL OR app_private.can_read_report_scope(s.project_ids))`,[body.project_id,body.report_scope_id ?? null,user.id])).rows[0];
    if (!access?.ids?.length) throw new HttpError(403,'当前账号无法读取此填报范围。','report_reference_forbidden');
    const projectIds=access.ids;
    const submitted=(await client.query(`SELECT ${submittedFields} FROM public.reports
      WHERE author_id<>$1 AND submitted_at IS NOT NULL
      AND (project_id=ANY($2::text[]) OR scope_project_ids && $2::text[])
      AND COALESCE(scope_week,app_private.weekly_collaboration_existing_report_week(period,submitted_at))=$3::date
      ORDER BY line,author_name,updated_at DESC,id DESC`,[user.id,projectIds,body.week])).rows;
    const rows=submitted.map(report=>({...annotateReportProgress(report),scope_week:body.week,reference_status:'submitted'}));
    for (const marker of markers) {
      const collaborative=marker.kind==='collaborative';
      const raw=collaborative?await roomContent(client,user,marker,collaboration):marker.content;
      if (!raw) continue;
      const content=projectContent(raw,false), scopeIds=marker.scope_project_ids || [marker.project_id];
      if (sections.some(section=>content[section].some(row=>row.project_id && !scopeIds.includes(row.project_id)))) continue;
      if (!sections.some(section=>content[section].some(row=>Object.entries(row).some(([key,value])=>key!=='project_id' && value.trim())))) continue;
      rows.push({...reportBody(content),id:'draft:'+JSON.stringify([marker.project_id,marker.report_scope_id,marker.line,marker.author_id,marker.week]),
        project_id:marker.project_id,report_scope_id:marker.report_scope_id,scope_project_ids:scopeIds,line:marker.line,period:marker.week,scope_week:marker.week,
        author_id:marker.author_id,author_name:marker.author_name,updated_at:marker.updated_at,reference_status:'draft',source:collaborative?'collaboration':'personal'});
    }
    await addBaselineNodes(client,rows.filter(row=>row.reference_status==='draft'),body.week);
    return {rows};
  },true);
}
