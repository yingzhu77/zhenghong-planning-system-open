import { createHash, randomUUID } from 'node:crypto';
import { withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const monthPattern = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/;
const digest = data => createHash('sha256').update(data).digest('hex');
const invalid = () => new HttpError(400,'请核对项目、月份和导入诊断号。','invalid_import_diagnostic');
const conflict = () => new HttpError(409,'导入预览与本次保存不一致，请重新核对文件与保存批次。','import_diagnostic_changed');
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
const fields = 'id,actor_id,project_id,report_scope_id,months,file_name,file_sha256,created_at,operation_id,saved_at,withdrawn_at,failure_code';

function contentHash(item) {
  return digest(JSON.stringify([item.mod.trim(),item.name.trim(),item.due || '']));
}

function previewRow(row, originId) {
  let name = row.name;
  for (const [heading,value] of [['完成标准',row.standard],['原表完成时间',row.due_note]]) {
    const suffix = '\n'+heading+'：'+(value || '').trim();
    if (value?.trim() && !name.includes(suffix)) name += suffix;
  }
  const refs = Object.values(row.source_refs || {}).flat().filter(Boolean);
  const actual=row.actual_due || row.actual_due_note;
  const progress=(row.progress || '')+(actual?((row.progress?'\n':'')+'原表实际完成时间：'+actual):'');
  return {id:originId, sheet:row.source.sheet, row:row.source.row, cell:row.source.cell,
    refs:[...new Set(refs.map(ref => ref.split('!').at(-1)))], line:row.line || row.line_hint || '',
    owner_id:row.owner_id || null, match:row.match_status, content_hash:contentHash({...row,name}),progress_hash:digest(progress.trim()),
    warnings:(row.warnings || []).filter(warning => warning.code).map(warning => warning.code)};
}

function previewData(document, id) {
  const batches = document.batches || [document];
  return batches.map((batch, part) => {
    const rows = batch.rows.map((row,index) => {
      const origin = 'xl_'+id+'_'+part+'_'+index;
      row.import_source_id = origin;
      return previewRow(row,origin);
    });
    const pending=new Map();
    for (const row of rows) if (!row.owner_id) pending.set(row.sheet,(pending.get(row.sheet) || 0)+1);
    const sheets = batch.sheets.map(sheet => ({name:sheet.name,pending:pending.get(sheet.name) || 0, reason:sheet.reason, rows:sheet.rows,
      ignored_empty:sheet.ignored_empty, months:[...new Set(sheet.month_blocks.map(block => block.month))]}));
    const warnings = batch.warnings.map(({code,message,source}) => ({code,message,source}));
    return {month:batch.month,sheets,rows,warnings};
  });
}

export async function recordImportPreview(pool,user,scope,document,elapsedMs) {
  const id = randomUUID(), batches = previewData(document,id);
  const preview = {batches,elapsed_ms:elapsedMs,unassigned:(document.unassigned_regions || []).map(({sheet,bounds}) => ({sheet,bounds}))};
  await withIdentity(pool,user.id,client => client.query(`INSERT INTO app_private.admin_import_diagnostics
    (id,actor_id,project_id,report_scope_id,months,file_name,file_sha256,preview)
    VALUES($1,auth.uid(),$2,$3,$4,$5,$6,$7::jsonb)`,[id,scope.project_id,scope.report_scope_id || null,batches.map(batch=>batch.month),
    document.source.name,document.source.sha256,JSON.stringify(preview)]));
  return Object.assign(document,{diagnostic_id:id});
}

export async function recordImportFailure(pool,user,scope,query,bytes,error) {
  if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500 || [401,403,499].includes(error.status)
    || !label(scope.project_id) || scope.report_scope_id!=null && !label(scope.report_scope_id) || !monthPattern.test(query.month)) return;
  const months = [query.month], id = randomUUID();
  if (query.include_next === '1') {
    const next = new Date(query.month+'-01T00:00:00Z');
    next.setUTCMonth(next.getUTCMonth()+1);
    months.push(next.toISOString().slice(0,7));
  }
  const name=typeof query.name==='string' && query.name.length<=255 && !/[\\/\u0000-\u001f\u007f]/.test(query.name) ? query.name : '月度计划.xlsx';
  const saved = await withIdentity(pool,user.id,client => client.query(`INSERT INTO app_private.admin_import_diagnostics
    (id,actor_id,project_id,report_scope_id,months,file_name,file_sha256,preview,failure_code)
    SELECT $1,auth.uid(),p.id,$3,$4,$5,$6,$8::jsonb,$7 FROM public.projects p
    WHERE p.id=$2 AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM app_private.report_scopes s WHERE s.id=$3 AND s.anchor_project_id=p.id))
    RETURNING id`,[id,scope.project_id,scope.report_scope_id || null,months,name,digest(bytes),error.code,JSON.stringify({batches:[],reason:error.message})]));
  if (saved.rows.length) error.message += '（诊断号 '+id+'）';
}

