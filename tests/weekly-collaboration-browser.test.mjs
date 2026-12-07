import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import * as Y from 'yjs';
import { createApp } from '../server/app.mjs';
import { createCoordinationTask } from '../server/coordination-tasks.mjs';
import { reportWeekStart } from '../server/database.mjs';
import { hashPassword } from '../server/password.mjs';
import { seedDemo } from '../scripts/seed-demo.mjs';
import { initializedDatabase, testPool } from './helpers/pglite-pool.mjs';

async function createFixture(t) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'planning-weekly-collaboration-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(uploadDir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(uploadDir).startsWith('planning-weekly-collaboration-'));
    await rm(uploadDir, { recursive: true, force: true });
  });
  const database = await initializedDatabase();
  const admin = testPool(database, null);
  const pool = testPool(database);
  const accounts = await seedDemo(admin);
  await admin.query("INSERT INTO public.projects(id,name,project_type) VALUES ('hf','弘坊 · 匿名试点','com')");
  for (const [id, name] of [['design-pilot-lead', '匿名设计提报人'], ['design-pilot-editor', '匿名设计协作者']]) {
    const email = id + '@example.invalid';
    const password = 'Zh-' + randomBytes(18).toString('base64url') + '8a';
    await admin.query('INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES ($1,$2,$3)', [id, email, await hashPassword(password)]);
    await admin.query("INSERT INTO public.profiles(user_id,name,role,status,project_id,biz_line) VALUES ($1,$2,'pm','approved','hf','设计部')", [id, name]);
    await admin.query("INSERT INTO public.project_members(user_id,project_id,role_in_project) VALUES ($1,'hf','pm')", [id]);
    accounts.push({ id, name, email, password });
  }
  const app = createApp({ pool, config: {
    authCodeSecret: randomBytes(32).toString('hex'), publicOrigin: '', trustProxy: false,
    cookieSecure: false, cookieName: 'weekly_collaboration_browser', sessionHours: 2, readOnly: false, uploadDir,
    mailer: { configured: false }
  } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await database.close();
  });
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const week = reportWeekStart(today);
  return { admin, pool, accounts, week, month: week.slice(0, 7), base: 'http://127.0.0.1:' + server.address().port };
}

async function login(browser, fixture, id, errors, requests) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  const account = fixture.accounts.find(row => row.id === id);
  await page.goto(fixture.base);
  await page.locator('#email').fill(account.email);
  await page.locator('#password').fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.planning-mainnav')).toBeVisible({timeout:15000});
  return page;
}

function cell(page, key) {
  return page.locator('[data-collaboration-cell="' + key + '"] .ql-editor');
}

async function openWorkspace(page, projectId = 'hf') {
  const project = page.locator('#planProject');
  if (await project.isVisible() && await project.inputValue() !== projectId) await project.selectOption(projectId);
  await page.getByRole('button',{name:'刷新数据',exact:true}).click();
  await expect(page.locator('[data-weekly-collaboration]')).toBeVisible();
}

async function expectSharedReportLayout(page) {
  const form = page.locator('.report3-compact-form');
  await expect(form.locator('.plan-section-head h3')).toHaveText([
    '一、项目全景计划滚动节点计划', '二、当月计划填报', '三、需要协调事项',
    '四、待处理事项清单', '五、附件资料'
  ]);
  await expect(form.locator('.report-attachment-upload')).toBeVisible();
  await expect(form.locator('#report-attachment-upload')).toBeEnabled();
}

test('管理员从待审核逐条销掉往期周报与独立协调的完成申请，保留未销项待办', {timeout: 90000}, async t => {
  const fixture = await createFixture(t);
  const initiatorId = 'design-pilot-lead', ownerId = 'design-pilot-editor';
  const fromWeek = days => new Date(Date.parse(fixture.week + 'T00:00:00Z') + days*86400000).toISOString().slice(0,10);
  const due = fromWeek(-27), completedOn = fromWeek(-24);
  const historical = '核对往期工作面交接', standalone = '核对独立协调资料', pending = '局部完成仍需移交';
  const [report] = (await fixture.admin.query(`INSERT INTO public.reports(project_id,line,period,author_id,author_name,coord_items,submitted_at)
    VALUES('hf','设计部',$1,$2,'匿名设计提报人',$3::jsonb,$4::timestamp AT TIME ZONE 'Asia/Shanghai') RETURNING id::text AS id`,
    [fromWeek(-28),initiatorId,JSON.stringify([
      {source_id:'old-due',who_id:ownerId,who:'匿名设计协作者',what:historical,by:due},
      {source_id:'partial',who_id:ownerId,who:'匿名设计协作者',what:pending,by:due}
    ]),fromWeek(-26)])).rows;
  const historicKey = 'coord:hf:'+report.id+':coord:old-due', partialKey = 'coord:hf:'+report.id+':coord:partial';
  const browser = await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const errors=[], requests=[];
  const [operator,owner] = await Promise.all([
    login(browser,fixture,'demo-ops',errors,requests),login(browser,fixture,ownerId,errors,requests)
  ]);
  const post = (page,route,data) => page.request.post(fixture.base+route,{headers:{Origin:fixture.base},data});
  async function api(page,route,data) {
    const response=await post(page,route,data), result=await response.json();
    assert.equal(response.status(),200,JSON.stringify(result.error));
    return result.data;
  }
  // Seed a standalone coordination created through the legacy entry point.
  const source = await createCoordinationTask(fixture.pool,{id:initiatorId},{id:randomUUID(),project_id:'hf',owner_id:ownerId,what:standalone,due});
  await api(operator,'/api/weekly-collaboration/settings',{project_id:'hf',line:'设计部',week:fixture.week,submitter_id:ownerId,member_ids:[]});
  async function apply(source_key,fields) {
    const preview = await api(owner,'/api/completions/preview',{source_key});
    return api(owner,'/api/completions/request',{source_key,source_version:preview.source_version,...fields});
  }
  const note = '承办人已完成并移交，资料已复核';
  const old = await apply(historicKey,{completion_date:completedOn,completion_note:note});
  const independent = await apply(source.source_key,{completion_date:completedOn,completion_note:note});
  const extension = await apply(partialKey,{request_type:'extension',requested_due:fromWeek(4),completion_note:'甲处已完成，乙处仍待交接'});
  const review = row => ({id:row.id,expected_revision:row.revision,decision:'approve',note:''});
  assert.equal((await post(owner,'/api/completions/review',review(old))).status(),403);
  assert.equal((await post(operator,'/api/completions/review',review(extension))).status(),403);

  await openWorkspace(owner);
  const backlog = owner.locator('.reporter-followup-table');
  const pendingRow = (key) => backlog.locator('[data-followup-key="'+key+'"]');
  await expect(pendingRow(historicKey)).toContainText('待审核');
  await expect(pendingRow(source.source_key)).toContainText('待审核');
  await expect(pendingRow(partialKey)).toContainText('延期待审核');
  await operator.getByRole('button',{name:'事项管理',exact:true}).click();
  await operator.getByRole('button',{name:'完成与延期审核',exact:true}).click();
  const queue = operator.locator('.completion-queue');
  const queueRow = item => queue.getByRole('row').filter({hasText:item});
  const dialog = operator.getByRole('dialog',{name:'事项申报与审核'});
  await expect(queueRow(pending).getByRole('button',{name:'审核销项',exact:true})).toHaveCount(0);
  for (const [item,application] of [[historical,old],[standalone,independent]]) {
    await queueRow(item).getByRole('button',{name:'审核销项',exact:true}).click();
    await expect(dialog).toContainText(note);
    await expect(dialog).toContainText(completedOn);
    const reviewing = operator.waitForResponse(response=>response.url().endsWith('/api/completions/review'));
    await dialog.getByRole('button',{name:'通过并销项',exact:true}).click();
    const result = await reviewing;
    assert.equal(result.status(),200);
    const saved = (await result.json()).data;
    assert.equal(saved.id,application.id);
    assert.equal(saved.owner_id,ownerId);
    assert.equal(saved.reviewer_id,'demo-ops');
    await expect(dialog).toContainText('已审核销项');
    await dialog.getByRole('button',{name:'关闭审核详情'}).click();
    await expect(queueRow(item)).toHaveCount(0);
  }
  await queue.getByLabel('审核状态').selectOption('approved');
  await expect(queueRow(historical)).toContainText('已审核销项');
  await expect(queueRow(standalone)).toContainText('已审核销项');
  await owner.getByRole('button',{name:'更新待办事项',exact:true}).click();
  await expect(pendingRow(historicKey)).toHaveCount(0);
  await expect(pendingRow(source.source_key)).toHaveCount(0);
  await expect(pendingRow(partialKey)).toContainText('延期待审核');
  const [retained] = (await fixture.admin.query("SELECT coord_items FROM public.reports WHERE id=$1",[report.id])).rows;
  assert.deepEqual(retained.coord_items.map(item=>item.what),[historical,pending]);
  assert.deepEqual(errors,[]);
});

