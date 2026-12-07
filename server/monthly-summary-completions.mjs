import { randomUUID } from 'node:crypto';
import { withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';
import { preloadCompletionDeadlines, resolveCompletionSource } from './completion-sources.mjs';
import { completionSourceSnapshot } from './completions.mjs';
import { recognizeProgress, shanghaiDate, validProgressDate } from './progress-status.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const id = /^[\w-]{1,200}$/;
const fail = (status, message) => { throw new HttpError(status, message, 'monthly_summary_completion'); };
const keyFor = (summary, match) => 'monthly:'+summary.project_id+':'+match.plan_id+':'+match.plan_item_id;
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))
    || typeof body.summary_id !== 'string' || !uuid.test(body.summary_id)) fail(400,'请选择有效的月度汇总。');
}

function assessment(item, month, today) {
  const text = item.progress.trim();
  const dateLine = /^\s*原表实际完成时间[：:]\s*(.+?)\s*$/gm;
  const labels = [...text.matchAll(dateLine)].map(match => match[1].trim());
  const progress = text.replace(dateLine,'').trim();
  const dates = [...new Set(labels.filter(value => !/^[-—/／无]*$/.test(value)))];
  const actual = dates.length === 1 && validProgressDate(dates[0],today) ? dates[0] : '';
  if (!progress) return {status:'missing',label:'缺少完成反馈',can_review:false,date:''};
  if (dates.some(value => /未完|未达/.test(value))) return {status:'incomplete',label:'原表记为未完成',can_review:false,date:''};
  if (dates.length && !actual) return {status:'date_conflict',label:'原表实际日期待更正',can_review:false,date:''};
  const monthEnd = month+'-'+new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).getUTCDate();
  const referenceDate = actual > monthEnd ? actual : monthEnd;
  const reportedOn = referenceDate > today ? today : referenceDate;
  const claim = {subject:item.name,progress,effectiveDue:item.due,actualDate:actual,reportedOn};
  const recognized = recognizeProgress(claim);
  if (recognized.status==='incomplete') {
    const target=/完成\s*(\d+(?:\.\d+)?)\s*%/.exec(item.name);
    const percentages=[...progress.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map(match=>Number(match[1]));
    if (target && percentages.length===1 && percentages[0]>=Number(target[1]) && /(?:完成|达到)\s*\d+(?:\.\d+)?\s*%/.test(progress)
      && recognizeProgress({...claim,progress:progress.replace(/\d+(?:\.\d+)?\s*%/,'100%')}).status!=='incomplete')
      return {status:'verify',label:'阶段目标须逐条核对',can_review:true,date:actual};
    return {status:'incomplete',label:'反馈含未完成工作',can_review:false,date:actual};
  }
  if (recognized.status==='date_conflict') return {status:'date_conflict',label:'正文与实际日期需核对',can_review:false,date:actual};
  if (recognized.completedOn && recognized.completedOn.slice(0,4)===month.slice(0,4))
    return {status:'recognized',label:'系统识别为整项完成，待管理员确定',can_review:true,date:recognized.completedOn};
  return {status:'verify',label:actual && actual.slice(0,4)!==month.slice(0,4)?'完成日期跨年，须核对原件':
    recognized.status==='awaiting_date'?'已报完成，待核实实际日期':'须核对完成标准和反馈',can_review:true,date:actual};
}

async function context(client,user,summaryId) {
  const role=(await client.query("SELECT app_private.has_approved_role(ARRAY['ops']) AS allowed")).rows[0];
  if (!role.allowed) fail(403,'仅管理员可办理月度销项。');
  const summary=(await client.query(`SELECT s.id,s.project_id,s.owner_id,s.owner_name,s.line,
    to_char(s.plan_month,'YYYY-MM') AS month,s.items FROM public.monthly_plan_summaries s
    WHERE s.id=$1 AND app_private.can_read_project(s.project_id)
    AND (s.report_scope_id IS NULL OR app_private.can_read_report_scope(s.scope_project_ids))`,[summaryId])).rows[0];
  if (!summary) fail(404,'原月度汇总已更新或不在可查范围，请刷新。');
  const matches=(await client.query('SELECT * FROM app_private.monthly_summary_plan_matches($1)',[summaryId])).rows;
  return {summary,matches};
}
async function statusRows(client,summary,keys) {
  return (await client.query(`SELECT id,source_key,status,source_version,request_type,completion_date::text AS completion_date,
    reviewer_name,source_snapshot->'monthly_summary_review' AS evidence FROM public.completion_requests
    WHERE owner_id=$1 AND source_key=ANY($2::text[]) AND (request_type='completion' OR status='pending')
    ORDER BY CASE WHEN request_type='completion' THEN 0 ELSE 1 END`,[summary.owner_id,keys])).rows;
}
export async function previewMonthlySummaryCompletions(pool,user,body) {
  fields(body,['summary_id']);
  return withIdentity(pool,user.id,async client=>{
    const {summary,matches}=await context(client,user,body.summary_id);
    const index=new Map(matches.map(match=>[match.summary_item_id,match]));
    const keys=matches.map(match=>keyFor(summary,match));
    const prior=await statusRows(client,summary,keys),cache=new Map(),rows=[];
    await preloadCompletionDeadlines(client,keys.map(source_key=>({source_key,owner_id:summary.owner_id})),cache);
    for (const item of summary.items) {
      const match=index.get(item.source_id);
      const row={summary_item_id:item.source_id,name:item.name,mod:item.mod,due:item.due,progress:item.progress,
        assessment:assessment(item,summary.month,shanghaiDate()),can_confirm:false};
      rows.push(row);
      if (!match) {row.match_label='未找到唯一对应的正式计划，请人工核对来源、分期和事项';continue;}
      const key=keyFor(summary,match);
      let source;
      try {source=await resolveCompletionSource(client,user,key,{forOwnerId:summary.owner_id,cache});}
      catch (error) {if (!(error instanceof HttpError) || ![403,404].includes(error.status)) throw error;
        row.match_label='原计划或提报权限已变化';continue;}
      Object.assign(row,{plan_id:match.plan_id,plan_item_id:match.plan_item_id,source_version:source.source_version,
        match_label:match.method==='identifier'?'事项标识及正文一致':'事项、模块、日期唯一一致',
        actual_project_id:source.source_project_id || '',plan_name:source.what,plan_due:source.due});
      const existing=prior.find(record=>record.source_key===key);
      if (existing) row.record=existing.status==='approved' && existing.source_version===source.source_version?
        '已销项 · '+existing.completion_date:'已有销项或审核记录，请到原审批查看';
      else row.can_confirm=row.assessment.can_review;
    }
    return {summary_id:summary.id,month:summary.month,line:summary.line,owner_name:summary.owner_name,rows};
  },{repeatableReadOnly:true});
}