// Executed inside the existing plan-save transaction. A failed or concurrent
// association rolls the entire save back. Older clients do not supply an id.
export async function carriedPlanSourceIds(client,plans) {
  const ids=plans.map(plan=>plan.expected_plan_id).filter(Boolean);
  if (!ids.length) return new Map();
  const {rows}=await client.query('SELECT id,items FROM public.monthly_plans WHERE id=ANY($1::uuid[])',[ids]);
  const saved=new Map(rows.map(row=>[row.id,new Set(row.items.map(item=>item.source_id))]));
  return new Map(plans.map(plan=>[JSON.stringify([plan.project_id,plan.report_scope_id,plan.line,plan.owner_id,plan.month]),saved.get(plan.expected_plan_id)]));
}
export async function linkImportSave(client, user, id, result, carried) {
  if (typeof id!=='string' || !uuid.test(id)) throw invalid();
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('import-diagnostic:'||$1,0))",[id]);
  const {rows:[record]}=await client.query(`SELECT actor_id,project_id,report_scope_id,preview,operation_id,failure_code
    FROM app_private.admin_import_diagnostics WHERE id=$1`,[id]);
  if (!record || record.actor_id!==user.id || record.failure_code) throw conflict();
  if (record.operation_id) {
    if (record.operation_id!==result.operation_id || !result.replayed) throw conflict();
    return;
  }
  if (result.replayed) throw conflict();
  const origins = new Map(record.preview.batches.flatMap(batch=>batch.rows.map(row=>[row.id,{month:batch.month,row}])));
  const destinations = {};
  for (const [kind,records] of [['plan',result.plans || []],['summary',result.summaries || []]]) for (const entry of records) {
    const month = (entry.month || entry.plan_month).slice(0,7);
    if (entry.project_id!==record.project_id || (entry.report_scope_id || null)!==record.report_scope_id
      || !record.preview.batches.some(batch=>batch.month===month)) throw conflict();
    let matches=0;
    for (const item of entry.items) {
      const origin = origins.get(item.source_id);
      if (!origin) {
        const key=JSON.stringify([entry.project_id,entry.report_scope_id || null,entry.line,entry.owner_id || entry.confirmed_by,month]);
        if (kind==='plan' && carried.get(key)?.has(item.source_id)) continue;
        throw conflict();
      }
      if (origin.month!==month) throw conflict();
      const assigned = destinations[item.source_id] ||= {line:entry.line,owner_id:entry.owner_id || entry.confirmed_by,
        owner_name:entry.owner_name || entry.confirmed_name};
      if (assigned[kind] || assigned.line!==entry.line || assigned.owner_id!==(entry.owner_id || entry.confirmed_by)) throw conflict();
      assigned[kind]=entry.id;
      assigned.edited = !!(assigned.edited || origin.row.content_hash!==contentHash(item)
        || kind==='summary' && origin.row.progress_hash!==digest(item.progress.trim()));
      matches++;
    }
    if (!matches) throw conflict();
  }
  const updated=await client.query(`UPDATE app_private.admin_import_diagnostics SET operation_id=$2,
    destinations=$3::jsonb,saved_at=now() WHERE id=$1 AND operation_id IS NULL RETURNING id`,
  [id,result.operation_id,JSON.stringify(destinations)]);
  if (!updated.rows.length) throw conflict();
}

export async function readImportDiagnostics(pool,user,query) {
  if (Object.keys(query).some(key=>!['id','project_id','report_scope_id','month','page'].includes(key))) throw invalid();
  return withIdentity(pool,user.id,async client=>{
    if (query.id!==undefined) {
      if (Object.keys(query).length!==1 || typeof query.id!=='string' || !uuid.test(query.id)) throw invalid();
      const {rows:[entry]}=await client.query(`SELECT ${fields},preview,destinations FROM app_private.admin_import_diagnostics WHERE id=$1`,[query.id]);
      if (!entry) throw new HttpError(404,'未找到导入诊断记录。','import_diagnostic_missing');
      for (const batch of entry.preview.batches) for (const row of batch.rows) {delete row.content_hash;delete row.progress_hash;}
      return entry;
    }
    const page=Number(query.page ?? 0);
    if (!label(query.project_id) || query.report_scope_id!==undefined && !label(query.report_scope_id)
      || !monthPattern.test(query.month) || !Number.isSafeInteger(page) || page<0 || page>100000) throw invalid();
    const {rows}=await client.query(`SELECT ${fields} FROM app_private.admin_import_diagnostics
      WHERE project_id=$1 AND report_scope_id IS NOT DISTINCT FROM $2 AND $3=ANY(months)
      ORDER BY created_at DESC,id DESC LIMIT 11 OFFSET $4`,[query.project_id,query.report_scope_id || null,query.month,page*10]);
    return {records:rows.slice(0,10),has_more:rows.length>10};
  });
}
