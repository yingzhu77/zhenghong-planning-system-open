import * as Y from 'yjs';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './errors.mjs';
import { reportProgressEntries, shanghaiDate, validProgressDate } from './progress-status.mjs';
import { validateRichText } from './rich-text.mjs';

const fail=(status,message)=>{throw new HttpError(status,message,'weekly_amendment');};
const record=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const only=(row,keys)=>record(row) && Object.keys(row).every(key=>keys.includes(key));
const keyOf=entry=>JSON.stringify([entry.key,entry.ownerId]);

function entryFor(report,section,row) {
  return reportProgressEntries({...report,biz:{monthly_plan_id:report.biz.monthly_plan_id,
    monthly_plan_ids:report.biz.monthly_plan_ids,[section]:[row]}})[0];
}

export function amendmentState(report,info) {
  if (!report || !info?.can_amend || String(info.report_id)!==String(report.id)) return null;
  const locked=new Set(info.locked.map(row=>JSON.stringify([row.source_key,row.owner_id])));
  const indexes=section=>(report.biz?.[section] || []).flatMap((row,index)=>{
    const entry=entryFor(report,section,row);
    return !entry || locked.has(keyOf(entry)) ? [index] : [];
  });
  return {version:(report.history?.length || 0)+1,locked_items:indexes('items'),locked_followups:indexes('followups')};
}

export function validateAmendmentRequest(input) {
  if (!only(input,['project_id','line','report_scope_id','week','tab_id','operation_id','report_id','revision','report_version',
    'items','followups','coordination','attachment_ids'])) fail(400,'修订请求包含不支持的字段。');
  if (input.tab_id!==undefined && (typeof input.tab_id!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.tab_id)))
    fail(400,'协同页面标识不正确。');
  const id=String(input.report_id);
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id)>9223372036854775807n ||
    [input.revision,input.report_version].some(value=>!Number.isSafeInteger(value)||value<1||value>=2147483647))
    fail(400,'周报编号或修订版本不正确。');
  for (const [key,limit] of [['items',500],['followups',500],['coordination',500],['attachment_ids',20]]) {
    if (input[key]!==undefined && (!Array.isArray(input[key]) || input[key].length>limit)) fail(400,'修订内容的列表或数量不正确。');
  }
  return id;
}

function cellUpdate(saved,value,delta) {
  const doc=new Y.Doc();
  try {
    const text=doc.getText('content');
    if (saved) Y.applyUpdate(doc,Buffer.from(saved,'base64'));
    text.delete(0,text.length);
    text.applyDelta(delta?.ops || [{insert:value}],{sanitize:false});
    const bytes=Y.encodeStateAsUpdate(doc);
    if (bytes.length>65536) fail(400,'该单元格累计改动已达上限。');
    return Buffer.from(bytes).toString('base64');
  } finally {doc.destroy();}
}

