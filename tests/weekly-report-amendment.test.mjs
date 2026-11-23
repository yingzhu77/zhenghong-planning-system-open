import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as Y from 'yjs';
import {initializedDatabase,testPool} from './helpers/pglite-pool.mjs';
import {createWeeklyCollaboration} from '../server/weekly-collaboration.mjs';
import {confirmMonthlyPlan} from '../server/monthly-plans.mjs';
import {createCoordinationTask} from '../server/coordination-tasks.mjs';
import {reviewCompletion} from '../server/completions.mjs';
import {supplyReportedCompletionDate} from '../server/reported-completions.mjs';
import {liveReferences} from '../server/report-reference.mjs';
import {executeDatabase} from '../server/database.mjs';
import {completionStatistics} from '../server/completion-statistics.mjs';

function update(text) {
  const doc=new Y.Doc();
  try {
    doc.getText('content').insert(0,text,{bold:true});
    return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
  } finally {doc.destroy();}
}

test('负责人就原正式周报重提，保留已销项依据、他人反馈、附件和送达事项，其他字段按版本更新',async t=>{
  const db=await initializedDatabase(); t.after(()=>db.close());
  const admin=testPool(db,null),pool=testPool(db),service=createWeeklyCollaboration(pool);
  const lead={id:'amend-lead'},peer={id:'amend-peer'},author={id:'amend-origin'},ops={id:'amend-ops'};
  const project='amend-project',line='工程';
  await admin.query("INSERT INTO public.projects(id,name,project_type) VALUES($1,'隔离项目','res')",[project]);
  for(const [person,discipline] of [[ops,null],[lead,line],[peer,line],[author,'设计']]){
    await admin.query("INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,$2,'unused-test-password')",[person.id,person.id+'@example.invalid']);
    await admin.query("INSERT INTO public.profiles(user_id,name,role,status,project_id,discipline) VALUES($1,$1,$2,'approved',$3,$4)",
      [person.id,discipline?'pm':'ops',discipline?project:null,discipline]);
    if (discipline) await admin.query("INSERT INTO public.project_members(project_id,user_id,role_in_project) VALUES($1,$2,'pm')",[project,person.id]);
  }
  const {week}=(await admin.query("SELECT date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date::text AS week")).rows[0];
  const room={project_id:project,report_scope_id:null,line,week},month=week.slice(0,7);
  const attachment=async owner=>{
    const id=randomUUID();
    await admin.query(`INSERT INTO public.report_attachments(id,project_id,period,line,owner_id,name,mime,size,storage_key)
      VALUES ($1,$2,$3,$4,$5,'匿名附件.png','image/png',100,$6)`,[id,project,week,line,owner.id,'report-attachments/'+id+'.png']);
    return id;
  };
  const oldFile=await attachment(lead),newFile=await attachment(lead),foreignFile=await attachment(peer);
  const plan=await confirmMonthlyPlan(pool,lead,{project_id:project,line,month,items:['锁定试项','可改试项','补日期试项'].map((name,i)=>({source_id:'item'+i,mod:'试项',name,due:week}))});
  const tasks=[];
  for(const what of ['同组承办已完成','同组承办待反馈']){
    tasks.push(await createCoordinationTask(pool,author,{id:randomUUID(),project_id:project,owner_id:peer.id,what,due:week}));
  }
  await service.settings(ops,{...room,submitter_id:lead.id,member_ids:[peer.id]});
  for(const [i,progress] of [week+'已完成。','办理中','已完成。'].entries()){
    await service.change(lead,{...room,plan_id:plan.id,operation_id:randomUUID(),cell:'item'+i+':prog',update:update(progress)});
  }
  await service.followups(peer,{...room,feedback_revision:0,entries:tasks.map((task,i)=>({source_key:task.source_key,
    status:i?'in_progress':'completed',progress:i?'已接单':week+'已完成。'}))});
  const outgoing=what=>({source_id:randomUUID(),project_id:project,who_id:author.id,what,by:week});
  const existing=outgoing('先期送达事项');
  await service.coordination(lead,{...room,coordination_revision:0,entries:[existing]});
  const ready=await service.open(lead,room);
  const published=await service.publish(lead,{...room,plan_id:plan.id,operation_id:randomUUID(),revision:ready.revision,attachment_ids:[oldFile]});
  assert.equal(published.can_withdraw,false);
  assert.equal(published.can_amend,true);
  const original=published.report,id=String(original.id);
  const locked=original.biz.followups.findIndex(row=>row.source_key===tasks[0].source_key);
  const editable=original.biz.followups.findIndex(row=>row.source_key===tasks[1].source_key);
  assert.deepEqual(published.amendment,{version:1,locked_items:[0],locked_followups:[locked]});
  const base={...room,tab_id:randomUUID(),report_id:id,revision:published.revision,report_version:published.amendment.version};
  const amend=(input,who=lead)=>service.amend(who,{...base,operation_id:randomUUID(),...input});
  assert.equal((await service.open(peer,room)).can_amend,false);
  await assert.rejects(amend({items:[{index:1,prog:'越权'}]},peer),e=>e.status===403);
  await assert.rejects(amend({items:[{index:0,rich_text:{v:1,fields:{prog:null}}}]}),e=>e.status===409);
  await assert.rejects(amend({followups:[{index:locked,progress:'篡改他人销项依据'}]}),e=>e.status===409);
  await assert.rejects(amend({items:[{index:1,name:'改计划内容'}]}),e=>e.status===400);
  await assert.rejects(amend({attachment_ids:[foreignFile]}),e=>e.status===403);
  await assert.rejects(amend({coordination:[{...existing,what:'替换已送达协调'}]}),e=>e.status===400);
  await supplyReportedCompletionDate(pool,lead,{report_id:id,source_key:'monthly:'+project+':'+plan.id+':item2',completion_date:week});
  await assert.rejects(amend({items:[{index:2,prog:'过时修订'}]}),e=>e.status===409);
  const evidenceQuery=`SELECT id,source_key,source_snapshot,completion_note,completion_date::text,status,revision
    FROM public.completion_requests WHERE source_snapshot->'completion_feedback'->>'report_id'=$1 ORDER BY source_key`;
  const before=(await admin.query(evidenceQuery,[id])).rows;
  assert.equal(before.length,3);
  const statistics=async()=>(await completionStatistics(pool,ops,{project_id:project,start:week,end:week})).totals.completed;
  assert.equal(await statistics(),3);
  const next=outgoing('本次追加协调'),progress='重新核对中',delta={ops:[{insert:progress,attributes:{color:'#d81e06'}}]};
  const request={operation_id:randomUUID(),items:[{index:1,prog:progress,blocker:'需核对',actual_completion_date:week,rich_text:{v:1,fields:{prog:delta}}}],
    followups:[{index:editable,status:'in_progress',progress:'已核对初稿'}],coordination:[next],attachment_ids:[newFile]};
  const attempts=[request,{...request,operation_id:randomUUID()}];
  const results=await Promise.allSettled(attempts.map(input=>amend(input)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(results.map(r=>r.reason?.message)));
  assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  const saved=results.find(r=>r.status==='fulfilled').value;
  assert.equal(saved.revision,published.revision+1);
  assert.equal(String(saved.report.id),id);
  assert.equal(saved.report.history.length,1);
  assert.deepEqual(saved.report.history[0].data.biz,original.biz);
  assert.deepEqual(saved.report.history[0].data.rich_text,original.rich_text);
  assert.deepEqual(saved.report.biz.items[0],original.biz.items[0]);
  assert.deepEqual(saved.report.biz.followups[locked],original.biz.followups[locked]);
  assert.deepEqual(saved.report.rich_text.fields['biz.items.0.prog'],original.rich_text.fields['biz.items.0.prog']);
  assert.deepEqual(saved.report.rich_text.fields['biz.items.1.prog'],delta);
  assert.equal(saved.report.biz.followups[editable].filled_by,lead.id);
  assert.deepEqual(saved.report.biz.attachments,[oldFile,newFile]);
  assert.deepEqual(saved.report.coord_items[0],original.coord_items[0]);
  assert.equal(saved.report.coord_items[1].source_id,next.source_id);
  assert.deepEqual((await admin.query(evidenceQuery,[id])).rows,before);
  const accepted=attempts[results.findIndex(result=>result.status==='fulfilled')];
  assert.equal((await amend(accepted)).report.history.length,1);
  await assert.rejects(amend({...accepted,attachment_ids:[]}),e=>e.status===409);
  const reference=(await liveReferences(pool,author,{project_id:project,report_scope_id:null,week},service)).rows;
  assert.deepEqual(reference.map(row=>[String(row.id),row.reference_status,row.biz.items[1].prog]),[[id,'submitted',progress]]);
  assert.deepEqual(reference[0].coord_items.map(row=>row.source_id),[existing.source_id,next.source_id]);
  const overview=await executeDatabase(pool,lead,{table:'reports',operation:'select',columns:'id,biz,history',
    filters:[{column:'id',value:id}]});
  assert.equal(overview.length,1);
  assert.equal(overview[0].biz.items[1].prog,progress);
  assert.equal(overview[0].history[0].data.biz.items[1].prog,'办理中');
  assert.equal(await statistics(),3);
  assert.deepEqual((await service.open(peer,room)).report.biz,saved.report.biz);
  const closure=await amend({revision:saved.revision,report_version:saved.amendment.version,
    items:[{index:1,prog:'已完成。',blocker:''}]});
  assert.deepEqual(closure.amendment.locked_items,[0,1,2]);
  const approvals=(await admin.query(evidenceQuery,[id])).rows;
  assert.equal(approvals.length,4);
  assert.equal(await statistics(),4);
  for(const row of approvals){
    await reviewCompletion(pool,row.source_key.startsWith('coord:')?author:ops,
      {id:row.id,expected_revision:row.revision,decision:'reopen',note:'隔离验证重新开启'});
  }
  const permitted=await service.open(lead,room);
  assert.equal(permitted.can_withdraw,true);
  const withdrawn=await service.withdraw(lead,{...room,revision:permitted.revision,report_id:id,operation_id:randomUUID()});
  assert.deepEqual(withdrawn.withdrawn_attachment_ids,[oldFile,newFile]);
  assert.equal(withdrawn.coordination_items[1].source_id,next.source_id);
  const restored=new Y.Doc();
  Y.applyUpdate(restored,Buffer.from(withdrawn.cells['item1:prog'],'base64'));
  assert.equal(restored.getText('content').toString(),'已完成。');
  restored.destroy();
  const feedback=await service.pendingFollowups(lead,room);
  assert.equal(feedback.people.find(p=>p.owner_id===peer.id).rows.find(row=>row.source_key===tasks[1].source_key).progress,'已核对初稿');
});
