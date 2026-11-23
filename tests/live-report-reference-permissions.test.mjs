import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initializedDatabase, testPool } from './helpers/pglite-pool.mjs';
import { withIdentity } from '../server/database.mjs';

const migration = new URL('../db/051-live-report-references.sql', import.meta.url);
const errorCode = code => error => error.code === code;

test('live report migration resumes from 050 and restricts ordinary body, authors, project, week and revisions', async t => {
  const db = await initializedDatabase({through:50});
  t.after(() => db.close());
  const owner = testPool(db,null), runtime = testPool(db);
  const migrate = async () => {
    await db.exec('RESET ROLE');
    return db.exec(await readFile(migration,'utf8'));
  };
  await migrate();
  await owner.query("INSERT INTO public.projects(id,name) VALUES('live-a','甲项目'),('live-b','乙项目'),('live-c','丙项目')");
  for (const [id,discipline,projects] of [['author','工程',['live-a','live-b','live-c']],['reader','设计',['live-a','live-b','live-c']],
    ['partial','成本',['live-b']],['outside','工程',[]],['same','工程',['live-a']]]) {
    await owner.query('INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,$2,$3)',[id,id+'@example.invalid','fixture']);
    await owner.query("INSERT INTO public.profiles(user_id,name,role,status,discipline) VALUES($1,$1,'pm','approved',$2)",[id,discipline]);
    for (const pid of projects) await owner.query('INSERT INTO public.project_members(user_id,project_id) VALUES($1,$2)',[id,pid]);
  }
  await owner.query("INSERT INTO app_private.report_scopes(id,name,anchor_project_id,project_ids,effective_week,reporting_mode) VALUES('live-merged','乙丙合并','live-b',ARRAY['live-b','live-c'],'2020-01-06','professional')");
  const {week,previous}= (await owner.query("SELECT date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date::text AS week,(date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date-7)::text AS previous")).rows[0];
  const call = (actor,sql,args=[]) => withIdentity(runtime,actor,async client=>(await client.query(sql,args)).rows);
  function save(actor,revision,content,{pid='live-a',scope=null,line='工程',date=week}={}) {
    return call(actor,'SELECT * FROM app_private.save_live_report_reference($1,$2,$3,$4,$5,$6::jsonb)',[pid,line,scope,date,revision,JSON.stringify(content)]);
  }
  function own(actor,{pid='live-a',scope=null,line='工程'}={}) {
    return call(actor,'SELECT * FROM app_private.own_live_report_reference($1,$2,$3,$4)',[pid,line,scope,week]);
  }
  function list(actor,{pid='live-a',scope=null,date=week}={}) {
    return call(actor,'SELECT * FROM app_private.list_live_report_references($1,$2,$3)',[pid,scope,date]);
  }
  const body={items:[{name:'安装',prog:'分批完成',blocker:'待反馈',actual_completion_date:''}],nodes:[{name:'验收'}],
    handover:[{to:'示例专业',what:'交接预案'}],coord_items:[{who:'示例部门',what:'拟协调'}],followups:[{progress:'拟反馈'}],
    rich_text:{v:1,fields:{'biz.items.0.prog':{ops:[{insert:'分批完成',attributes:{bold:true,color:'#d81e06'}}]}}}};
  assert.deepEqual((await own('author'))[0],{status:'editable',revision:0,updated_at:null,content:null});
  assert.equal((await save('author',0,body))[0].revision,1);
  assert.equal((await save('author',0,body))[0].revision,1);
  await migrate();
  const [visible]=await list('reader');
  assert.equal(visible.kind,'ordinary');assert.equal(visible.author_id,'author');assert.deepEqual(visible.content,body);
  assert.deepEqual(visible.scope_project_ids,['live-a']);assert.deepEqual(await list('author'),[]);
  const newest={items:[{name:'安装',prog:'已回读'}]};
  assert.equal((await save('author',1,newest))[0].revision,2);
  await assert.rejects(save('author',1,body),errorCode('P5101'));
  await assert.rejects(save('reader',0,body),errorCode('42501'));
  await assert.rejects(save('outside',0,body),errorCode('42501'));
  await assert.rejects(list('outside'),errorCode('42501'));
  await assert.rejects(save('author',2,{items:[{project_id:'live-b',name:'异项目'}]}),errorCode('42501'));
  await assert.rejects(save('author',2,{attachments:['private']}),errorCode('23514'));
  await assert.rejects(save('author',2,{items:[{source_id:'not-shared'}]}),errorCode('23514'));
  await assert.rejects(save('author',2,{...body,items:[{prog:'其他文字'}]}),errorCode('23514'));
  await assert.rejects(save('author',0,body,{date:previous}),errorCode('23514'));
  assert.deepEqual(await list('reader',{date:previous}),[]);
  await owner.query("UPDATE public.projects SET active=false WHERE id='live-a'");
  assert.deepEqual(await list('reader'),[]);
  await assert.rejects(save('author',2,body),errorCode('42501'));
  await owner.query("UPDATE public.projects SET active=true WHERE id='live-a'");
  await assert.rejects(call('reader','SELECT * FROM app_private.live_report_references'),errorCode('42501'));
  await assert.rejects(call('same',"UPDATE app_private.live_report_references SET content='{}'"),errorCode('42501'));
  assert.equal((await own('same'))[0].revision,0);
  const competing=await Promise.allSettled([save('same',0,body),save('same',0,newest)]);
  assert.equal(competing.filter(result=>result.status==='fulfilled' && result.value[0].revision===1).length,1);
  assert.equal(competing.filter(result=>result.status==='rejected' && result.reason.code==='P5101').length,1);
  assert.equal((await own('author'))[0].revision,2);

  const merged={pid:'live-b',scope:'live-merged'};
  assert.equal((await save('author',0,{items:[{project_id:'live-c',name:'丙项目事项'}]},merged))[0].revision,1);
  assert.deepEqual((await list('reader',merged))[0].scope_project_ids,['live-b','live-c']);
  assert.deepEqual(await list('reader',{pid:'live-b'}),[]);
  assert.deepEqual(await list('partial',{pid:'live-b'}),[]);
  await assert.rejects(own('partial',{pid:'live-b'}),errorCode('42501'));
  await assert.rejects(list('reader',{pid:'live-a',scope:'live-merged'}),errorCode('42501'));
  await assert.rejects(list('partial',merged),errorCode('42501'));
  await owner.query("DELETE FROM public.project_members WHERE user_id='author' AND project_id='live-c'");
  assert.deepEqual(await list('reader',merged),[]);

  await owner.query("UPDATE public.profiles SET status='pending' WHERE user_id='reader'");
  await assert.rejects(list('reader'),errorCode('42501'));
  await owner.query("UPDATE public.profiles SET status='approved' WHERE user_id='reader'");
  await owner.query("UPDATE public.profiles SET discipline='成本' WHERE user_id='author'");
  assert.equal((await list('reader')).some(row=>row.author_id==='author'),false);
  await owner.query("UPDATE public.profiles SET discipline='工程' WHERE user_id='author'");
  await owner.query("INSERT INTO public.reports(project_id,line,period,author_id) VALUES('live-a','工程',$1,'author')",[week]);
  assert.equal((await own('author'))[0].status,'submitted');
  assert.equal((await list('reader')).some(row=>row.author_id==='author'),false);
  await assert.rejects(save('author',2,body),errorCode('P5101'));
  assert.equal((await list('reader')).length,1);
  await owner.query("INSERT INTO app_private.weekly_collaboration_drafts(project_id,line,week,submitter_id,configured_by) VALUES('live-a','工程',$1,'same','author')",[week]);
  const [room]=await list('reader');
  assert.equal(room.kind,'collaborative');assert.equal(room.author_id,'same');assert.equal(room.content,null);
  assert.equal((await own('same'))[0].status,'collaborative');
  await assert.rejects(save('same',1,newest),errorCode('P5101'));
  await owner.query("UPDATE app_private.weekly_collaboration_drafts SET member_ids=ARRAY['same'] WHERE project_id='live-a'");
  assert.deepEqual(await list('author'),[]);
  assert.equal((await list('reader'))[0].kind,'collaborative');
  const markerTime=async()=>(await call('reader',"SELECT updated_at::text AS stamp FROM app_private.list_live_report_references('live-a',NULL,$1) WHERE kind='collaborative'",[week]))[0].stamp;
  const stamp=result=>result.rows[0].stamp;
  assert.equal(await markerTime(),null);
  const weekChange=async(field,value)=>stamp(await owner.query(
    "UPDATE app_private.weekly_collaboration_drafts SET "+field+"=$2::jsonb,revision=revision+1 WHERE project_id='live-a' AND week=$1 RETURNING reference_body_updated_at::text AS stamp",
    [week,JSON.stringify(value)]));
  const coordinated=await weekChange('outgoing_coordination',{revision:1,rows:[{what:'交接草案'}]});
  assert.ok(coordinated);assert.equal(await markerTime(),coordinated);
  const feedback=await weekChange('followup_feedback',{same:{revision:1,rows:[{progress:'已反馈'}]}});
  assert.ok(feedback);assert.equal(await markerTime(),feedback);
  await owner.query("INSERT INTO app_private.weekly_collaboration_drafts(project_id,line,week,submitter_id,configured_by) VALUES('live-a','工程',$1,'same','author')",[previous]);
  const monthDraft=async(id,offset)=>stamp(await owner.query(
    "INSERT INTO app_private.collaboration_monthly_drafts(id,project_id,line,owner_id,plan_month,origin_week,items) VALUES($1,'live-a','工程','same',(date_trunc('month',$2::date)+$3::int*interval '1 month')::date,$4,'[{\"name\":\"月计划\"}]') RETURNING reference_body_updated_at::text AS stamp",
    [id,week,offset,previous]));
  const currentMonth=await monthDraft('11111111-1111-4000-8000-000000000001',0);
  assert.ok(currentMonth);assert.equal(await markerTime(),currentMonth);
  await monthDraft('11111111-1111-4000-8000-000000000002',1);
  await owner.query("UPDATE app_private.weekly_collaboration_drafts SET revision=revision+1 WHERE project_id='live-a' AND week=$1",[week]);
  assert.equal(await markerTime(),currentMonth);
  assert.deepEqual(await call('reader',"SELECT project_id FROM app_private.weekly_collaboration_drafts WHERE project_id='live-a'"),[]);
  const report=(await owner.query("SELECT id FROM public.reports WHERE author_id='author'")).rows[0].id;
  await owner.query("UPDATE app_private.weekly_collaboration_drafts SET published_report_id=$1,published_revision=1,unplanned_items='[{}]' WHERE project_id='live-a' AND week=$2",[report,week]);
  assert.deepEqual(await list('reader'),[]);
  await owner.query("UPDATE app_private.weekly_collaboration_drafts SET published_report_id=NULL,published_revision=NULL WHERE project_id='live-a'");
  assert.equal((await list('reader'))[0].kind,'collaborative');
});
