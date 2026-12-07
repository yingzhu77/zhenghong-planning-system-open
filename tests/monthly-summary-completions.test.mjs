import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../server/app.mjs';
import { mkdir,readFile } from 'node:fs/promises';
import { initializedDatabase,testPool } from './helpers/pglite-pool.mjs';
import { seedDemo } from '../scripts/seed-demo.mjs';
import { saveAdminMonthlyPlans } from '../server/admin-monthly-plans.mjs';
import { previewMonthlySummaryCompletions as preview, confirmMonthlySummaryCompletion as confirm } from '../server/monthly-summary-completions.mjs';
import { listCompletions,requestCompletion,reviewCompletion } from '../server/completions.mjs';

const ops={id:'demo-ops'}, owner={id:'demo-pm-res'};
const assignment={project_id:'demo-res',month:'2026-01',owner_id:owner.id,line:'工程'};
const planItem=(sid,name)=>({source_id:sid,name,mod:'施工',due:'2026-01-30'});
const summaryItem=(sid,name,progress='已完成\n原表实际完成时间：2026-01-28')=>({...planItem(sid,name),progress});
async function fixture(t) {
  const db=await initializedDatabase();t.after(()=>db.close());
  const admin=testPool(db,null),pool=testPool(db),accounts=await seedDemo(admin);
  return {db,admin,pool,accounts,
    save:(plans,summaries)=>saveAdminMonthlyPlans(pool,ops,{operation_id:randomUUID(),plans,summaries}),
    count:async table=>(await admin.query('SELECT count(*)::int n FROM public.'+table)).rows[0].n};
}
const packet=(summary,row)=>({summary_id:summary,summary_item_id:row.summary_item_id,plan_id:row.plan_id,plan_item_id:row.plan_item_id,
  source_version:row.source_version,completion_date:'2026-01-28',confirmed:true,review_note:'核对完成标准及实际日期'});

test('历史汇总只读识别，管理员单项确认落在正式月计划，审计、重试和原审核均保留',async t=>{
  const f=await fixture(t),rows=[planItem('p1','一期基础验收'),planItem('p2','工程移交')];
  const saved=await f.save([{...assignment,expected_plan_id:null,items:rows}],[{...assignment,expected_summary_id:null,
    items:[summaryItem('s1',rows[0].name),summaryItem('s2',rows[1].name)]}]);
  const sid=saved.summaries[0].id,pid=saved.plans[0].id;
  const sql=await readFile(new URL('../db/059-monthly-summary-completions.sql',import.meta.url),'utf8');
  await f.db.exec('RESET ROLE');await f.db.exec(sql);
  const reportCount=await f.count('reports'),planCount=await f.count('monthly_plans');
  await assert.rejects(preview(f.pool,owner,{summary_id:sid}),e=>e.status===403);
  const read=await preview(f.pool,ops,{summary_id:sid});
  assert.deepEqual(read.rows.map(row=>[row.plan_id,row.can_confirm,row.assessment.status]),[[pid,true,'recognized'],[pid,true,'recognized']]);
  assert.equal(await f.count('completion_requests'),0);
  const body=packet(sid,read.rows[0]);
  await assert.rejects(confirm(f.pool,owner,body),e=>e.status===403);
  await assert.rejects(confirm(f.pool,ops,{...body,completion_date:'2099-12-31'}),e=>e.status===400);
  await assert.rejects(confirm(f.pool,ops,{...body,source_version:'0'.repeat(64)}),e=>e.status===409);
  const written=await confirm(f.pool,ops,body);
  assert.equal(written.replayed,false);assert.equal((await confirm(f.pool,ops,body)).replayed,true);
  const record=(await f.admin.query('SELECT * FROM public.completion_requests WHERE id=$1',[written.id])).rows[0];
  assert.equal(record.source_key,'monthly:demo-res:'+pid+':p1');assert.equal(record.owner_id,owner.id);
  assert.equal(record.status,'approved');assert.equal(record.reviewer_id,ops.id);
  assert.equal(record.report_id,null);assert.equal(record.source_snapshot.monthly_summary_review.summary_item.progress,read.rows[0].progress);
  const ownRecords=await listCompletions(f.pool,owner,{source_keys:[record.source_key]});
  const evidence=ownRecords[0].source_snapshot.monthly_summary_review;
  assert.deepEqual([evidence.summary_id,evidence.summary_version,evidence.item_number,evidence.summary_item_id,evidence.actor_id],[sid,1,1,'s1',ops.id]);
  assert.equal(await f.count('reports'),reportCount);assert.equal(await f.count('monthly_plans'),planCount);
  const original=await requestCompletion(f.pool,owner,{source_key:'monthly:demo-res:'+pid+':p2',
    source_version:read.rows[1].source_version,completion_date:'2026-01-28',completion_note:'本人已申请'});
  await assert.rejects(confirm(f.pool,ops,packet(sid,read.rows[1])),e=>e.status===409);
  const after=await preview(f.pool,ops,{summary_id:sid});assert.match(after.rows[0].record,/已销项/);
  assert.equal(after.rows[1].can_confirm,false);
  assert.equal((await reviewCompletion(f.pool,ops,{id:original.id,expected_revision:original.revision,decision:'approve'})).status,'approved');
});
test('待核行保留原文，同名、反向重复、部分完成、空反馈与冲突日期均不会误销项',async t=>{
  const f=await fixture(t);
  const items=['重名','重名','同名不同期','部分','未填','日期','缺日','阶段','无计划'].map((name,i)=>summaryItem('s'+i,name));
  items[2].due='2026-01-23';items[3].progress='施工完成95%\n原表实际完成时间：2026-01-28';items[4].progress='';
  items[5].progress='已于2026-01-27完成\n原表实际完成时间：2026-01-28';items[6].progress='已完成';
  items[7].name='车库施工完成50%';items[7].progress='车库完成50%\n原表实际完成时间：2026-01-28';
  const plans=items.slice(1,-1).map((row,i)=>planItem('p'+i,row.name));
  const {summaries}=await f.save([{...assignment,expected_plan_id:null,items:plans}],[{...assignment,expected_summary_id:null,items}]);
  const sid=summaries[0].id,read=await preview(f.pool,ops,{summary_id:sid});
  assert.deepEqual(read.rows.map(r=>r.can_confirm),[false,false,false,false,false,false,true,true,false]);
  await assert.rejects(confirm(f.pool,ops,packet(sid,read.rows[3])),e=>e.status===400);
  await assert.rejects(confirm(f.pool,ops,{...packet(sid,read.rows[6]),review_note:''}),e=>e.status===400);
  assert.equal((await confirm(f.pool,ops,packet(sid,read.rows[6]))).status,'approved');
  assert.equal((await confirm(f.pool,ops,packet(sid,read.rows[7]))).status,'approved');
  await f.save([],[{...assignment,expected_summary_id:sid,items}]);
  await assert.rejects(confirm(f.pool,ops,packet(sid,read.rows[6])),e=>e.status===404);
});