test('弘坊基准节点分期展示、保存回读并沿原完成与延期权限办理', { timeout: 90000 }, async t => {
  const fixture = await createFixture(t);
  const day = count => new Date(Date.parse(fixture.week+'T00:00:00Z')+count*86400000).toISOString().slice(0,10);
  const add = async (name, planned, line = '设计部', done = false) => (await fixture.admin.query(`INSERT INTO public.milestones
    (project_id,name,plan_date,forecast_date,biz_line,done,level,owner_name) VALUES ('hf',$1,$2,$3,$4,$5,'工序','样例责任人') RETURNING id::text`,
    [name,planned,day(14),line,done])).rows[0].id;
  const {today,rollingDate,excludedDate}=(await fixture.admin.query(`SELECT date::text AS today,
    (date+12)::text AS "rollingDate",(date+interval '1 month')::date::text AS "excludedDate"
    FROM (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS date) dates`)).rows[0];
  const weeklyId = await add('弘坊本周施工图会签', today);
  await add('弘坊跨周滚动节点', rollingDate);
  await add('弘坊下月同日边界', excludedDate);
  const carryId = await add('弘坊往期有效延期事项', day(-8));
  await add('弘坊已经闭环事项', day(-9), '设计部', true);
  await add('弘坊其他专业节点', day(2), '机电工程');
  const browser = await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const errors=[],requests=[];
  const [lead,editor,ops]=await Promise.all(['design-pilot-lead','design-pilot-editor','demo-ops'].map(id=>login(browser,fixture,id,errors,requests)));
  const headers={Origin:fixture.base};
  const api=async (page,route,data)=>{
    const response=await page.request.post(fixture.base+route,{headers,data});
    assert.equal(response.status(),200,`${route} ${JSON.stringify((await response.json()).error)}`);
    return (await response.json()).data;
  };
  const core = lead.locator('#baseline-core-summary');
  const weekly = core.locator(`[data-hf-milestone-id="${weeklyId}"]`);
  const carry = core.locator(`[data-hf-milestone-id="${carryId}"]`);
  await expect(weekly).toBeVisible();
  await expect(core.locator('[data-hf-milestone-group="carry"]')).toContainText('弘坊往期有效延期事项');
  await expect(core).not.toContainText(/弘坊已经闭环事项|弘坊其他专业节点|弘坊下月同日边界/);
  await expect(core.locator('[data-hf-milestone-group="due"]')).toContainText('弘坊跨周滚动节点');
  const roll=await lead.evaluate(date=>PlanningWindows.windowFor(date,'month'),today);
  await expect(lead.locator('[data-baseline-window]')).toHaveText(`${roll.start} 至 ${roll.end}`);
  await weekly.getByRole('button',{name:'填写反馈'}).click();
  await weekly.getByRole('textbox',{name:/本周进展/}).fill('已完成初审\n等待复核');
  await weekly.getByRole('textbox',{name:/本周卡点/}).fill('设备清单待确认');
  const saved=lead.waitForResponse(response=>response.url().endsWith('/api/milestone-feedback/save'));
  await weekly.getByRole('button',{name:'保存节点反馈'}).click();
  assert.equal((await saved).status(),200);
  await expect(weekly).toContainText('设备清单待确认');
  await editor.getByRole('button',{name:'刷新数据',exact:true}).click();
  await expect(editor.locator(`[data-hf-milestone-id="${weeklyId}"]`)).toContainText('设备清单待确认');
  await expect(lead.locator('.plan-form-section').filter({has:lead.getByRole('heading',{name:'二、当月计划填报'})})).not.toContainText('弘坊本周施工图会签');

  const beforeDialog=lead.waitForResponse(response=>response.url().endsWith('/api/completions/preview'));
  await carry.getByRole('button',{name:'完成／延期申报'}).click();
  const preview=await beforeDialog;
  assert.equal(preview.status(),200);
  await expect(lead.locator('#completion_request_type')).toHaveValue('completion');
  await lead.locator('#completion_request_type').selectOption('extension');
  await expect(lead.locator('#completion_requested_due')).toBeVisible();
  await lead.keyboard.press('Escape');
  const requested=await api(lead,'/api/completions/request',{source_key:`milestone:hf:${carryId}`,source_version:(await preview.json()).data.source_version,
    request_type:'extension',requested_due:day(21),completion_note:'等待书面确认后完成'});
  await api(ops,'/api/completions/review',{id:requested.id,expected_revision:requested.revision,decision:'approve',note:''});
  await lead.reload();
  await expect(carry).toContainText('延期已批准');
  await expect(carry).toContainText(`执行期限 ${day(21)}`);
  await expect(core.locator('[data-hf-milestone-group="carry"]')).toContainText('弘坊往期有效延期事项');
  await expect(weekly).toContainText('已完成初审');
  assert.equal((await fixture.admin.query("SELECT count(*)::int AS count FROM public.reports WHERE project_id='hf'")).rows[0].count,0);

  await lead.setViewportSize({width:390,height:844});
  await weekly.getByRole('button',{name:'修改反馈'}).click();
  await expect(weekly.getByRole('textbox',{name:/本周进展/})).toHaveValue('已完成初审\n等待复核');
  assert.ok(await lead.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+2));
  const artifacts='.local/weekly-collaboration-browser';await mkdir(artifacts,{recursive:true});
  await weekly.screenshot({path:artifacts+'/hongfang-baseline-mobile.png'});
  const savedReport=(await fixture.admin.query(`INSERT INTO public.reports(project_id,period,author_id,author_name,line,submitted_at,biz)
    VALUES('hf',$1::text,'design-pilot-lead','匿名设计提报人','设计部',$1::text::date,
      '{"form_version":2,"nodes":[{"name":"仅供后台评估的原节点"}],"items":[{"name":"历史月计划事项","due":"2026-11-30"}]}'::jsonb) RETURNING id`,[day(-7)])).rows[0];
  await fixture.admin.query("UPDATE public.projects SET baseline_plan_enabled=false WHERE id='hf'");
  await Promise.all([lead.reload(),editor.reload()]);
  for(const page of [lead,editor]){
    await expect(page.locator('.plan-section-head h3, .reporter-followups h3')).toHaveText([
      '一、当月计划填报','二、需要协调事项','三、待处理事项清单','四、附件资料'
    ]);
    await expect(page.locator('main')).not.toContainText(/全景计划|周报节点|自主节点计划|仅供后台评估的原节点/);
  }
  await lead.locator('.planning-primary-trigger').filter({hasText:'项目资料'}).click();
  await expect(lead.locator('.planning-dropdown').getByRole('button',{name:'项目计划',exact:true})).toHaveCount(0);
  await lead.evaluate(()=>App.view('mline',null,'hf'));
  await expect(lead.locator('#project-materials-overview')).toBeVisible();
  await expect(lead.locator('main')).not.toContainText(/项目全景计划|没有可查看的项目计划/);
  await lead.evaluate(()=>App.view('history'));
  await expect(lead.getByRole('heading',{name:/历史直报/})).toBeVisible();
  await expect(lead.locator('main')).not.toContainText(/本月核心节点|仅供后台评估的原节点|弘坊往期有效延期事项/);
  await lead.getByRole('button',{name:/查看内容与版本/}).first().click();
  await expect(lead.locator('.modalbox')).toContainText('历史月计划事项');
  await expect(lead.locator('.modalbox')).not.toContainText(/核心节点|仅供后台评估的原节点/);
  await lead.keyboard.press('Escape');
  await lead.evaluate(id=>App.openProfessionalOverview(id),String(savedReport.id));
  await expect(lead.locator('.professional-overview')).toContainText('历史月计划事项');
  await expect(lead.locator('.professional-overview')).not.toContainText(/核心节点|仅供后台评估的原节点/);
  await lead.emulateMedia({media:'print'});
  await expect(lead.locator('.professional-overview')).toContainText('一、当月计划填报');
  await expect(lead.locator('.professional-overview')).not.toContainText('仅供后台评估的原节点');
  await ops.reload();
  await ops.evaluate(()=>App.view('lineAdm'));
  await expect(ops.getByRole('heading',{name:'节点归属维护'})).toBeVisible();
  await expect(ops.locator('main select option[value="hf"]')).toHaveCount(0);
  assert.deepEqual(errors,[]);
});

