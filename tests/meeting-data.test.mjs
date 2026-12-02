import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initializedDatabase, testPool } from './helpers/pglite-pool.mjs';
import { seedDemo } from '../scripts/seed-demo.mjs';
import { meetingPeriods, meetingRows } from '../server/meeting-data.mjs';
import { executeDatabase } from '../server/database.mjs';

test('按所选期间读取 5001 份历史周报之外的会议事项，保留旧标签、原报告月份、跨月引用和完整分期',async t=>{
  const db=await initializedDatabase();t.after(()=>db.close());
  const admin=testPool(db,null),pool=testPool(db),ops={id:'demo-ops'},pid='meeting-history';
  await seedDemo(admin);
  // Legacy fixtures are installed as an administrator, before using the actual
  // restricted role and report policies for every application read.
  await db.exec(`INSERT INTO public.projects(id,name,project_type) VALUES('meeting-history','会议测试一期','res'),('meeting-phase','会议测试二期','res');
    INSERT INTO app_private.report_scopes(id,name,anchor_project_id,project_ids,effective_week) VALUES('meeting-group','匿名组','meeting-history',ARRAY['meeting-history','meeting-phase'],'2026-01-05');
    ALTER TABLE public.reports DISABLE TRIGGER USER;
    INSERT INTO public.reports(project_id,period,line,author_id,change_text,submitted_at,updated_at)
      SELECT 'meeting-history',to_char(date '1990-01-01'+n,'YYYY-MM-DD'),'历史专业','demo-pm-res','旧周报样本',date '1990-01-01'+n,date '1990-01-01'+n
      FROM generate_series(1,5001) n;
    INSERT INTO public.reports(project_id,period,line,author_id,change_text,submitted_at,biz) VALUES
      ('meeting-history','第049周（11.30–12.06）','工程','demo-pm-res','十一月原报告','2026-12-02','{"monthly_plan_month":"2026-11"}'),
      ('meeting-history','第49周','设计','demo-pm-res','十二月计划反馈','2026-12-03','{"monthly_plan_month":"2026-12"}'),
      ('meeting-history','2026-12-07','工程','demo-pm-res','十二月下周反馈','2026-12-10','{}');
    INSERT INTO public.reports(project_id,period,line,author_id,change_text,submitted_at,report_scope_id,scope_project_ids,scope_week)
      VALUES('meeting-history','2026-11-30','综合','demo-pm-res','两个分期的正式周报','2026-12-04','meeting-group',ARRAY['meeting-history','meeting-phase'],'2026-11-30');
    ALTER TABLE public.reports ENABLE TRIGGER USER;`);
  const planId=randomUUID();
  await db.exec('ALTER TABLE public.monthly_plans DISABLE TRIGGER USER');
  await db.query(`INSERT INTO public.monthly_plans(id,project_id,line,plan_month,confirmed_by,confirmed_name,items)
     VALUES($1,'meeting-history','工程','2026-10-01','demo-pm-res','匿名负责人','[]')`,[planId]);
  await db.exec('ALTER TABLE public.monthly_plans ENABLE TRIGGER USER; ALTER TABLE public.reports DISABLE TRIGGER USER');
  await db.query(`UPDATE public.reports SET biz=biz || jsonb_build_object('monthly_plan_id',$1::text)
    WHERE project_id=$2 AND change_text='十一月原报告'`,[planId,pid]);
  await db.exec('ALTER TABLE public.reports ENABLE TRIGGER USER');
  const start=performance.now();
  const full=await executeDatabase(pool,ops,{table:'reports',columns:'id,project_id,period,scope_week,line,author_id,author_name,submitted_at,updated_at,biz,coord_items,coord,change_text,dev_text,projection,impact,speed_items,effect_items,next_items,rich_text,report_scope_id,scope_project_ids',filters:[{column:'project_id',value:pid}],limit:5000});
  const elapsed=performance.now()-start,next=performance.now();
  const weekly=await meetingRows(pool,ops,{view:'projection',project_ids:[pid],week:'2026-11-30',plan_months:['2026-12']});
  const ms=performance.now()-next;
  assert.equal(full.length,5000);
  assert.deepEqual(weekly.reports.map(row=>row.change_text),['十一月原报告','十二月计划反馈']);
  assert.deepEqual(weekly.plans.map(row=>row.id),[planId]);
  assert.equal(Object.hasOwn(weekly.reports[0],'history'),false);
  t.diagnostic('匿名同库 单项目旧投屏报告 '+Buffer.byteLength(JSON.stringify(full))+' 字节（'+elapsed.toFixed(0)+' ms）→ 按周报告和计划 '+Buffer.byteLength(JSON.stringify(weekly))+' 字节（'+ms.toFixed(0)+' ms）');
  const monthly=await meetingRows(pool,ops,{project_ids:[pid],report_months:['2026-12']});
  assert.deepEqual(monthly.reports.map(row=>row.change_text),['十二月计划反馈','十二月下周反馈']);
  const combined=await meetingRows(pool,ops,{project_ids:[pid,'meeting-phase'],week:'2026-11-30',include_professions:true});
  assert.equal(combined.reports.length,3);
  assert.ok(Object.hasOwn(combined.reports[0],'history'));
  assert.deepEqual(new Set(combined.professions),new Set(['工程','设计','历史专业']));
  const directory=await meetingPeriods(pool,ops,{project_ids:[pid]});
  assert.equal(directory.filter(row=>row.week==='2026-11-30').length,1);
  assert.deepEqual(Object.keys(directory[0]).sort(),['period','week']);
  await assert.rejects(meetingRows(pool,{id:'demo-pzo'},{project_ids:[pid],week:'2026-11-30'}),e=>e.status===403);
  await assert.rejects(meetingPeriods(pool,{id:'demo-pm-res'},{}),e=>e.status===403);
  assert.throws(()=>meetingRows(pool,ops,{project_ids:[pid],week:'2026-12-02'}),e=>e.status===400);
});