test('合并住宅仅按唯一计划标识关联明确分期，缺失任一项目权限即停止确认',async t=>{
  const f=await fixture(t),members=['zhx1','zhx2','klq'];
  for(const project of members){
    await f.admin.query("INSERT INTO public.projects(id,name,project_type) VALUES($1,$2,'res')",[project,'匿名'+project]);
    await f.admin.query("INSERT INTO public.project_members(user_id,project_id) VALUES($1,$2)",[owner.id,project]);
  }
  const scope={...assignment,month:'2026-11',project_id:members[0],report_scope_id:'zhenghongxu-residential'};
  const planned=[{...planItem('exact','分期验收'),project_id:'zhx2'},{...planItem('only-title','移交验收'),project_id:'zhx2'}];
  const saved=await f.save([{...scope,expected_plan_id:null,items:planned}],[{...scope,expected_summary_id:null,
    items:[summaryItem('exact','分期验收'),summaryItem('different','移交验收')]}]);
  const sid=saved.summaries[0].id,before=await preview(f.pool,ops,{summary_id:sid});
  assert.equal(before.rows[0].can_confirm,true);assert.equal(before.rows[0].actual_project_id,'zhx2');
  assert.equal(before.rows[1].can_confirm,false);
  await f.admin.query("DELETE FROM public.project_members WHERE user_id=$1 AND project_id='klq'",[owner.id]);
  assert.equal((await preview(f.pool,ops,{summary_id:sid})).rows[0].can_confirm,false);
  await assert.rejects(confirm(f.pool,ops,packet(sid,before.rows[0])),e=>e.status===403);
  assert.equal(await f.count('completion_requests'),0);
});