test('弘坊设计部两个实名会话合并同一单元格的中文改动并统一提交', { timeout: 120000 }, async t => {
  const fixture = await createFixture(t);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const errors = [];
  const requests = [];
  const [ops, lead, editor] = await Promise.all([
    login(browser, fixture, 'demo-ops', errors, requests),
    login(browser, fixture, 'design-pilot-lead', errors, requests),
    login(browser, fixture, 'design-pilot-editor', errors, requests)
  ]);
  assert.equal(requests.some(resource=>/\/assets\/[^/]+\/(?:vendor\/)?weekly-collaboration\.(?:css|js)$/.test(resource)),false);
  assert.equal(requests.some(resource=>resource.endsWith('/api/weekly-collaboration/open')),false);
  const headers = { Origin: fixture.base };
  const source = { source_id: 'pilot-source-one', mod: '图纸', name: '会签本周图纸及技术复核结果', due: fixture.month + '-20' };
  const planResponse = await lead.request.post(fixture.base + '/api/monthly-plans/confirm', {
    headers, data: { project_id: 'hf', line: '设计部', month: fixture.month, items: [source] }
  });
  assert.equal(planResponse.status(), 200, JSON.stringify((await planResponse.json()).error));
  const planId = (await planResponse.json()).data.id;

  await ops.getByRole('button', { name: '系统设置', exact: true }).click();
  await ops.getByRole('button', { name: '周报协同设置', exact: true }).click();
  await ops.locator('[data-weekly-collaboration-project]').selectOption('hf');
  await ops.locator('[data-weekly-collaboration-profession]').selectOption('设计部');
  await ops.locator('[data-weekly-collaboration-submitter]').selectOption('design-pilot-lead');
  await ops.getByRole('checkbox',{name:'匿名设计协作者'}).check();
  const settings = ops.waitForResponse(response => response.url().endsWith('/api/weekly-collaboration/settings') &&
    response.request().postDataJSON()?.submitter_id === 'design-pilot-lead');
  await ops.locator('[data-weekly-collaboration-designate]').click();
  assert.equal((await settings).status(), 200);
  const editorCannotDesignate = await editor.request.post(fixture.base + '/api/weekly-collaboration/settings', {
    headers, data: {week:fixture.week, submitter_id:'design-pilot-editor'}
  });
  assert.equal(editorCannotDesignate.status(),403);
  const normalSubmit = await lead.request.post(fixture.base + '/api/db', {
    headers, data:{table:'reports',operation:'upsert',onConflict:'project_id,period,line',
      values:{project_id:'hf',line:'设计部',period:fixture.week,change_text:'校验普通填报入口'}}
  });
  assert.equal(normalSubmit.status(),409,JSON.stringify((await normalSubmit.json()).error));

  const uploaded = lead.waitForResponse(response => response.url().includes('/api/report-attachments/upload?'));
  await lead.locator('#report-attachment-upload').setInputFiles({
    name: '协同验收附件.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  });
  const attachment = await uploaded;
  assert.equal(attachment.status(), 200, JSON.stringify((await attachment.json()).error));
  const attachmentId = (await attachment.json()).data.id;
  await expect(lead.getByText('协同验收附件.png', {exact:true})).toBeVisible();
  await Promise.all([openWorkspace(lead), openWorkspace(editor)]);
  const leadCell = cell(lead, 'pilot-source-one:prog');
  const editorCell = cell(editor, 'pilot-source-one:prog');
  await expect(leadCell).toBeEditable();
  await expect(editorCell).toBeEditable();
  await expectSharedReportLayout(lead);
  await expect(lead.locator('[data-collaboration-presence]')).toContainText('匿名设计协作者', { timeout: 18000 });
  await expect(editor.locator('[data-collaboration-publish]')).not.toBeVisible();

  await editorCell.fill('已完成会签');
  await expect(editor.getByRole('toolbar', {name:'所选文字格式'})).toBeHidden();
  await editorCell.press('Control+A');
  const tools = editor.getByRole('toolbar', {name:'所选文字格式'});
  await expect(tools).toBeVisible();
  await expect(editor.locator('.collaboration-toolbar')).toHaveCount(0);
  const selectionArtifacts = '.local/weekly-collaboration-browser';
  await mkdir(selectionArtifacts,{recursive:true});
  await editor.screenshot({path:selectionArtifacts+'/selected-progress-format.png'});
  const editorBox = await editorCell.boundingBox(), toolsBox = await tools.boundingBox();
  assert.ok(Math.abs(editorBox.y - toolsBox.y) < 90, 'formatting controls stay beside the selected cell');
  await tools.getByRole('button', {name:'加粗',exact:true}).click();
  await tools.getByRole('button', {name:'标红',exact:true}).click();
  await expect(leadCell.locator('[style*="color"]')).toContainText('已完成会签',{timeout:18000});
  await tools.getByRole('button', {name:'清除格式',exact:true}).click();
  await expect(leadCell.locator('[style*="color"]')).toHaveCount(0,{timeout:18000});
  await tools.getByRole('button', {name:'加粗',exact:true}).click();
  await editorCell.press('End');
  await expect(tools).toBeHidden();
  await expect(leadCell).toContainText('已完成会签', { timeout: 18000 });
  await expect(leadCell.locator('strong')).toContainText('已完成会签');
  const status = page => page.locator('[data-collaboration-status]');
  await expect(status(editor)).toHaveAttribute('data-state', 'saved');

  // Each session edits the same shared starting state while disconnected.
  // Reconnecting must merge both inserts and keep the earlier live edit.
  await Promise.all([lead.context().setOffline(true), editor.context().setOffline(true)]);
  await Promise.all([leadCell.press('End'), editorCell.press('End')]);
  const ime = await lead.context().newCDPSession(lead);
  await Promise.all([
    ime.send('Input.imeSetComposition', { text: '机电', selectionStart: 2, selectionEnd: 2 }),
    editor.keyboard.insertText('、建筑复核')
  ]);
  await ime.send('Input.insertText', { text: '、机电复核' });
  await Promise.all([lead.context().setOffline(false), editor.context().setOffline(false)]);
  for (const textEditor of [leadCell, editorCell]) {
    await expect(textEditor).toContainText('、机电复核', { timeout: 20000 });
    await expect(textEditor).toContainText('、建筑复核', { timeout: 20000 });
    await expect(textEditor).toContainText('已完成会签');
  }
  assert.equal(await leadCell.innerText(), await editorCell.innerText());
  await expect(status(lead)).toHaveAttribute('data-state', 'saved', { timeout: 20000 });
  await expect(status(editor)).toHaveAttribute('data-state', 'saved', { timeout: 20000 });

  const leadPanel=lead.locator('[data-weekly-collaboration]'),editorPanel=editor.locator('[data-weekly-collaboration]');
  const nextMonthDate=new Date(fixture.month+'-01T00:00:00Z');
  nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth()+1);
  const nextMonth=nextMonthDate.toISOString().slice(0,7),dueDate=nextMonth+'-18',updatedDue=nextMonth+'-23',secondDue=nextMonth+'-27';
  const nextName='组员准备下月图纸',secondName='组员准备下月设备复核';
  await leadPanel.getByRole('button',{name:/准备下月/}).click();
  await editorPanel.getByRole('button',{name:/准备下月/}).click();
  const editorNextTable=editorPanel.locator('[data-next-month-table]');
  const draftRows=editorNextTable.locator('tbody > tr[data-next-draft-row]');
  const addItems=editorPanel.getByRole('button',{name:'＋ 增加事项',exact:true});
  const addRow=editorPanel.getByRole('button',{name:'＋ 增加一行',exact:true});
  const saveNew=editorPanel.getByRole('button',{name:'保存新增事项',exact:true});
  const monthItemRequests=[];
  editor.on('request',request=>{
    if(request.url().endsWith('/api/weekly-collaboration/month-items'))monthItemRequests.push(request.postDataJSON());
  });
  await addItems.click();
  await draftRows.getByRole('textbox',{name:'事项',exact:true}).fill('取消后不保存的事项');
  await editorPanel.getByRole('button',{name:'取消',exact:true}).click();
  await expect(draftRows).toHaveCount(0);
  await addItems.click();
  await draftRows.locator('[data-next-draft-remove]').click();
  await expect(draftRows).toHaveCount(0);
  assert.deepEqual(monthItemRequests,[]);
  await addItems.click();
  await addRow.click();await addRow.click();
  await expect(draftRows).toHaveCount(3);
  const itemRow=draftRows.first();
  await expect(editorNextTable.getByRole('columnheader')).toHaveText(['序号','模块','事项','计划完成时间']);
  await expect(itemRow.locator('td')).toHaveCount(4);
  const itemTools=editor.getByRole('toolbar',{name:'所选文字格式'});
  for(const [label,value] of [['模块','匿名图纸模块'],['事项',nextName]]){
    const box=itemRow.getByRole('textbox',{name:label,exact:true});
    await box.fill(value);await box.press('Control+A');
    await itemTools.getByRole('button',{name:'加粗',exact:true}).click();
    await itemTools.getByRole('button',{name:'标红',exact:true}).click();
  }
  await editor.screenshot({path:selectionArtifacts+'/next-month-batch-format.png'});
  await itemRow.locator('input[name="due"]').fill(dueDate);
  const ownTaskEditor=itemRow.getByRole('textbox',{name:'事项',exact:true});
  await ownTaskEditor.evaluate(node=>{node.dataset.testLiveItem='true';});
  const removedName='保存前移除的中间事项';
  await draftRows.nth(1).getByRole('textbox',{name:'事项',exact:true}).fill(removedName);
  await draftRows.nth(1).getByRole('button',{name:'移除第 2 行',exact:true}).click();
  await expect(draftRows).toHaveCount(2);
  await expect(draftRows.locator('[data-item-sequence] > span')).toHaveText(['1','2']);
  await expect(editorNextTable).not.toContainText(removedName);
  const secondRow=draftRows.nth(1);
  await secondRow.locator('input[name="due"]').fill(secondDue);
  await saveNew.click();
  await expect(editorPanel.getByText(/第\s*2\s*行请填写事项/)).toBeVisible();
  assert.deepEqual(monthItemRequests,[]);
  await expect(ownTaskEditor.locator('strong')).toHaveText(nextName);
  await expect(secondRow.locator('input[name="due"]')).toHaveValue(secondDue);
  await secondRow.getByRole('textbox',{name:'模块',exact:true}).fill('设备');
  await secondRow.getByRole('textbox',{name:'事项',exact:true}).fill(secondName);
  await expect(editorPanel.getByText(/第\s*2\s*行请填写事项/)).toBeHidden();
  await leadPanel.getByRole('button',{name:'＋ 增加事项'}).click();
  await leadPanel.locator('[data-next-draft-row]').getByRole('textbox',{name:'事项',exact:true}).fill('负责人同时准备另一事项');
  await leadPanel.getByRole('button',{name:'保存新增事项',exact:true}).click();
  await expect(editorNextTable.getByRole('row').filter({hasText:'负责人同时准备另一事项'})).toBeVisible({timeout:18000});
  await expect(ownTaskEditor).toHaveAttribute('data-test-live-item','true');
  await expect(ownTaskEditor.locator('strong')).toHaveText(nextName);
  await expect(itemRow.locator('input[name="due"]')).toHaveValue(dueDate);
  await expect(secondRow.getByRole('textbox',{name:'事项',exact:true})).toHaveText(secondName);
  await expect(draftRows.locator('[data-item-sequence] > span')).toHaveText(['2','3']);
  await expect(itemRow.getByRole('button',{name:'移除第 2 行',exact:true})).toBeVisible();
  await editorPanel.screenshot({path:selectionArtifacts+'/next-month-batch-desktop.png'});
  await editor.setViewportSize({width:390,height:844});
  await expect(ownTaskEditor).toBeVisible();
  await expect.poll(()=>editor.locator('main').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await editorPanel.screenshot({path:selectionArtifacts+'/next-month-batch-mobile.png'});
  await editor.setViewportSize({width:1440,height:1000});
  const monthItemsRoute='**/api/weekly-collaboration/month-items';
  let committedStatus;
  await editor.route(monthItemsRoute,async route=>{
    const committed=await route.fetch();
    committedStatus=committed.status();
    await route.fulfill({status:503,json:{error:{message:'回归样例未收到保存回执'}}});
  });
  await saveNew.click();
  await expect(editorPanel.getByText(/保存结果待确认/)).toBeVisible();
  assert.equal(committedStatus,200);
  await expect(draftRows).toHaveCount(2);
  await expect(addRow).toBeDisabled();
  await expect(ownTaskEditor.locator('strong')).toHaveText(nextName);
  await expect(secondRow.getByRole('textbox',{name:'事项',exact:true})).toHaveText(secondName);
  await expect(secondRow.locator('input[name="due"]')).toHaveValue(secondDue);
  const nextTable=leadPanel.locator('[data-next-month-table]');
  await expect(nextTable.getByRole('row').filter({hasText:secondName})).toBeVisible({timeout:18000});
  await editor.unroute(monthItemsRoute);
  const batchResponse=editor.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/month-items'));
  await saveNew.click();
  assert.equal((await batchResponse).status(),200);
  await expect(draftRows).toHaveCount(0);
  assert.equal(monthItemRequests.length,2);
  assert.deepEqual(monthItemRequests[0],monthItemRequests[1]);
  assert.equal(monthItemRequests[1].action,'add');
  assert.deepEqual(monthItemRequests[1].items.map(item=>[item.mod,item.name,item.due]),[
    ['匿名图纸模块',nextName,dueDate],['设备',secondName,secondDue]
  ]);
  const nextRow=nextTable.getByRole('row').filter({hasText:nextName});
  await expect(nextRow.locator('.rt-red strong')).toHaveText(['匿名图纸模块',nextName],{timeout:18000});
  await expect(nextRow.locator('[data-label="计划完成时间"]')).toHaveText(dueDate);
  await expect(nextTable.getByRole('row').filter({hasText:secondName}).locator('[data-label="计划完成时间"]')).toHaveText(secondDue);
  await expect(nextTable).not.toContainText(removedName);
  await nextRow.getByRole('button',{name:'修改事项',exact:true}).click();
  await expect(leadPanel.locator('[data-item-editor="name"] strong')).toHaveText(nextName);
  const leadDue=nextTable.locator('[data-next-item-editor] input[name="due"]');
  await expect(leadDue).toHaveValue(dueDate);
  await leadDue.fill(updatedDue);
  await leadPanel.getByRole('button',{name:'保存事项',exact:true}).click();
  const editorNextRow=editorNextTable.getByRole('row').filter({hasText:nextName});
  await expect(editorNextRow.locator('[data-label="计划完成时间"]')).toHaveText(updatedDue,{timeout:18000});
  lead.once('dialog',dialog=>dialog.accept());
  await leadPanel.getByRole('button',{name:'确认下月计划',exact:true}).click();
  await expect(leadPanel.getByRole('button',{name:'撤回确认并修改',exact:true})).toBeVisible();
  await expect(nextRow.locator('.rt-red strong')).toHaveText(['匿名图纸模块',nextName]);
  const confirmedNext=(await fixture.admin.query("SELECT items,rich_text FROM public.monthly_plans WHERE project_id='hf' AND line='设计部' AND plan_month=$1",[nextMonth+'-01'])).rows[0];
  const confirmedIndex=confirmedNext.items.findIndex(item=>item.name===nextName);
  assert.notEqual(confirmedIndex,-1);
  assert.equal(confirmedNext.items[confirmedIndex].due,updatedDue);
  assert.equal(confirmedNext.items.find(item=>item.name===secondName)?.due,secondDue);
  assert.equal(confirmedNext.items.length,3);
  assert.equal(confirmedNext.rich_text.fields['items.'+confirmedIndex+'.name'].ops[0].attributes.bold,true);
  lead.once('dialog',dialog=>dialog.accept());
  await leadPanel.getByRole('button',{name:'撤回确认并修改',exact:true}).click();
  await expect(nextRow.getByRole('button',{name:'修改事项',exact:true})).toBeVisible();
  await expect(nextRow.locator('.rt-red strong')).toHaveText(['匿名图纸模块',nextName]);
  await editor.reload();await expect(editorPanel.getByRole('button',{name:/准备下月/})).toBeVisible();
  await editorPanel.getByRole('button',{name:/准备下月/}).click();
  await expect(editorNextRow.locator('[data-label="计划完成时间"]')).toHaveText(updatedDue);
  await expect(editorNextRow.locator('.rt-red strong')).toHaveText(['匿名图纸模块',nextName]);
  await expect(editorNextTable.getByRole('row').filter({hasText:secondName}).locator('[data-label="计划完成时间"]')).toHaveText(secondDue);
  await expect(editorPanel.getByRole('button',{name:'确认下月计划',exact:true})).toHaveCount(0);
  await leadPanel.getByRole('button',{name:/^本月 /}).click();
  await editorPanel.getByRole('button',{name:/^本月 /}).click();
  await expect(leadCell).toContainText('建筑复核');
  await editorPanel.locator('.collaboration-blocker summary').click();
  await cell(editor,'pilot-source-one:blocker').fill('待核对接口尺寸');
  await expect(cell(lead,'pilot-source-one:blocker')).toHaveText('待核对接口尺寸',{timeout:18000});
  await expect(status(editor)).toHaveAttribute('data-state','saved');

  const artifacts = '.local/weekly-collaboration-browser';
  await mkdir(artifacts, { recursive: true });
  await lead.locator('[data-weekly-collaboration]').screenshot({ path: artifacts + '/desktop.png' });
  await lead.screenshot({ path: artifacts + '/current-report-desktop.png', fullPage: true });
  await editor.setViewportSize({ width: 390, height: 844 });
  const editorMain = editor.locator('main');
  assert.ok(await editorMain.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await editor.locator('[data-weekly-collaboration]').screenshot({ path: artifacts + '/mobile.png' });

  const unauthorized = await editor.request.post(fixture.base + '/api/weekly-collaboration/publish', {
    headers, data: { week: fixture.week, plan_id:planId, revision: 0, operation_id: randomUUID() }
  });
  assert.equal(unauthorized.status(), 403);
  const stale = await lead.request.post(fixture.base + '/api/weekly-collaboration/publish', {
    headers, data: {week:fixture.week, plan_id:planId, revision:0, operation_id:randomUUID()}
  });
  assert.equal(stale.status(),409);
  const oldPlan = await editor.request.post(fixture.base + '/api/weekly-collaboration/change', {
    headers, data: {week:fixture.week,plan_id:randomUUID(),cell:'pilot-source-one:prog',update:'AAA=',operation_id:randomUUID()}
  });
  assert.equal(oldPlan.status(),409);
  const publishing = lead.waitForResponse(response => response.url().endsWith('/api/weekly-collaboration/publish'));
  await lead.locator('[data-collaboration-publish]').click();
  const published = await publishing;
  assert.equal(published.status(), 200, JSON.stringify((await published.json()).error));
  const replay = await lead.request.post(fixture.base + '/api/weekly-collaboration/publish', {
    headers, data:published.request().postDataJSON()
  });
  assert.equal(replay.status(),200);
  assert.equal((await replay.json()).data.report.id,(await published.json()).data.report.id);
  const stored = (await fixture.admin.query("SELECT author_id,biz FROM public.reports WHERE project_id='hf' AND line='设计部'")).rows;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].author_id, 'design-pilot-lead');
  assert.deepEqual(stored[0].biz.attachments, [attachmentId]);
  assert.equal(stored[0].biz.items[0].source_id, source.source_id);
  for (const phrase of ['已完成会签', '建筑复核', '机电复核']) assert.ok(stored[0].biz.items[0].prog.includes(phrase));
  const audit = (await fixture.admin.query("SELECT DISTINCT actor_id FROM app_private.weekly_collaboration_operations WHERE project_id='hf' AND line='设计部' AND kind='edit' ORDER BY actor_id")).rows;
  assert.deepEqual(audit.map(row=>row.actor_id),['design-pilot-editor','design-pilot-lead']);
  const overview = lead.locator('.professional-overview[data-report-id]');
  await expect(overview).toContainText('本期专业汇总');
  await expect(overview).toContainText('建筑复核');
  await expect(overview).toContainText('机电复核');
  await expect(overview).toContainText('待核对接口尺寸');
  await expect(overview).not.toContainText('组员准备下月图纸');
  await expect(overview).toContainText('协同验收附件.png');
  const moduleHeaderLines = await overview.getByRole('columnheader',{name:'模块或类别'}).evaluate(node => {
    const text = document.createRange();
    text.selectNodeContents(node);
    return new Set(Array.from(text.getClientRects(),rect=>Math.round(rect.top))).size;
  });
  assert.equal(moduleHeaderLines,1);
  await overview.screenshot({ path: artifacts + '/submitted-overview.png' });
  await editor.locator('[data-collaboration-result]').click();
  await expect(editor.locator('.professional-overview[data-report-id]')).toContainText('机电复核');
  await editor.getByRole('button',{name:'本期填报',exact:true}).first().click();
  await editor.getByRole('button',{name:'本期专业汇总',exact:true}).click();
  await expect(editor.locator('.professional-overview[data-report-id]')).toContainText('机电复核');

  for (const page of [lead, editor]) {
    await page.getByRole('button',{name:'返回本期填报',exact:true}).click();
    await expect(page.locator('[data-collaboration-result]')).toBeVisible();
  }
  const withdraw = lead.getByRole('button',{name:'撤回周报并修改',exact:true});
  await expect(withdraw).toBeEnabled();
  const memberWithdraw = editor.getByRole('button',{name:'撤回周报并修改',exact:true});
  await expect(memberWithdraw).toBeVisible();
  await expect(memberWithdraw).toBeDisabled();
  await expect(memberWithdraw).toHaveAccessibleDescription(/负责人|提交人/);
  await expect(lead.locator('#collaboration-withdraw-reason')).toBeHidden();
  const withdrawRequests = () => requests.filter(url=>url.endsWith('/api/weekly-collaboration/withdraw')).length;
  const attempts = withdrawRequests();
  lead.once('dialog',dialog=>dialog.dismiss());
  await withdraw.click();
  assert.equal(withdrawRequests(), attempts);
  await expect(lead.locator('[data-collaboration-result]')).toBeVisible();
  await leadPanel.screenshot({ path: artifacts + '/withdraw-report-entry.png' });

  lead.once('dialog',dialog=>dialog.accept());
  const withdrawing = lead.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/withdraw'));
  await withdraw.click();
  const withdrawn = await withdrawing;
  assert.equal(withdrawn.status(),200,JSON.stringify((await withdrawn.json()).error));
  await expect(lead.locator('[data-collaboration-result]')).toBeHidden();
  await expect(editor.locator('[data-collaboration-result]')).toBeHidden({timeout:18000});
  await expect(leadCell).toBeEditable();
  await expect(editorCell).toBeEditable();
  await expect(leadCell.locator('strong')).toContainText('已完成会签');
  await expect(cell(lead,'pilot-source-one:blocker')).toHaveText('待核对接口尺寸');
  const selectedAttachment = lead.getByRole('checkbox',{name:'将协同验收附件.png选入本期填报'});
  await expect(selectedAttachment).toBeChecked();
  await selectedAttachment.click();
  await expect(lead.locator('.report-attachment-library summary')).toContainText('1 件');
  await lead.reload();
  await expect(leadCell).toBeEditable();
  await lead.locator('.report-attachment-library summary').click();
  await expect(selectedAttachment).not.toBeChecked();
  await selectedAttachment.click();
  await expect(selectedAttachment).toBeChecked();

  await editorCell.press('End');
  await editor.keyboard.insertText('、撤回后复核');
  await expect(leadCell).toContainText('撤回后复核',{timeout:18000});
  await expect(editor.locator('[data-collaboration-publish]')).toBeHidden();
  const publishingAgain = lead.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/publish'));
  await lead.locator('[data-collaboration-publish]').click();
  const publishedAgain = await publishingAgain;
  assert.equal(publishedAgain.status(),200,JSON.stringify((await publishedAgain.json()).error));
  const republishedReport = (await publishedAgain.json()).data.report;
  assert.deepEqual(republishedReport.biz.attachments,[attachmentId]);
  assert.ok(republishedReport.biz.items[0].prog.includes('撤回后复核'));
  await expect(overview).toContainText('撤回后复核');
  await expect(editor.locator('[data-collaboration-result]')).toBeVisible({timeout:18000});
  await expect(editorPanel).toContainText('撤回后复核');

  await fixture.admin.query("DELETE FROM public.project_members WHERE project_id='hf' AND user_id='design-pilot-editor'");
  const revoked = await editor.request.post(fixture.base + '/api/weekly-collaboration/open',{headers,data:{week:fixture.week}});
  assert.equal(revoked.status(),403);
  assert.deepEqual(errors, []);
});

test('已确认月计划下两人可补充本周事项，负责人提交后同步到原月计划', {timeout: 90000}, async t => {
  const fixture = await createFixture(t);
  const receiver = 'design-pilot-coordination-receiver';
  await fixture.admin.query('INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,$2,$3)',
    [receiver,receiver+'@example.invalid','unused-anonymous-fixture']);
  await fixture.admin.query("INSERT INTO public.profiles(user_id,name,role,status,project_id,biz_line) VALUES($1,'匿名协调承办人','pm','approved','hf','建筑结构设计')",[receiver]);
  await fixture.admin.query("INSERT INTO public.project_members(user_id,project_id,role_in_project) VALUES($1,'hf','pm')",[receiver]);
  const followup = '协助核对匿名现场图纸交接';
  const delegatedFollowup = '补充匿名图纸复核意见';
  // An earlier ISO reporting week can be submitted after this week begins.
  const [origin] = (await fixture.admin.query(
    `INSERT INTO public.reports(project_id,line,period,author_id,author_name,coord_items,submitted_at)
     VALUES('hf','设计部',($1::date-14)::text,'design-pilot-lead','匿名设计提报人',$2::jsonb,
       ($1::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
     RETURNING id::text AS id`,
    [fixture.week, JSON.stringify([
      {source_id:'browser-coord',who_id:'design-pilot-editor',who:'匿名设计协作者',what:followup,by:fixture.week},
      {source_id:'browser-delegated',who_id:'design-pilot-editor',who:'匿名设计协作者',what:delegatedFollowup,by:fixture.week}
    ])]
  )).rows;
  const followupKey = 'coord:hf:' + origin.id + ':coord:browser-coord';
  const delegatedKey = 'coord:hf:' + origin.id + ':coord:browser-delegated';
  const browser = await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const errors=[], requests=[];
  const [ops,lead,editor] = await Promise.all([
    login(browser,fixture,'demo-ops',errors,requests),
    login(browser,fixture,'design-pilot-lead',errors,requests),
    login(browser,fixture,'design-pilot-editor',errors,requests)
  ]);
  const scope={project_id:'hf',line:'设计部',week:fixture.week};
  const headers={Origin:fixture.base};
  const original={source_id:'approved-structure-item',mod:'图纸',name:'原定图纸会签',due:fixture.month+'-20'};
  const planRequest={project_id:scope.project_id,line:scope.line,month:fixture.month};
  const confirmed=await lead.request.post(fixture.base+'/api/monthly-plans/confirm',{
    headers,data:{...planRequest,items:[original]}
  });
  assert.equal(confirmed.status(),200,JSON.stringify((await confirmed.json()).error));
  const planId=(await confirmed.json()).data.id;
  const settings=await ops.request.post(fixture.base+'/api/weekly-collaboration/settings',{
    headers,data:{...scope,submitter_id:'design-pilot-lead',member_ids:['design-pilot-editor']}
  });
  assert.equal(settings.status(),200,JSON.stringify((await settings.json()).error));
  await Promise.all([openWorkspace(lead),openWorkspace(editor)]);
  await expectSharedReportLayout(editor);
  const outgoing = '请协助复核匿名现场图纸';
  const draftCoordination = editor.locator('[data-weekly-coordination]');
  const firstRecipient = draftCoordination.locator('#wc_who_0');
  await expect(firstRecipient).toBeEnabled();
  const searchButton=draftCoordination.getByRole('button',{name:'搜索协调对象',exact:true}).first();
  const search=draftCoordination.getByRole('searchbox',{name:'搜索协调对象姓名'}).first();
  await expect(search).toBeHidden();
  const [selectBox,iconBox]=await Promise.all([firstRecipient.boundingBox(),searchButton.boundingBox()]);
  assert.ok(selectBox && iconBox && iconBox.x>=selectBox.x+selectBox.width-2 && Math.abs(iconBox.y-selectBox.y)<=1);
  await searchButton.click();
  await expect(search).toBeFocused();
  const recipientName=(await firstRecipient.locator('option[value="'+receiver+'"]').getAttribute('data-person-name')).trim();
  await search.fill('没有匹配的匿名姓名');
  await expect(draftCoordination.getByRole('status').filter({hasText:'未找到匹配姓名'})).toBeVisible();
  await expect(firstRecipient.locator('option[value="'+receiver+'"]')).toHaveCount(0);
  await search.fill(recipientName);
  await search.press('Enter');
  await expect(firstRecipient).toHaveValue(receiver);
  await expect(search).toBeHidden();
  await searchButton.click();
  await search.fill('保留已选人');
  await search.press('Escape');
  await expect(searchButton).toBeFocused();
  await expect(firstRecipient).toHaveValue(receiver);
  const coordinationEditor = draftCoordination.locator('.ql-editor').first();
  await coordinationEditor.fill(outgoing);
  await coordinationEditor.press('Control+A');
  await editor.getByRole('toolbar',{name:'所选文字格式'}).getByRole('button',{name:'标红',exact:true}).click();
  await draftCoordination.locator('#wc_by_0').fill(fixture.week);
  const coordinationSaved = editor.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/coordination'));
  await draftCoordination.getByRole('button',{name:'保存协调事项',exact:true}).click();
  const savedCoordination = await coordinationSaved;
  assert.equal(savedCoordination.status(),200,JSON.stringify((await savedCoordination.json()).error));
  const savedRow = (await savedCoordination.json()).data.rows[0];
  await expect(lead.locator('[data-weekly-coordination] .ql-editor [style*="color"]').first()).toHaveText(outgoing,{timeout:18000});
  const followupRow = (page,key=followupKey) => page.locator('[data-followup-key="' + key + '"]');
  await expect(followupRow(editor)).toContainText(followup);
  await expect(followupRow(lead)).toContainText('承办人 匿名设计协作者');
  const feedback = fixture.week+'已全部完成。';
  await followupRow(editor).locator('.ql-editor').fill(feedback);
  const feedbackSaved = editor.waitForResponse(response => response.url().endsWith('/api/weekly-collaboration/followups'));
  const editorFooter=editor.locator('[data-weekly-collaboration-footer]');
  await editorFooter.getByRole('button', {name:'保存本期反馈', exact:true}).click();
  const feedbackResponse = await feedbackSaved;
  assert.equal(feedbackResponse.status(),200,JSON.stringify((await feedbackResponse.json()).error));
  await editor.reload();
  await openWorkspace(editor);
  await expect(followupRow(editor).locator('.ql-editor')).toHaveText(feedback);
  await expect(followupRow(lead).locator('.ql-editor')).toHaveText(feedback,{timeout:18000});
  const leadPanel=lead.locator('[data-weekly-collaboration]');
  const editorPanel=editor.locator('[data-weekly-collaboration]');
  const add=editorPanel.getByRole('button',{name:'＋ 新增本周事项',exact:true});
  await expect(add).toBeEnabled();
  await expect(leadPanel.getByRole('row').filter({hasText:original.name}).getByRole('button',{name:'修改事项',exact:true})).toHaveCount(0);
  await expect(editorFooter.locator('[data-collaboration-publish]')).toBeHidden();

  await add.click();
  await expect(editorPanel.getByText('负责人提交周报后同步至本月计划。',{exact:false})).toBeVisible();
  await editorPanel.getByLabel('模块',{exact:true}).fill('施工配合');
  await editorPanel.getByLabel('事项',{exact:true}).fill('临时补充现场图纸复核');
  await editorPanel.getByLabel('完成时间',{exact:true}).fill(fixture.week);
  const saved=editor.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/items'));
  await editorPanel.getByRole('button',{name:'添加事项',exact:true}).click();
  const response=await saved;
  assert.equal(response.status(),200,JSON.stringify((await response.json()).error));
  const draft=(await response.json()).data;
  assert.equal(draft.plan.weekly_supplement_ids.length,1);
  const newId=draft.plan.weekly_supplement_ids[0];
  const newRow=leadPanel.getByRole('row').filter({hasText:'临时补充现场图纸复核'});
  await expect(newRow.getByText('本周新增',{exact:true})).toBeVisible({timeout:18000});
  await expect(newRow.getByRole('button',{name:'修改事项',exact:true})).toBeEnabled();
  const before=await lead.request.post(fixture.base+'/api/monthly-plans/list',{headers,data:planRequest});
  assert.equal(before.status(),200);
  const [originalPlan]=(await before.json()).data;
  assert.deepEqual(originalPlan.items.map(item=>item.source_id),[original.source_id]);

  const updated=lead.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/items'));
  await newRow.getByRole('button',{name:'修改事项',exact:true}).click();
  const amended=leadPanel.locator('[data-item-editor="name"] .ql-editor');
  await amended.fill('临时补充现场图纸复核及会签');
  await amended.press('Control+A');
  await lead.getByRole('toolbar',{name:'所选文字格式'}).getByRole('button',{name:'加粗',exact:true}).click();
  await lead.getByRole('toolbar',{name:'所选文字格式'}).getByRole('button',{name:'标红',exact:true}).click();
  await leadPanel.getByRole('button',{name:'保存事项',exact:true}).click();
  assert.equal((await updated).status(),200);
  await expect(editorPanel.getByRole('row').filter({hasText:'临时补充现场图纸复核及会签'})).toBeVisible({timeout:18000});
  await cell(editor,newId+':prog').fill('完成。');
  await expect(cell(lead,newId+':prog')).toHaveText('完成。',{timeout:18000});
  await expect(leadPanel.getByRole('columnheader')).toHaveText(['序号','模块','事项','计划完成时间','当周进展','实际完成时间']);
  const dateCell=newId+':actual_date';
  const dateInput=page=>page.locator('[data-actual-date="'+dateCell+'"]');
  await dateInput(editor).fill(fixture.week);
  await dateInput(editor).blur();
  await expect(dateInput(lead)).toHaveValue(fixture.week,{timeout:18000});
  const changeDate=data=>lead.request.post(fixture.base+'/api/weekly-collaboration/change',
    {headers,data:{...scope,plan_id:planId,cell:dateCell,operation_id:randomUUID(),...data}});
  assert.equal((await changeDate({actual_date:'',previous_date:''})).status(),409);
  assert.equal((await changeDate({actual_date:'2099-01-02',previous_date:fixture.week})).status(),400);
  const leadFooter=lead.locator('[data-weekly-collaboration-footer]');
  await expect(lead.locator('#report-attachments + [data-weekly-collaboration-footer]')).toHaveCount(1);
  await expect(lead.getByRole('button',{name:'保存本期反馈',exact:true})).toHaveCount(0);
  await expect(leadPanel.locator('[data-collaboration-publish]')).toHaveCount(0);
  const publish=leadFooter.getByRole('button',{name:'保存并提交专业周报',exact:true});
  await expect(publish).toBeEnabled({timeout:18000});
  await publish.click();
  await expect(leadPanel).toContainText('填写 1 项当周进展');
  await cell(lead,original.source_id+':prog').fill('暂无进展，等待接口资料');
  await expect(publish).toBeEnabled({timeout:18000});
  await publish.click();
  await expect(followupRow(lead,delegatedKey).locator('.ql-editor')).toBeFocused();
  const delegatedFeedback='完成。';
  await followupRow(lead,delegatedKey).locator('.ql-editor').fill(delegatedFeedback);
  const artifacts='.local/weekly-collaboration-browser';
  await mkdir(artifacts,{recursive:true});
  await leadPanel.screenshot({path:artifacts+'/weekly-supplement-desktop.png'});
  await lead.locator('[data-weekly-coordination]').screenshot({path:artifacts+'/weekly-coordination-desktop.png'});
  await lead.locator('.reporter-followups').screenshot({path:artifacts+'/weekly-followups-delegation-desktop.png'});
  await leadFooter.screenshot({path:artifacts+'/weekly-report-footer-desktop.png'});
  lead.once('dialog',async dialog=>{
    assert.match(dialog.message(),/同步至本月计划/);
    await dialog.accept();
  });
  const formal=lead.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/publish'));
  await publish.click();
  const published=await formal;
  assert.equal(published.status(),200,JSON.stringify((await published.json()).error));
  const report=(await published.json()).data.report;
  const supplement=report.biz.items.find(item=>item.source_id===newId);
  const official=new Map(report.biz.followups.map(row=>[row.source_key,row]));
  assert.equal(official.size,2);
  assert.equal(official.get(followupKey).owner_name,'匿名设计协作者');
  assert.equal(official.get(followupKey).progress,feedback);
  assert.equal(official.get(followupKey).filled_by,'design-pilot-editor');
  assert.equal(official.get(delegatedKey).owner_id,'design-pilot-editor');
  assert.equal(official.get(delegatedKey).progress,delegatedFeedback);
  assert.equal(official.get(delegatedKey).filled_by,'design-pilot-lead');
  const automated=(await fixture.admin.query('SELECT source_key FROM public.completion_requests WHERE source_key=ANY($1::text[])',[[
    followupKey,delegatedKey
  ]])).rows;
  assert.deepEqual(automated,[],'coordination feedback awaits review even when the formal progress names an actual date');
  const noDateRow=followupRow(editor,delegatedKey);
  const priorReviewButton=noDateRow.getByRole('button',{name:'提交管理员审核',exact:true});
  await expect(priorReviewButton).toBeVisible({timeout:18000});
  await expect(followupRow(editor).getByRole('button',{name:'提交管理员审核',exact:true})).toBeVisible();
  await expect(followupRow(lead,delegatedKey).getByRole('button',{name:'提交管理员审核',exact:true})).toHaveCount(0);
  await followupRow(editor).getByRole('button',{name:'提交管理员审核',exact:true}).click();
  const requestDialog=editor.getByRole('dialog',{name:'事项申报与审核'});
  await expect(requestDialog.getByLabel('实际完成日期')).toHaveValue(fixture.week);
  await requestDialog.getByRole('button',{name:'关闭审核详情'}).click();
  await noDateRow.screenshot({path:artifacts+'/reported-completion-date.png'});
  const crossOwner=await lead.request.post(fixture.base+'/api/completions/progress-date',{headers,data:{
    report_id:String(report.id),source_key:delegatedKey,completion_date:fixture.week
  }});
  assert.equal(crossOwner.status(),403);
  const oldShortcut=await editor.request.post(fixture.base+'/api/completions/progress-date',{headers,data:{
    report_id:String(report.id),source_key:delegatedKey,completion_date:fixture.week
  }});
  assert.equal(oldShortcut.status(),409);
  await priorReviewButton.click();
  await expect(requestDialog.getByLabel('完成说明')).toHaveValue(delegatedFeedback);
  await requestDialog.getByLabel('实际完成日期').fill(fixture.week);
  const [submittedForReview]=await Promise.all([
    editor.waitForResponse(response=>response.url().endsWith('/api/completions/request')),
    requestDialog.getByRole('button',{name:'提交管理员审核',exact:true}).click()
  ]);
  const submittedBody=await submittedForReview.json();
  assert.equal(submittedForReview.status(),200,JSON.stringify(submittedBody.error));
  assert.equal(submittedBody.data.status,'pending');
  assert.equal(submittedBody.data.source_snapshot.coordination_review.report_id,String(report.id));
  await requestDialog.getByRole('button',{name:'关闭审核详情'}).click();
  await expect(noDateRow).toContainText('待审核');
  await ops.getByRole('button',{name:'事项管理',exact:true}).click();
  await ops.getByRole('button',{name:'完成与延期审核',exact:true}).click();
  const reviewQueue=ops.locator('.completion-queue');
  await reviewQueue.getByLabel('审核范围').selectOption('coordination');
  const reviewRow=reviewQueue.getByRole('row').filter({hasText:delegatedFollowup});
  await expect(reviewRow).toContainText('正式反馈周 '+fixture.week);
  await reviewRow.getByRole('button',{name:'审核销项',exact:true}).click();
  const reviewDialog=ops.getByRole('dialog',{name:'事项申报与审核'});
  await expect(reviewDialog.getByText('周报原反馈',{exact:true})).toBeVisible();
  await expect(reviewDialog).toContainText(delegatedFeedback);
  await expect(reviewDialog).toContainText(fixture.week);
  const [reviewed]=await Promise.all([
    ops.waitForResponse(response=>response.url().endsWith('/api/completions/review')),
    reviewDialog.getByRole('button',{name:'通过并销项',exact:true}).click()
  ]);
  const reviewedBody=await reviewed.json();
  assert.equal(reviewed.status(),200,JSON.stringify(reviewedBody.error));
  assert.equal(reviewedBody.data.status,'approved');
  assert.equal(reviewedBody.data.reviewer_id,'demo-ops');
  await reviewDialog.getByRole('button',{name:'关闭审核详情'}).click();
  await editor.getByRole('button',{name:'更新待办事项',exact:true}).click();
  await expect(noDateRow).toContainText('由 匿名设计提报人 代填');
  assert.deepEqual(report.coord_items.map(row=>[row.source_id,row.who_id,row.what,row.by]),[
    [savedRow.source_id,receiver,outgoing,fixture.week]
  ]);
  assert.equal(supplement.prog,'完成。');
  assert.equal(supplement.actual_completion_date,fixture.week);
  const [recognizedItem]=(await fixture.admin.query(`SELECT status,reviewer_name,completion_date::text AS completed_on
    FROM public.completion_requests WHERE source_key=$1`,['monthly:hf:'+planId+':'+newId])).rows;
  assert.deepEqual(recognizedItem,{status:'approved',reviewer_name:'系统识别',completed_on:fixture.week});
  assert.equal(report.biz.monthly_plan_id,planId);
  const after=await lead.request.post(fixture.base+'/api/monthly-plans/list',{headers,data:planRequest});
  assert.equal(after.status(),200);
  const [synced]=(await after.json()).data;
  assert.equal(synced.id,planId);
  assert.deepEqual(synced.items[0],originalPlan.items[0]);
  assert.equal(synced.items.find(item=>item.source_id===newId).actual_completion_date,undefined);
  const formatting={ops:[{insert:'临时补充现场图纸复核及会签',attributes:{bold:true,color:'#d81e06'}}]};
  assert.deepEqual(synced.rich_text.fields['items.1.name'],formatting);
  assert.deepEqual(report.rich_text.fields['biz.items.1.name'],formatting);
  assert.deepEqual(synced.items.slice(1).map(item=>[item.source_id,item.name,item.due]),[
    [newId,'临时补充现场图纸复核及会签',fixture.week]
  ]);
  const lateFollowup='较早收到但正式周报尚未反馈的匿名事项';
  const [lateReport]=(await fixture.admin.query(
    `INSERT INTO public.reports(project_id,line,period,author_id,author_name,coord_items)
     VALUES('hf','建筑结构设计',($1::date-7)::text,$2,'匿名提报人',$3::jsonb) RETURNING id::text AS id`,
    [fixture.week,receiver,JSON.stringify([{source_id:'late-review',who_id:'design-pilot-editor',what:lateFollowup,by:fixture.week}])]
  )).rows;
  const lateKey='coord:hf:'+lateReport.id+':coord:late-review';
  await expect(editor.locator('[data-collaboration-result]')).toBeVisible({timeout:18000});
  await editor.getByRole('button',{name:'更新待办事项',exact:true}).click();
  const pendingReview=followupRow(editor,lateKey);
  await expect(pendingReview).toContainText(lateFollowup);
  await expect(pendingReview).toContainText('待补填 · 未纳入已提交周报');
  await expect(pendingReview.locator('.ql-editor')).toHaveCount(0);
  await expect(followupRow(editor,delegatedKey)).toContainText('由 匿名设计提报人 代填');
  const [unchanged]=(await fixture.admin.query('SELECT biz FROM public.reports WHERE id=$1',[report.id])).rows;
  assert.deepEqual(unchanged.biz.followups,report.biz.followups);
  await lead.getByRole('button',{name:'返回本期填报',exact:true}).click();
  const protectedReport=lead.getByRole('button',{name:'撤回周报并修改',exact:true});
  await expect(protectedReport).toBeVisible();
  await expect(protectedReport).toBeEnabled();
  await expect(protectedReport).toHaveAccessibleDescription(/自动销项|系统识别/);
  await expect(lead.locator('#toast')).toBeHidden();
  await leadFooter.screenshot({path:artifacts+'/withdraw-protected-desktop.png'});
  await lead.setViewportSize({width:390,height:844});
  assert.ok(await leadFooter.evaluate(node=>node.scrollWidth<=node.clientWidth));
  const reasonBox=await lead.locator('#collaboration-withdraw-reason').boundingBox();
  const actionBox=await protectedReport.boundingBox();
  assert.ok(reasonBox.y+reasonBox.height<=actionBox.y && actionBox.width>115,'撤回操作横排在说明下方');
  await leadFooter.screenshot({path:artifacts+'/withdraw-protected-mobile.png'});
  await expect(lead.getByRole('button',{name:'修改其余内容并重提',exact:true})).toHaveCount(0);
  await expect(editor.getByRole('button',{name:'撤回周报并修改',exact:true})).toBeDisabled();
  const amendment=lead.getByRole('region',{name:'修改已提交周报',exact:true});
  const selectRow=amendment.getByLabel('选择事项');
  const originalField=amendment.getByRole('textbox',{name:'当周进展',exact:true});
  await protectedReport.click();
  await expect(amendment.locator('[data-amend-summary]')).toHaveText('2 项受保护（只读） · 2 项可修改');
  const followupOption=key=>'followups:'+report.biz.followups.findIndex(row=>row.source_key===key);
  await selectRow.selectOption(followupOption(delegatedKey));
  await expect(amendment.locator('[data-amend-fields]')).toContainText(delegatedFeedback);
  await expect(amendment.locator('[data-amend-fields] [contenteditable="true"]')).toHaveCount(0);
  await selectRow.selectOption(followupOption(followupKey));
  await expect(amendment.locator('[data-amend-fields] [contenteditable="true"]')).toHaveCount(1);
  await selectRow.selectOption('items:1');
  await expect(amendment.locator('[data-amend-fields]')).toContainText('完成。');
  await expect(amendment.locator('[data-amend-fields] [contenteditable="true"]')).toHaveCount(0);
  await selectRow.selectOption('items:0');
  await originalField.fill('取消的修改');
  await amendment.getByRole('button',{name:'取消修改'}).click();
  await protectedReport.click();
  await expect(originalField).toHaveText(report.biz.items[0].prog);
  const revised='图纸已补齐，等待复核意见';
  await originalField.fill(revised);
  await originalField.press('Control+a');
  await originalField.press('Control+b');
  await selectRow.selectOption('items:1');
  await selectRow.selectOption('items:0');
  await expect(originalField.locator('strong')).toHaveText(revised);
  const progressBox=await originalField.boundingBox(), nextFieldBox=await amendment.getByText('卡点',{exact:true}).boundingBox();
  assert.ok(progressBox.y+progressBox.height<=nextFieldBox.y,'进展编辑框与卡点标题不重叠');
  await amendment.screenshot({path:artifacts+'/protected-amendment-mobile.png'});
  await lead.setViewportSize({width:1440,height:1000});
  await amendment.getByText('追加协调事项',{exact:true}).click();
  await amendment.getByRole('button',{name:'添加协调事项'}).click();
  await amendment.getByLabel('接收人').selectOption(receiver);
  const extraCoord='追加匿名复核协调事项';
  await amendment.getByRole('textbox',{name:'协调事项内容'}).fill(extraCoord);
  await amendment.getByLabel('最晚日期').fill(fixture.week);
  await amendment.getByText('追加附件',{exact:true}).click();
  const uploadResponse=lead.waitForResponse(response=>response.url().includes('/api/report-attachments/upload?'));
  await amendment.getByLabel('上传追加附件').setInputFiles({
    name:'匿名追加附件.png',mimeType:'image/png',
    buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  });
  const additionUpload=await uploadResponse;
  assert.equal(additionUpload.status(),200);
  const additionFile=(await additionUpload.json()).data;
  await expect(amendment.getByRole('checkbox',{name:'匿名追加附件.png'})).toBeChecked();
  await amendment.screenshot({path:artifacts+'/protected-amendment-desktop.png'});
  const completions=()=>fixture.admin.query('SELECT * FROM public.completion_requests ORDER BY id').then(result=>result.rows);
  const protectedRows=await completions();
  const requestBodies=[];
  await lead.route('**/api/weekly-collaboration/amend',async route=>{
    requestBodies.push(route.request().postDataJSON());
    if(requestBodies.length===1){
      const response=await route.fetch();
      assert.equal(response.status(),200,await response.text());
      await route.fulfill({status:503,json:{error:{message:'提交回执暂未送达，请重试。'}}});
    }else await route.continue();
  });
  const resubmit=amendment.getByRole('button',{name:'重新提交周报',exact:true});
  await resubmit.click();
  await expect(amendment.locator('[data-amend-notice]')).toContainText('提交回执暂未送达');
  const replay=lead.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/amend') && response.status()===200);
  await resubmit.click();
  const resubmitted=(await (await replay).json()).data.report;
  await expect(lead.getByRole('button',{name:'返回本期填报',exact:true})).toBeVisible();
  await expect(editor.locator('[data-collaboration-table]')).toContainText(revised,{timeout:18000});
  assert.equal(String(resubmitted.id),String(report.id));
  assert.deepEqual(requestBodies[1],requestBodies[0]);
  assert.equal(resubmitted.biz.items[0].prog,revised);
  assert.deepEqual(resubmitted.rich_text.fields['biz.items.0.prog'],{ops:[{insert:revised,attributes:{bold:true}}]});
  assert.deepEqual(resubmitted.biz.items[1],supplement);
  assert.deepEqual(resubmitted.rich_text.fields['biz.items.1.name'],formatting);
  assert.deepEqual(resubmitted.biz.followups,report.biz.followups);
  assert.deepEqual(resubmitted.coord_items.slice(0,-1),report.coord_items);
  assert.equal(resubmitted.coord_items.at(-1).what,extraCoord);
  assert.equal(resubmitted.coord_items.at(-1).who_id,receiver);
  assert.deepEqual(resubmitted.biz.attachments,[...(report.biz.attachments || []),additionFile.id]);
  assert.deepEqual(await completions(),protectedRows);
  assert.equal(resubmitted.history.length,(report.history?.length || 0)+1);
  assert.deepEqual(errors,[]);
});

test('独立住宅保留同周旧综合报告，仍可选择本人专业协同填报并查看正式总览', {timeout: 60000}, async t => {
  const fixture = await createFixture(t);
  const projectId='demo-res';
  const legacyReport=(await fixture.admin.query("UPDATE public.reports SET period=$1 WHERE project_id=$2 AND line='综合' RETURNING *",[fixture.week,projectId])).rows[0];
  assert.ok(legacyReport);
  const browser = await chromium.launch({channel:'msedge',headless:true});
  t.after(() => browser.close());
  const errors = [], requests = [];
  const [ops, housing] = await Promise.all([
    login(browser,fixture,'demo-ops',errors,requests),
    login(browser,fixture,'demo-pm-res',errors,requests)
  ]);
  const headers = {Origin:fixture.base};
  const line = '工程';
  await ops.getByRole('button',{name:'系统设置',exact:true}).click();
  await ops.getByRole('button',{name:'周报协同设置',exact:true}).click();
  await ops.locator('[data-weekly-collaboration-project]').selectOption(projectId);
  await ops.locator('[data-weekly-collaboration-profession]').selectOption(line);
  await ops.locator('[data-weekly-collaboration-submitter]').selectOption('demo-pm-res');
  const designation = ops.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/settings') &&
    response.request().postDataJSON()?.submitter_id==='demo-pm-res');
  await ops.locator('[data-weekly-collaboration-designate]').click();
  const configured = await designation;
  assert.equal(configured.status(),200,JSON.stringify((await configured.json()).error));
  assert.equal(configured.request().postDataJSON().project_id,projectId);
  assert.equal(configured.request().postDataJSON().line,line);
  const profession=housing.locator('#planResLine');
  await expect(profession).toHaveValue('综合');
  await profession.selectOption(line);
  await openWorkspace(housing,projectId);
  const workspace = housing.locator('[data-weekly-collaboration]');
  await expect(housing.locator('.planning-mainnav')).not.toContainText('协同填报');
  await expect(housing.locator('[aria-label="本期填报信息"]')).toBeVisible();
  await expectSharedReportLayout(housing);
  await expect(workspace.getByRole('columnheader')).toHaveText(['序号','项目','模块','事项','计划完成时间','当周进展','实际完成时间']);
  await workspace.getByRole('button',{name:'＋ 增加事项'}).click();
  await workspace.getByLabel('模块',{exact:true}).fill('住宅工程');
  await workspace.getByLabel('事项',{exact:true}).fill('匿名住宅楼层复核');
  await workspace.getByRole('button',{name:'添加事项'}).click();
  const housingRow=workspace.getByRole('row').filter({hasText:'匿名住宅楼层复核'});
  await expect(housingRow.locator('td[data-label="序号"]')).toHaveText('1');
  await expect(housingRow.locator('td[data-label="项目"]')).toHaveText(/住宅/);
  const housingDate=housingRow.getByLabel('第1项实际完成时间');
  await housingDate.fill(fixture.week);
  await housingDate.blur();
  await expect(workspace.locator('[data-collaboration-status]')).toHaveAttribute('data-state','saved');
  const roomScope={project_id:projectId,line,week:fixture.week};
  const opened=await housing.request.post(fixture.base+'/api/weekly-collaboration/open',{headers,data:roomScope});
  assert.equal(opened.status(),200);
  const dateOnlyPlan=(await opened.json()).data.plan;
  const deleteWithDate=await housing.request.post(fixture.base+'/api/weekly-collaboration/month-items',{
    headers,data:{...roomScope,month:fixture.month,revision:dateOnlyPlan.revision,action:'delete',
      source_id:dateOnlyPlan.items[0].source_id,operation_id:randomUUID()}
  });
  assert.equal(deleteWithDate.status(),409);
  assert.match((await deleteWithDate.json()).error.message,/实际完成时间/);
  const progress=workspace.locator('[data-collaboration-cell$=":prog"] .ql-editor');
  await expect(progress).toBeEditable();
  const writing=housing.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/change'));
  await progress.fill('住宅工程匿名进展');
  const changed=await writing;
  assert.equal(changed.status(),200,JSON.stringify((await changed.json()).error));
  await expect(workspace.locator('[data-collaboration-status]')).toHaveAttribute('data-state','saved');
  await housing.reload();
  await housing.locator('#planResLine').selectOption(line);
  await expect(progress).toHaveText('住宅工程匿名进展');
  await expect(housingDate).toHaveValue(fixture.week);
  await workspace.getByRole('button',{name:/准备下月/}).click();
  await workspace.getByRole('button',{name:'＋ 增加事项'}).click();
  const nextTable=workspace.locator('[data-next-month-table]');
  await expect(nextTable.getByRole('columnheader')).toHaveText(['序号','项目','模块','事项','计划完成时间']);
  const nextInput=nextTable.locator('tbody > tr[data-next-draft-row]');
  await expect(nextInput.locator('td[data-label="项目"]')).toContainText('住宅');
  await nextInput.getByRole('textbox',{name:'模块',exact:true}).fill('下月工程');
  await nextInput.getByRole('textbox',{name:'事项',exact:true}).fill('下月匿名任务');
  await workspace.getByRole('button',{name:'保存新增事项',exact:true}).click();
  await expect(workspace.locator('[data-next-month-table]')).toContainText('下月匿名任务');
  await expect(progress).not.toBeVisible();
  await workspace.getByRole('button',{name:/^本月 /}).click();
  await expect(progress).toHaveText('住宅工程匿名进展');
  await expect(housing.locator('[data-weekly-collaboration-footer] [data-collaboration-publish]')).toBeEnabled();
  await housing.evaluate(()=>window.scrollTo(0,0));
  await housing.screenshot({path:'.local/weekly-collaboration-browser/shared-month-desktop.png',fullPage:true});
  await housing.setViewportSize({width:390,height:844});
  await expect.poll(()=>housing.locator('main').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await housing.evaluate(()=>window.scrollTo(0,0));
  await housing.screenshot({path:'.local/weekly-collaboration-browser/shared-month-mobile.png',fullPage:true});
  await housing.setViewportSize({width:1440,height:1000});
  housing.once('dialog',dialog=>dialog.accept());
  await workspace.getByRole('button',{name:'确认本月计划',exact:true}).click();
  await expect(workspace.locator('[data-month-plan-status]')).toContainText('月计划已确认');
  await expect(progress).toHaveText('住宅工程匿名进展');
  housing.once('dialog',dialog=>dialog.accept());
  await workspace.getByRole('button',{name:'撤回确认并修改',exact:true}).click();
  await expect(workspace.getByRole('button',{name:'＋ 增加事项'})).toBeVisible();
  await expect(progress).toHaveText('住宅工程匿名进展');
  await housing.locator('[data-weekly-collaboration-footer] [data-collaboration-publish]').click();
  const overview=housing.locator('.professional-overview[data-report-id]');
  await expect(overview).toContainText('本期专业汇总');
  await expect(overview).toContainText('住宅工程匿名进展');
  await expect(overview.getByRole('row').filter({hasText:'匿名住宅楼层复核'}).locator('td[data-label="实际完成时间"]')).toHaveText(fixture.week);
  await expect(overview).not.toContainText('下月匿名任务');
  assert.deepEqual((await fixture.admin.query('SELECT * FROM public.reports WHERE id=$1',[legacyReport.id])).rows[0],legacyReport);
  assert.deepEqual(errors,[]);
});

test('已配置的下周可提前从填报页进入并续编，未加入的项目专业只显示提示', {timeout: 90000}, async t => {
  const fixture = await createFixture(t);
  await fixture.admin.query("INSERT INTO public.project_members(user_id,project_id,role_in_project) VALUES ('design-pilot-editor','demo-com','pm')");
  const next = new Date(fixture.week+'T00:00:00Z');
  next.setUTCDate(next.getUTCDate()+7);
  const week=next.toISOString().slice(0,10), period={week,project_id:'hf',line:'设计部',report_scope_id:null};
  const headers={Origin:fixture.base};
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const errors=[],requests=[];
  const [ops,lead,editor,outsider]=await Promise.all([
    login(browser,fixture,'demo-ops',errors,requests),
    login(browser,fixture,'design-pilot-lead',errors,requests),
    login(browser,fixture,'design-pilot-editor',errors,requests),
    login(browser,fixture,'demo-pm-com',errors,requests)
  ]);
  const configured=await ops.request.post(fixture.base+'/api/weekly-collaboration/settings',{headers,data:{
    ...period,submitter_id:'design-pilot-lead',member_ids:['design-pilot-editor']
  }});
  assert.equal(configured.status(),200);
  const sourceId=randomUUID(), label='上周同步的匿名事项';
  const seed=await lead.request.post(fixture.base+'/api/weekly-collaboration/month-items',{headers,data:{
    ...period,month:week.slice(0,7),operation_id:sourceId,revision:0,action:'add',item:{mod:'设计',name:label,due:''}
  }});
  assert.equal(seed.status(),200);
  const doc=new Y.Doc();
  doc.getText('content').insert(0,'上周已填写的进展');
  const seedProgress=await lead.request.post(fixture.base+'/api/weekly-collaboration/change',{headers,data:{
    ...period,plan_id:(await seed.json()).data.plan.id,cell:sourceId+':prog',operation_id:randomUUID(),
    update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  }});
  doc.destroy();
  assert.equal(seedProgress.status(),200);
  const periodPicker=editor.locator('#pmPeriod');
  const current=await periodPicker.inputValue();
  assert.equal(reportWeekStart(current),fixture.week);
  await expect(periodPicker.locator('option').filter({hasText:'已开放协同'})).toHaveCount(0);
  await expect(outsider.locator('#pmPeriod option').filter({hasText:'已开放协同'})).toHaveCount(0);
  const projectPicker=editor.locator('#planProject');
  await projectPicker.selectOption('demo-com');
  await editor.getByRole('button',{name:'刷新数据',exact:true}).click();
  const early=periodPicker.locator('option').filter({hasText:'已开放协同'});
  await expect(early).toHaveCount(1);
  const option=await early.getAttribute('value');
  assert.notEqual(option,current);
  await periodPicker.selectOption(option);
  await expect(projectPicker).toHaveValue('hf');
  const workspace=editor.locator('[data-weekly-collaboration]');
  await expect(workspace).toContainText(label);
  const progress=cell(editor,sourceId+':prog');
  await expect(progress).toBeEditable();
  await expect(progress).toHaveText('上周已填写的进展');
  await expect(editor.locator('[data-weekly-collaboration-footer] [data-collaboration-publish]')).toBeHidden();
  const saved=editor.waitForResponse(response=>response.url().endsWith('/api/weekly-collaboration/change'));
  await progress.fill('提前更新的匿名进展');
  assert.equal((await saved).status(),200);
  await editor.getByRole('button',{name:'刷新数据',exact:true}).click();
  await expect(progress).toHaveText('提前更新的匿名进展');
  await projectPicker.selectOption('demo-com');
  await expect(editor.getByText('该项目专业尚未开放这周的协同填报，请切换项目、专业或报告周期。')).toBeVisible();
  await expect(workspace).toHaveCount(0);
  await editor.evaluate(()=>window.App.submitReport());
  const savedReports=await fixture.admin.query('SELECT id FROM public.reports WHERE period=$1 AND author_id=$2',[option,'design-pilot-editor']);
  assert.equal(savedReports.rows.length,0);
  await periodPicker.selectOption(current);
  await expect(workspace).toHaveCount(0);
  assert.deepEqual(errors,[]);
});


test('合并住宅分期按原归属或唯一项目名称回读，无法识别的事项标注待核对', {timeout:60000}, async t=>{
  const fixture=await createFixture(t);
  await fixture.admin.query(`INSERT INTO public.projects(id,name,project_type) VALUES
    ('zhx1','匿名新城一期','res'),('zhx2','匿名新城二期','res'),('klq','匿名新城三期','res')`);
  await fixture.admin.query(`INSERT INTO public.project_members(user_id,project_id,role_in_project)
    SELECT 'demo-pm-res',id,'pm' FROM public.projects WHERE id IN ('zhx1','zhx2','klq')`);
  await fixture.admin.query("UPDATE public.profiles SET discipline='工程' WHERE user_id='demo-pm-res'");
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const errors=[], requests=[], headers={Origin:fixture.base};
  const [ops,reporter]=await Promise.all([
    login(browser,fixture,'demo-ops',errors,requests),
    login(browser,fixture,'demo-pm-res',errors,requests)
  ]);
  const scope={project_id:'zhx1',report_scope_id:'zhenghongxu-residential',line:'工程'};
  const due=fixture.month+'-25';
  const items=[
    {source_id:'recorded-phase',project_id:'zhx2',mod:'工程',name:'核对原分期',due},
    {source_id:'named-phase',mod:'验收',name:'匿名新城三期现场验收',due},
    {source_id:'unresolved-phase',mod:'工程',name:'一批次：取得联合验收意见书',due}
  ];
  const planned=await reporter.request.post(fixture.base+'/api/monthly-plans/confirm',{
    headers,data:{...scope,month:fixture.month,items}
  });
  assert.equal(planned.status(),200,JSON.stringify((await planned.json()).error));
  const configured=await ops.request.post(fixture.base+'/api/weekly-collaboration/settings',{
    headers,data:{...scope,week:fixture.week,submitter_id:'demo-pm-res'}
  });
  assert.equal(configured.status(),200,JSON.stringify((await configured.json()).error));
  await openWorkspace(reporter,scope.project_id);
  const coord=reporter.locator('[data-weekly-coordination]');
  const project=coord.locator('#wc_project_0');
  const searchButton=coord.getByRole('button',{name:'搜索协调对象',exact:true}).first();
  const peopleSearch=coord.getByRole('searchbox',{name:'搜索协调对象姓名'}).first();
  await expect(searchButton).toBeDisabled();
  await project.selectOption('zhx2');
  await expect(searchButton).toBeEnabled();
  await searchButton.click();
  await peopleSearch.fill('无结果人员');
  await expect(coord.getByText('未找到匹配姓名',{exact:true})).toBeVisible();
  await project.selectOption('');
  await expect(searchButton).toBeDisabled();
  await expect(peopleSearch).toBeHidden();
  const table=reporter.locator('[data-collaboration-table]');
  await expect(table.locator('td[data-label="项目"]')).toHaveText([
    '匿名新城二期','匿名新城三期',/分期待核对/
  ]);
  await expect(table.locator('td[data-label="序号"]')).toHaveText(['1','2','3']);
  await expect(table.locator('td[data-label="模块"]')).toHaveText(['工程','验收','工程']);
  await table.screenshot({path:'.local/weekly-collaboration-browser/residential-actual-date.png'});
  const workspace=reporter.locator('[data-weekly-collaboration]');
  await workspace.getByRole('button',{name:/准备下月/}).click();
  await workspace.getByRole('button',{name:'＋ 增加事项'}).click();
  const nextTable=workspace.locator('[data-next-month-table]');
  const batch=nextTable.locator('tbody > tr[data-next-draft-row]');
  await workspace.getByRole('button',{name:'＋ 增加一行',exact:true}).click();
  for(const [index,project,name] of [[0,'klq','复验下月第三期'],[1,'zhx2','核对下月第二期']]){
    const entry=batch.nth(index);
    await entry.locator('td[data-label="项目"] select[name="project_id"]').selectOption(project);
    await entry.getByRole('textbox',{name:'模块',exact:true}).fill('工程');
    await entry.getByRole('textbox',{name:'事项',exact:true}).fill(name);
  }
  await workspace.getByRole('button',{name:'保存新增事项',exact:true}).click();
  await expect(batch).toHaveCount(0);
  const saved=nextTable.getByRole('row').filter({hasText:'复验下月第三期'});
  await expect(saved.locator('td[data-label="项目"]')).toHaveText('匿名新城三期');
  await expect(nextTable.getByRole('row').filter({hasText:'核对下月第二期'}).locator('td[data-label="项目"]')).toHaveText('匿名新城二期');
  await saved.getByRole('button',{name:'修改事项',exact:true}).click();
  await expect(nextTable.locator('[data-next-item-editor] select[name="project_id"]')).toHaveValue('klq');
  await workspace.getByRole('button',{name:'取消',exact:true}).click();
  assert.deepEqual(errors,[]);
});
