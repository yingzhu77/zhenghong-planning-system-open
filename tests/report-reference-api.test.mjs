import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { initializedDatabase,testPool } from './helpers/pglite-pool.mjs';
import { referenceState,saveReference,liveReferences } from '../server/report-reference.mjs';
import { executeDatabase } from '../server/database.mjs';
import { createWeeklyCollaboration } from '../server/weekly-collaboration.mjs';
import { confirmMonthlyPlan } from '../server/monthly-plans.mjs';
import { createCoordinationTask } from '../server/coordination-tasks.mjs';

test('ordinary snapshots and existing collaborative rooms share only authorized report bodies and yield to a formal report',async t=>{
  const db=await initializedDatabase(); t.after(()=>db.close());
  const admin=testPool(db,null), pool=testPool(db), collab=createWeeklyCollaboration(pool);
  const project='reference-project', actor={id:'reference-author'}, viewer={id:'reference-reader'}, ops={id:'reference-admin'};
  const sameLine={id:'reference-excluded'}, roomOwner={id:'reference-room-owner'};
  const otherOwner={id:'reference-other-owner'}, newMember={id:'reference-new-member'};
  await admin.query("INSERT INTO public.projects(id,name,project_type) VALUES($1,'隔离住宅','res')",[project]);
  for (const [user,line] of [[ops,null],[actor,'工程'],[viewer,'设计'],[roomOwner,'成本'],[sameLine,'成本'],[otherOwner,'招采'],[newMember,'招采']]) {
    await admin.query("INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,$2,'unused-fixture-password')",[user.id,user.id+'@example.invalid']);
    await admin.query("INSERT INTO public.profiles(user_id,name,role,status,project_id,discipline) VALUES($1,$1,$2,'approved',$3,$4)",
      [user.id,line?'pm':'ops',line?project:null,line]);
    if (line) await admin.query("INSERT INTO public.project_members(project_id,user_id,role_in_project) VALUES($1,$2,'pm')",[project,user.id]);
  }
  const {week,today}=(await admin.query("SELECT date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date::text AS week,(now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today")).rows[0];
  const context={project_id:project,report_scope_id:null,week}, ordinary={...context,line:'工程'}, room={...context,line:'成本'};
  const read=(who=viewer)=>liveReferences(pool,who,context,collab);
  const body={...ordinary,expected_revision:0,items:[{name:'验收',prog:'已测量',blocker:'待签字'}],
    nodes:[{name:'手填节点',prog:'核量'}],coord_items:[{who:'设计组',what:'核对初稿'}],handover:[{what:'移交手册',to:'设计组'}],
    followups:[{what:'签收清单',progress:'办理中'}],rich_text:{v:1,fields:{'biz.items.0.prog':{ops:[{insert:'已测量',attributes:{bold:true}}]}}}};
  await admin.query(`INSERT INTO public.milestones(project_id,name,plan_date,is_key,discipline)
    VALUES($1,'工程本周基准',$2::date,true,'工程'),($1,'成本本周基准',$2::date,true,'成本'),
      ($1,'非关键节点',$2::date+12,false,'工程'),($1,'跨周工程节点',$2::date+12,true,'工程'),
      ($1,'下月同日节点',$2::date+interval '1 month',true,'工程')`,[project,today]);
  assert.equal((await referenceState(pool,actor,ordinary)).revision,0);
  const first=await saveReference(pool,actor,body);assert.equal(first.revision,1);
  assert.equal((await saveReference(pool,actor,body)).revision,1);
  await assert.rejects(saveReference(pool,actor,{...body,items:[{name:'另一窗口'}],rich_text:{}}),e=>e.status===409);
  await assert.rejects(saveReference(pool,actor,{...body,expected_revision:1,items:[{name:'越界',project_id:'unrelated'}],rich_text:{}}),e=>e.status===403);
  await assert.rejects(saveReference(pool,actor,{...body,attachmentIds:['excluded']}),e=>e.status===400);
  assert.deepEqual((await read(actor)).rows,[]);
  const list=(await read()).rows;
  assert.equal(list.length,1); assert.equal(list[0].reference_status,'draft');
  assert.deepEqual(list[0].biz.items,body.items); assert.deepEqual(list[0].rich_text,body.rich_text);
  assert.deepEqual(list[0].coord_items,body.coord_items);assert.deepEqual(list[0].biz.followups,body.followups);
  assert.equal(list[0].baseline_window.start,today);
  assert.deepEqual(list[0].baseline_nodes.map(node=>node.name),['工程本周基准','跨周工程节点']);
  const cleared=await saveReference(pool,actor,{...ordinary,expected_revision:first.revision,items:[{project_id:project,name:' '}]});
  assert.deepEqual((await read()).rows,[]);
  await saveReference(pool,actor,{...body,expected_revision:cleared.revision});
  await executeDatabase(pool,actor,{table:'reports',operation:'upsert',onConflict:'project_id,period,line,author_id',
    values:{project_id:project,period:week,line:'工程',biz:{form_version:2,items:[{name:'正式提交',source_id:'approved-item',prog:'办理中'}]}}});
  assert.equal((await referenceState(pool,actor,ordinary)).status,'submitted');
  await assert.rejects(saveReference(pool,actor,{...body,expected_revision:1}),e=>e.status===409);
  assert.deepEqual((await read()).rows.map(r=>[r.reference_status,r.biz.items[0].name]),[['submitted','正式提交']]);

  const plan=await confirmMonthlyPlan(pool,roomOwner,{project_id:project,line:'成本',month:week.slice(0,7),items:[{source_id:'site',mod:'预算',name:'核价',due:week}]});
  const task=await createCoordinationTask(pool,viewer,{id:randomUUID(),project_id:project,owner_id:roomOwner.id,what:'核对清单',due:week});
  await collab.settings(ops,{...room,submitter_id:roomOwner.id,member_ids:[]});
  const doc=new Y.Doc(), text=doc.getText('content');
  text.insert(0,'核价中',{color:'#d81e06'}); const update=Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');doc.destroy();
  await collab.change(roomOwner,{...room,operation_id:randomUUID(),plan_id:plan.id,cell:'site:prog',update});
  await collab.change(roomOwner,{...room,operation_id:randomUUID(),plan_id:plan.id,cell:'site:actual_date',previous_date:'',actual_date:week});
  const progressOnly=await collab.followups(roomOwner,{...room,feedback_revision:0,entries:[{source_key:task.source_key,status:'in_progress',progress:''}]});
  assert.equal((await read()).rows.find(r=>r.source==='collaboration').biz.followups[0].status,'in_progress');
  await collab.followups(roomOwner,{...room,feedback_revision:progressOnly.feedback_revision,entries:[{source_key:task.source_key,status:'in_progress',progress:'已对照清单'}]});
  await collab.coordination(roomOwner,{...room,coordination_revision:0,entries:[{source_id:'ask',project_id:project,who_id:viewer.id,what:'复核明细',by:week}]});
  const persisted=()=>admin.query('SELECT revision,cells,followup_feedback,outgoing_coordination FROM app_private.weekly_collaboration_drafts WHERE project_id=$1',[project]);
  const before=(await persisted()).rows;
  const shared=(await read()).rows.find(r=>r.source==='collaboration');
  assert.equal(shared.author_id,roomOwner.id);assert.deepEqual(shared.baseline_nodes.map(node=>node.name),['成本本周基准']);
  assert.equal(shared.biz.items[0].prog,'核价中'); assert.equal(shared.biz.items[0].actual_completion_date,week);
  assert.deepEqual(shared.rich_text.fields['biz.items.0.prog'],{ops:[{insert:'核价中',attributes:{color:'#d81e06'}}]});
  assert.equal(shared.biz.followups[0].progress,'已对照清单'); assert.equal(shared.coord_items[0].what,'复核明细');
  assert.doesNotMatch(JSON.stringify(shared),/source_key|source_version|operation_id|member_ids|followup_feedback|attachments|cells|withdrawn_revision/);
  assert.deepEqual((await persisted()).rows,before);
  assert.equal((await read(sameLine)).rows.some(r=>r.source==='collaboration'),false);
  const ready=await collab.open(roomOwner,room);
  const published=await collab.publish(roomOwner,{...room,plan_id:plan.id,revision:ready.revision,operation_id:randomUUID()});
  const afterSubmission=(await read()).rows.filter(r=>r.author_id===roomOwner.id);
  assert.deepEqual(afterSubmission.map(r=>r.reference_status),['submitted']);
  assert.equal(afterSubmission[0].biz.followups[0].progress,'已对照清单');
  await collab.withdraw(roomOwner,{...room,report_id:published.report.id,revision:published.revision,operation_id:randomUUID()});
  const afterWithdrawal=(await read()).rows.filter(r=>r.author_id===roomOwner.id);
  assert.deepEqual(afterWithdrawal.map(r=>r.reference_status),['draft']);
  assert.equal(afterWithdrawal[0].biz.items[0].prog,'核价中');

  const another={...context,line:'招采'}, month=week.slice(0,7);
  const originWeek=(await admin.query(`SELECT d::date::text AS week FROM generate_series(date_trunc('month',$1::date),
    date_trunc('month',$1::date)+interval '1 month - 1 day',interval '1 day') d
    WHERE extract(isodow FROM d)=1 AND d::date<>$1::date ORDER BY d LIMIT 1`,[week])).rows[0].week;
  const origin={...another,week:originWeek};
  await collab.settings(ops,{...origin,submitter_id:otherOwner.id,member_ids:[]});
  await collab.settings(ops,{...another,submitter_id:otherOwner.id,member_ids:[newMember.id]});
  const savedTask=await createCoordinationTask(pool,viewer,{id:randomUUID(),project_id:project,owner_id:otherOwner.id,what:'本周反馈',due:week});
  const visibleBody=async reader=>(await read(reader)).rows.find(row=>row.author_id===otherOwner.id);
  const databaseTime=async()=>+(await admin.query('SELECT clock_timestamp() AS at')).rows[0].at;
  const coordinationStart=await databaseTime();
  await collab.coordination(otherOwner,{...another,coordination_revision:0,entries:[{source_id:'outgoing',project_id:project,who_id:viewer.id,what:'本周拟写协调',by:week}]});
  assert.ok(+new Date((await visibleBody(viewer)).updated_at)>=coordinationStart,'coordination edits update the body timestamp');
  const feedbackStart=await databaseTime();
  await collab.followups(otherOwner,{...another,feedback_revision:0,entries:[{source_key:savedTask.source_key,status:'in_progress',progress:'本周已核对'}]});
  assert.ok(+new Date((await visibleBody(viewer)).updated_at)>=feedbackStart,'feedback edits update the body timestamp');
  function checkWeeklyBody(preview) {
    assert.equal(preview.coord_items[0].what,'本周拟写协调');
    assert.equal(preview.biz.followups[0].progress,'本周已核对');
    assert.deepEqual(preview.biz.items,[]);
  }
  const beforeSharedMonth=await visibleBody(newMember);
  checkWeeklyBody(beforeSharedMonth);
  const monthStart=await databaseTime();
  await collab.monthItems(otherOwner,{...origin,month,action:'add',revision:0,operation_id:randomUUID(),
    item:{mod:'招采',name:'仅原稿范围可见的月计划',due:week}});
  assert.equal((await collab.open(newMember,another)).status,'month_access_changed');
  const afterSharedMonth=await visibleBody(newMember);
  checkWeeklyBody(afterSharedMonth);
  assert.equal(+new Date(afterSharedMonth.updated_at),+new Date(beforeSharedMonth.updated_at),'hidden source edits do not timestamp the visible sections');
  const monthChanged=await visibleBody(viewer);
  assert.equal(monthChanged.biz.items[0].name,'仅原稿范围可见的月计划');
  assert.ok(+new Date(monthChanged.updated_at)>=monthStart,'a current-month edit in another room updates this preview');
  const nextMonth=(await admin.query("SELECT to_char($1::date+interval '1 month','YYYY-MM') AS value",[week])).rows[0].value;
  await collab.monthItems(otherOwner,{...another,month:nextMonth,action:'add',revision:0,operation_id:randomUUID(),
    item:{mod:'招采',name:'下月仍待准备',due:''}});
  assert.equal(+new Date((await visibleBody(viewer)).updated_at),+new Date(monthChanged.updated_at),'next-month edits only affect their own month');
  await admin.query('DELETE FROM public.project_members WHERE project_id=$1 AND user_id=$2',[project,viewer.id]);
  await assert.rejects(read(),e=>e.status===403);
});