test('管理员在商业总览查历史月份，核对跨月实际日期后销项，重新读取同一条记录', {timeout:90000},async t=>{
  const f=await fixture(t),target={...assignment,project_id:'demo-com',line:'土建工程（东地块）',owner_id:'demo-pm-com'};
  const item=summaryItem('old','商业地块交付','已完成\n原表实际完成时间：2026-02-02');
  await f.save([{...target,expected_plan_id:null,items:[planItem('plan',item.name)]}],
    [{...target,expected_summary_id:null,items:[item]}]);
  const app=createApp({pool:f.pool,config:{authCodeSecret:randomBytes(32).toString('hex'),readOnly:false,publicOrigin:'',
    trustProxy:false,cookieSecure:false,cookieName:'monthly_review',sessionHours:2,mailer:{configured:false}}});
  const server=app.listen(0,'127.0.0.1');
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try{
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const account=f.accounts.find(row=>row.id===ops.id);
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.locator('#email').fill(account.email);await page.locator('#password').fill(account.password);
    await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.planning-mainnav')).toBeVisible();
    await page.evaluate(()=>window.App.view('pres'));
    await page.locator('#overviewFilter').selectOption('demo-com');
    const section=page.locator('.monthly-summary-section'),picker=section.getByLabel('完成汇总月份');
    await expect(section.locator(':scope > summary')).toBeVisible();await expect(picker).toBeHidden();
    await section.locator(':scope > summary').click();
    await picker.fill('2026-01');await picker.dispatchEvent('change');
    await expect(picker).toHaveValue('2026-01');await expect(picker).toBeVisible();
    await page.locator('#overviewFilter').selectOption('demo-res');await expect(picker).toBeHidden();
    await page.locator('#overviewFilter').selectOption('demo-com');await expect(picker).toBeVisible();await expect(picker).toHaveValue('2026-01');
    const show=section.getByRole('button',{name:'核对并办理月度销项'});
    await expect(show).toBeVisible();await show.click();
    await expect(section.getByLabel('实际完成日')).toHaveValue('2026-02-02');
    await expect(section).toContainText('系统识别为整项完成');
    assert.equal(await f.count('completion_requests'),0);
    assert.deepEqual(await section.locator('thead th').allTextContents(),['模块','事项','计划完成时间','月度完成情况']);
    const consent=section.getByLabel('已核对原表、计划归属及整项完成标准');
    assert.equal((await consent.boundingBox()).width,16);
    const captures='.local/monthly-summary-confirmation';
    await mkdir(captures,{recursive:true});
    await section.screenshot({path:captures+'/desktop.png'});
    await page.setViewportSize({width:390,height:844});
    const bounds=await section.locator('form').evaluate(form=>[form.scrollWidth,form.clientWidth]);
    assert.ok(bounds[0]<=bounds[1]+1);assert.equal((await consent.boundingBox()).width,16);
    await section.screenshot({path:captures+'/mobile.png'});
    const note=section.getByLabel('核对说明');
    await note.fill('已查阅同一份匿名原表');await consent.check();
    await show.click();await show.click();await expect(note).toHaveValue('已查阅同一份匿名原表');await expect(consent).toBeChecked();
    const refreshed=page.waitForResponse(res=>res.url().endsWith('/api/monthly-summary-completions/preview'));
    await page.getByRole('button',{name:'刷新数据',exact:true}).click();await refreshed;
    await expect(note).toHaveValue('已查阅同一份匿名原表');await expect(consent).toBeChecked();

    // A new source snapshot must invalidate the draft, even when this summary keeps its ID.
    await show.click();
    await page.route('**/api/monthly-summary-completions/preview',async route=>{
      const response=await route.fetch(),packet=await response.json();
      packet.data.rows[0].source_version='0'.repeat(64);
      await route.fulfill({response,json:packet});
    },{times:1});
    await show.click();await expect(note).toHaveValue('');await expect(consent).not.toBeChecked();
    await expect(section.getByText('原表或计划事项已变化，请重新核对。')).toBeVisible();
    await show.click();await show.click();await consent.check();
    assert.equal(await f.count('completion_requests'),0);
    await section.getByRole('button',{name:'确认本项销项'}).click();
    await expect(section.getByText('已销项 · 2026-02-02',{exact:true})).toBeVisible();
    await show.click();await show.click();
    await expect(section).toContainText('已销项 · 2026-02-02');
    await expect(section.getByRole('button',{name:'确认本项销项'})).toHaveCount(0);
    const records=await f.admin.query('SELECT owner_id,reviewer_id,completion_date::text AS day FROM public.completion_requests');
    assert.deepEqual(records.rows,[{owner_id:'demo-pm-com',reviewer_id:ops.id,day:'2026-02-02'}]);
    assert.deepEqual(errors,[]);
  }finally{
    await browser.close();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  }
});