export async function confirmMonthlySummaryCompletion(pool,user,body) {
  fields(body,['summary_id','summary_item_id','plan_id','plan_item_id','source_version','completion_date','confirmed','review_note']);
  if (body.confirmed!==true || typeof body.plan_id!=='string' || !uuid.test(body.plan_id)
    || typeof body.plan_item_id!=='string' || !id.test(body.plan_item_id) || typeof body.summary_item_id!=='string' || !id.test(body.summary_item_id)
    || !/^[a-f0-9]{64}$/.test(body.source_version || '') || !validProgressDate(body.completion_date,shanghaiDate())
    || typeof body.review_note!=='string' || body.review_note.length>1000 || body.review_note.includes('\0')) fail(400,'请核对事项、完成标准及有效实际日期。');
  return withIdentity(pool,user.id,async client=>{
    const {summary,matches}=await context(client,user,body.summary_id);
    const match=matches.find(row=>row.summary_item_id===body.summary_item_id && row.plan_id===body.plan_id && row.plan_item_id===body.plan_item_id);
    if (!match) fail(409,'未找到唯一对应的正式计划事项，请重新读取。');
    const item=summary.items.find(row=>row.source_id===match.summary_item_id);
    const assessmentResult=assessment(item,summary.month,shanghaiDate());
    const key=keyFor(summary,match),date=body.completion_date,note=body.review_note.trim();
    if (!assessmentResult.can_review || (assessmentResult.date && assessmentResult.date!==date)
      || assessmentResult.status==='verify' && !note) fail(400,'请核实原表实际日期和整项完成依据，需人工判定时请填写核对说明。');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['completion:'+key]);
    const source=await resolveCompletionSource(client,user,key,{forOwnerId:summary.owner_id});
    if (source.source_version!==body.source_version) fail(409,'计划事项已更新，请重新核对。');
    const [existing]=await statusRows(client,summary,[key]);
    if (existing) {
      if (existing.status==='approved' && existing.evidence?.summary_id===summary.id
        && existing.evidence.summary_item_id===item.source_id && existing.completion_date===date && existing.source_version===source.source_version)
        return {id:existing.id,status:'approved',replayed:true};
      fail(409,'该事项已有销项或审核记录，请查看原审批。');
    }
    const evidence={summary_id:summary.id,summary_item_id:item.source_id,plan_id:match.plan_id,
      recognition:assessmentResult.status,whole_item_confirmed:true};
    const snapshot={...completionSourceSnapshot(source),monthly_summary_review:evidence};
    const requestId=randomUUID();
    try {
      await client.query(`INSERT INTO public.completion_requests(id,source_key,source_version,project_id,kind,source_id,title,what,due,
        source_snapshot,owner_id,owner_name,completion_date,completion_note,status,review_note)
        VALUES($1,$2,$3,$4,'plan',$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,'approved',$14)`,
      [requestId,key,source.source_version,summary.project_id,match.plan_item_id,source.title,source.what,source.due || '',
        JSON.stringify(snapshot),summary.owner_id,summary.owner_name,date,item.progress,note]);
    } catch(error) {
      if (['P0002','23505','23514'].includes(error.code)) fail(409,'来源或审核记录已更新，请重新读取。');
      if (error.code==='42501') fail(403,'当前记录或提报归属已无法办理销项。');
      throw error;
    }
    return {id:requestId,status:'approved',replayed:false};
  });
}
