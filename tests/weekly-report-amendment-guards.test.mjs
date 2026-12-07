import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import * as Y from 'yjs';
import {applyTestMigrations,initializedDatabase,testPool} from './helpers/pglite-pool.mjs';
import {withIdentity} from '../server/database.mjs';
import {createWeeklyCollaboration} from '../server/weekly-collaboration.mjs';
import {previewCompletion,requestCompletion} from '../server/completions.mjs';

function cellText(value) {
  const doc=new Y.Doc();
  try { doc.getText('content').insert(0,value,{bold:true}); return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'); }
  finally { doc.destroy(); }
}

test('052 preserves original self-referenced completion evidence and permits a guarded in-place revision',async t=>{
  const db=await initializedDatabase({through:51});t.after(()=>db.close());
  const admin=testPool(db,null),pool=testPool(db),service=createWeeklyCollaboration(pool);
  const migration=await readFile(new URL('../db/052-weekly-report-amendment.sql',import.meta.url),'utf8');
  const upgrade=async()=>{await db.exec('RESET ROLE');await db.exec(migration);};
  await upgrade();
  await applyTestMigrations(db,{after:52});
  const pid='sample-amendment',lead={id:'sample-author'},other={id:'sample-peer'},ops={id:'sample-admin'},line='工程';
  await admin.query("INSERT INTO public.projects(id,name) VALUES($1,'隔离工程项目')",[pid]);
  for(const [person,role] of [[lead,'pm'],[other,'pm'],[ops,'ops']]){
    await admin.query("INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,$2,'fixture')",[person.id,person.id+'@example.invalid']);
    await admin.query("INSERT INTO public.profiles(user_id,name,role,status,discipline) VALUES($1,$1,$2,'approved','工程')",[person.id,role]);
    if(role==='pm')await admin.query("INSERT INTO public.project_members(user_id,project_id) VALUES($1,$2)",[person.id,pid]);
  }
  const week=(await admin.query("SELECT date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date::text AS week")).rows[0].week;
  const room={project_id:pid,line,week};
  await service.settings(ops,{...room,submitter_id:lead.id,member_ids:[other.id]});
  for(const [name,prog] of [['首项',week+'已完成。'],['次项','复核中']]){
    const id=randomUUID(),before=await service.open(lead,room);
    await service.items(lead,{...room,operation_id:id,action:'add',revision:before.revision,item:{mod:'工程',name,due:week}});
    await service.change(lead,{...room,operation_id:randomUUID(),plan_id:null,cell:id+':prog',update:cellText(prog)});
  }
  const ready=await service.open(lead,room),published=await service.publish(lead,{...room,operation_id:randomUUID(),plan_id:null,revision:ready.revision});
  const id=published.report.id,read=async()=> (await admin.query("SELECT to_jsonb(r) AS v FROM public.reports r WHERE id=$1",[id])).rows[0].v;
  const receipts=async()=>(await admin.query("SELECT id,report_id::text,source_key,source_snapshot,status,approved_at,history FROM public.completion_requests WHERE report_id=$1 ORDER BY id",[id])).rows;
  const initial=await read(),evidence=await receipts();
  assert.equal(evidence.length,1);assert.equal(evidence[0].report_id,String(id));assert.equal(evidence[0].source_snapshot.completion_feedback.report_id,String(id));
  await upgrade();assert.deepEqual(await read(),initial);assert.deepEqual(await receipts(),evidence);
  const call=(user,sql,args)=>withIdentity(pool,user.id,async client=>(await client.query(sql,args)).rows);
  const info=async()=>(await call(lead,'SELECT * FROM app_private.weekly_amendment_info($1,$2,NULL,$3)',[pid,line,week]))[0];
  const can=await info();assert.equal(can.can_amend,true);assert.equal(can.hard_blocked,false);assert.equal(can.locked.length,1);
  assert.deepEqual(await call(other,'SELECT * FROM app_private.weekly_amendment_info($1,$2,NULL,$3)',[pid,line,week]),[]);
  function proposal() { const {biz,rich_text,coord,coord_items}=structuredClone(initial);return {biz,rich_text,coord,coord_items}; }
  const amend=(data,user=lead,revision=published.revision,op=randomUUID())=>call(user,
    'SELECT v.id FROM app_private.amend_weekly_collaboration_report($1,$2,NULL,$3,$4,$5,$6,$7,$8) v',
    [pid,line,week,id,revision,op,JSON.stringify(data),'d'.repeat(64)]);
  const changed=proposal();changed.biz.items[1].prog='本周继续复核';delete changed.rich_text.fields['biz.items.1.prog'];
  const locked=proposal();locked.biz.items[0].prog='已销项原文';
  await assert.rejects(amend(locked),error=>error.code==='P5202');
  const format=proposal();delete format.rich_text.fields['biz.items.0.prog'];
  await assert.rejects(amend(format),error=>error.code==='P5202');
  await assert.rejects(amend(changed,other),error=>error.code==='42501');
  await assert.rejects(call(lead,"UPDATE public.reports SET coord='改写' WHERE id=$1",[id]),error=>error.code==='P3801');
  assert.deepEqual(await read(),initial);
  const operation=randomUUID();
  await amend(changed,lead,published.revision,operation);
  const updated=await read(),{history:oldHistory,...oldBody}=initial;
  assert.equal(updated.id,initial.id);assert.equal(updated.submitted_at,initial.submitted_at);
  assert.equal(updated.history.length,oldHistory.length+1);assert.deepEqual(updated.history.at(-1).data,oldBody);
  assert.equal(updated.history.at(-1).by,lead.id);assert.deepEqual(updated.biz.items[0],initial.biz.items[0]);
  assert.equal(updated.biz.items[1].prog,'本周继续复核');assert.deepEqual(await receipts(),evidence);
  await amend(changed,lead,published.revision,operation);assert.deepEqual(await read(),updated);
  await assert.rejects(amend(changed),error=>error.code==='P5201');
  const source='plan:'+pid+':'+id+':items:'+updated.biz.items[1].source_id;
  const preview=await previewCompletion(pool,lead,{source_key:source});
  await requestCompletion(pool,lead,{source_key:source,source_version:preview.source_version,completion_date:week,completion_note:'人工核验申请'});
  const blocked=await info();assert.equal(blocked.hard_blocked,true);assert.equal(blocked.can_amend,false);
  await assert.rejects(amend(changed,lead,published.revision+1),error=>error.code==='P5202');
  assert.deepEqual(await read(),updated);
});