// The official row is the source of truth. Apply sparse edits by index against
// its checked version and keep untouched rows and formatting byte-for-byte.
export function amendedBody(report,draft,scope,input,permissions,actor,additions) {
  const original={biz:report.biz,rich_text:report.rich_text,coord:report.coord,coord_items:report.coord_items};
  const proposed=structuredClone(original);
  const fields={...proposed.rich_text?.fields}, cells={...draft.cells};
  const feedback=structuredClone(draft.followup_feedback), outgoing=structuredClone(draft.outgoing_coordination);
  const changedEntries=new Set(), changedOwners=new Set();
  for (const [section,textKeys] of [['items',['prog','blocker']],['followups',['progress']]]) {
    const isItem=section==='items',seen=new Set(),locked=new Set(permissions['locked_'+section]);
    for (const patch of input[section] || []) {
      if (!only(patch,['index',...textKeys,isItem?'actual_completion_date':'status','rich_text']) ||
        !Number.isSafeInteger(patch.index) || patch.index<0 || !proposed.biz[section]?.[patch.index] || seen.has(patch.index))
        fail(400,'修订行号或可填字段不正确，请刷新后核对。');
      seen.add(patch.index);
      if (locked.has(patch.index)) fail(409,'该行已有销项依据或缺少稳定来源，须保留原文。');
      const row=proposed.biz[section][patch.index],prefix='biz.'+section+'.'+patch.index+'.';
      if (patch.rich_text!==undefined && (!only(patch.rich_text,['v','fields']) || patch.rich_text.v!==1 ||
        !only(patch.rich_text.fields,textKeys))) fail(400,'该修订行的文字格式字段不正确。');
      let changed=false;
      for (const key of textKeys) {
        const path=prefix+key,was=row[key],oldDelta=fields[path];
        if (Object.hasOwn(patch,key)) {
          const val=patch[key];
          if (typeof val!=='string' || val.includes('\u0000') || val.length>(isItem?12000:10000) ||
            key!=='blocker' && !val.trim()) fail(400,'请填写有效的进展或反馈内容。');
          row[key]=val;
        }
        if (patch.rich_text?.fields && Object.hasOwn(patch.rich_text.fields,key)) {
          const delta=patch.rich_text.fields[key];
          if (delta===null) delete fields[path]; else fields[path]=delta;
        } else if (row[key]!==was) delete fields[path];
        if (row[key]===was && isDeepStrictEqual(oldDelta,fields[path])) continue;
        if (fields[path]) validateRichText('reports',{v:1,fields:{[path]:fields[path]}},proposed);
        if (isItem) cells[row.source_id+':'+key]=cellUpdate(cells[row.source_id+':'+key],row[key],fields[path]);
        changed=true;
      }
      if (isItem && Object.hasOwn(patch,'actual_completion_date')) {
        const date=patch.actual_completion_date;
        if (date!=='' && !validProgressDate(date,shanghaiDate())) fail(400,'实际完成时间须为今天或之前的有效日期。');
        if ((row.actual_completion_date || '')!==date) {
          if (date) {row.actual_completion_date=date;cells[row.source_id+':actual_date']=date;}
          else {delete row.actual_completion_date;delete cells[row.source_id+':actual_date'];}
          changed=true;
        }
      }
      if (!isItem && Object.hasOwn(patch,'status')) {
        if (!['open','in_progress','completed'].includes(patch.status)) fail(400,'待办反馈状态不正确。');
        changed=changed || row.status!==patch.status;
        row.status=patch.status;
      }
      if (!changed) continue;
      if (!isItem) {
        row.filled_by=actor.id; row.filled_by_name=actor.name;
        const saved=feedback[row.owner_id]?.rows.find(item=>item.source_key===row.source_key);
        if (!saved) fail(409,'该承办反馈的共享稿来源已变化，请刷新后核对。');
        Object.assign(saved,{status:row.status,progress:row.progress,filled_by:actor.id,filled_by_name:actor.name});
        const docs={...saved.rich_text?.fields},doc=fields[prefix+'progress'];
        if (doc) docs.progress=doc; else delete docs.progress;
        if (Object.keys(docs).length) saved.rich_text={v:1,fields:docs}; else delete saved.rich_text;
        changedOwners.add(row.owner_id);
      }
      changedEntries.add(keyOf(entryFor(report,section,row)));
    }
  }
  for (const owner of changedOwners) feedback[owner].revision++;
  if (additions.length) {
    const old=proposed.coord_items || [],ids=new Set(old.map(row=>row.source_id));
    if (old.length+additions.length>500 || additions.some(row=>ids.has(row.source_id))) fail(400,'新增协调标识重复或超出本周事项数量上限。');
    proposed.coord_items=[...old,...additions.map(({rich_text,...row},index)=>{
      if (rich_text?.fields?.what) fields['coord_items.'+(index+old.length)+'.what']=rich_text.fields.what;
      return row;
    })];
    proposed.coord=proposed.coord_items.map(row=>row.who+'：'+row.what).join('\n');
    delete fields.coord;
    outgoing.rows.push(...additions); outgoing.revision++;
  }
  if (input.attachment_ids?.length) proposed.biz.attachments=[...new Set([...(proposed.biz.attachments || []),...input.attachment_ids])];
  if (!isDeepStrictEqual(fields,original.rich_text?.fields || {}))
    proposed.rich_text=validateRichText('reports',Object.keys(fields).length?{v:1,fields}:{},proposed);
  if (isDeepStrictEqual(original,proposed)) fail(400,'请修改至少一项内容后重提。');
  if ([cells,feedback,outgoing].some(value=>Buffer.byteLength(JSON.stringify(value))>2*1024*1024)) fail(400,'本周协同稿累计内容已达上限。');
  proposed.biz.weekly_collaboration={week:scope.week,revision:input.revision};
  return {proposed,cells,feedback,outgoing,changedEntries};
}
