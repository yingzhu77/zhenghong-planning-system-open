import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { initializedDatabase, testPool } from './helpers/pglite-pool.mjs';
import { createApp } from '../server/app.mjs';
import { withIdentity } from '../server/database.mjs';

const line = '土建工程（东地块）', otherLine = '招采';
const participant = 'coauthor', other = 'other', owner = 'reporter';
const addDays = (day, count) => new Date(new Date(day + 'T00:00:00Z').getTime() + count * 86400000).toISOString().slice(0, 10);

test('弘坊节点反馈按报告周、模块、账号留存并共享既有审批结果', async t => {
  const db = await initializedDatabase();
  const admin = testPool(db, null), pool = testPool(db);
  const app = createApp({ pool, config: { authCodeSecret: randomBytes(32).toString('hex'), cookieSecure: false } });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await db.close(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const tokens = new Map();
  await admin.query("INSERT INTO public.projects(id,name,project_type) VALUES('hf','隔离测试弘坊','com'),('outside','其他项目','com')");
  for (const [id, role, project, module, viewerAccess] of [
    [owner, 'pm', 'hf', line, 'full'], [participant, 'pm', 'hf', line, 'full'], [other, 'pm', 'hf', otherLine, 'full'],
    ['outsider', 'pm', 'outside', line, 'full'], ['ops', 'ops', null, null, 'full'], ['pzo', 'pzo', 'hf', null, 'full'],
    ['out-pzo', 'pzo', 'outside', null, 'full'], ['viewer', 'viewer', 'hf', null, 'full'], ['materials', 'viewer', 'hf', null, 'materials']
  ]) {
    const token = randomBytes(32).toString('base64url');
    tokens.set(id, token);
    await admin.query('INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES ($1,$2,$3)', [id, id + '@example.invalid', 'test-password-hash']);
    await admin.query("INSERT INTO public.profiles(user_id,name,role,status,project_id,biz_line,discipline,viewer_access,viewer_scope) VALUES($1,$2,$3,'approved',$4,$5,'工程',$6,'projects')", [id, '隔离账号 ' + id, role, project, module, viewerAccess]);
    if (project && role !== 'pzo') await admin.query('INSERT INTO public.project_members(user_id,project_id,role_in_project) VALUES($1,$2,$3)', [id, project, role]);
    await admin.query("INSERT INTO app_private.sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '3 hours')", [createHash('sha256').update(token).digest('hex'), id]);
  }
  const { today, week } = (await admin.query(`SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today,
    date_trunc('week',now() AT TIME ZONE 'Asia/Shanghai')::date::text AS week`)).rows[0];
  const prior = addDays(week, -7), next = addDays(week, 7);
  const nodes = Object.fromEntries((await admin.query(`INSERT INTO public.milestones
    (project_id,name,plan_date,forecast_date,done,biz_line,line,owner_name)
    VALUES ('hf','tracked',$1,$1,false,$4,'设计','隔离账号 other'),
      ('hf','late',$2,$2,false,$4,'设计','隔离账号 other'),
      ('hf','far',$3,$3,false,$4,'设计','隔离账号 other'),
      ('hf','sibling',$1,$1,false,$5,'工程','隔离账号 reporter'),
      ('outside','outside',$1,$1,false,$4,'工程','隔离账号 reporter')
    RETURNING name,id::text AS id`, [week, addDays(week, -75), addDays(week, 90), line, otherLine])).rows.map(row => [row.name, row.id]));
  const draft = { week, line, milestone_id: nodes.tracked, revision: 0, progress: '本周进展', blocker: '现场卡点' };
  await admin.query(`INSERT INTO app_private.hongfang_milestone_feedback
    (milestone_id,week_start,line,author_id,author_name,revision,progress,blocker) VALUES($1,$2,$3,$4,'隔离账号 reporter',1,'旧进展','')`, [nodes.tracked, prior, line, owner]);
  await admin.query(`INSERT INTO public.reports(project_id,period,author_id,author_name,line,biz)
    VALUES('hf',$1,$2,'隔离账号 reporter',$3,'{"nodes":[{"prog":"既有报告的周快照"}]}'::jsonb)`, [prior, owner, line]);

  async function call(id, route, body, status = 200) {
    const response = await fetch(origin + '/api/' + route, { method: 'POST', headers: {
      'Content-Type': 'application/json', Origin: origin, ...(id ? { Cookie: 'zh_session=' + tokens.get(id) } : {})
    }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result.data;
  }
  const list = (id, patch = {}, status) => call(id, 'milestone-feedback/list', { week, line, ...patch }, status);
  const save = (id, patch = {}, status) => call(id, 'milestone-feedback/save', { ...draft, ...patch }, status);

  await t.test('无协同房间的商业模块可独立保存，重复请求只生成一版', async () => {
    const initial = await list(owner);
    assert.equal(initial.can_write, true);
    assert.equal(initial.recent[0].progress, '旧进展');
    assert.deepEqual(initial.statuses.map(row => row.milestone_id), [nodes.tracked, nodes.late, nodes.far]);
    const [first, replay] = await Promise.all([save(owner), save(owner)]);
    assert.deepEqual(first, replay);
    assert.equal(first.author_id, owner);
    assert.equal(first.author_name, '隔离账号 reporter');
    assert.equal(first.revision, 1);
    assert.match(first.saved_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal((await save(owner, { revision: 1, progress: '已补录' })).revision, 2);
    await save(owner, { progress: '迟到的另一标签页' }, 409);
    await save(owner, { milestone_id: nodes.far }, 400);
    await save(owner, { milestone_id: nodes.outside }, 403);
    await save(owner, { week: prior }, 403);
    await save(owner, { week: next }, 403);
    const historical = await list(owner, { week: prior });
    assert.equal(historical.can_write, false);
    assert.equal(historical.rows[0].progress, '旧进展');
    assert.deepEqual((await admin.query("SELECT biz->'nodes'->0->>'prog' AS progress FROM public.reports WHERE project_id='hf'")).rows,
      [{ progress: '既有报告的周快照' }]);
  });

  await t.test('已配协同房间仅成员可写，成员分别留痕，投影沿项目查看权限', async () => {
    await admin.query(`INSERT INTO app_private.weekly_collaboration_drafts(project_id,line,week,submitter_id,configured_by,member_ids)
      VALUES('hf',$1,$2,$3,'ops',ARRAY[$3]),('hf',$1,$4,$3,'ops',ARRAY[$3,$5])`, [line, week, owner, next, participant]);
    await save(participant, {}, 403);
    await list(participant, {}, 403);
    const nextFeedback = await save(participant, { week: next, milestone_id: nodes.late });
    assert.equal(nextFeedback.author_id, participant);
    assert.equal(nextFeedback.revision, 1);
    await admin.query(`UPDATE app_private.weekly_collaboration_drafts SET member_ids=ARRAY[$3,$4]
      WHERE project_id='hf' AND line=$1 AND week=$2`, [line, week, owner, participant]);
    const written = await save(participant, { progress: '同专业成员独立留痕' });
    assert.equal(written.revision, 1);
    const accounting = await list(owner);
    assert.deepEqual(accounting.rows.map(row => [row.author_id, row.revision]), [[participant, 1], [owner, 2]]);
    assert.equal(accounting.recent[0].revision, 1);
    for (const id of ['ops', 'pzo', 'viewer']) {
      const result = await list(id, { line: '' });
      assert.equal(result.rows.length, 2);
      assert.equal(result.statuses.length, 4);
      assert.equal(result.can_write, false);
      assert.equal((await list(id, { view: 'management' })).rows.length, 2);
      await save(id, {}, 403);
    }
    for (const id of [owner, other, 'outsider', 'out-pzo', 'materials']) await list(id, { line: '' }, 403);
    await list(other, {}, 403);
    await list(owner, { project_id: 'outside' }, 400);
    await save(other, {}, 403);
    await save(owner, { milestone_id: nodes.sibling }, 403);
    await save(owner, { author_id: participant }, 400);
    await list(owner, { line: otherLine, view: 'management' }, 403);
    await list(null, {}, 401);
    await assert.rejects(withIdentity(pool, owner, client => client.query('DELETE FROM app_private.hongfang_milestone_feedback')), { code: '42501' });
  });

  await t.test('完成及延期复用稳定节点来源，运营批准后各投影读到同一状态', async () => {
    async function request(id, milestone_id, details) {
      const source_key = 'milestone:hf:' + milestone_id;
      const source = await call(id, 'completions/preview', { source_key });
      return call(id, 'completions/request', { source_key, source_version: source.source_version, ...details });
    }
    const approve = row => call('ops', 'completions/review', { id: row.id, expected_revision: row.revision, decision: 'approve' });
    await call(other, 'completions/preview', { source_key: 'milestone:hf:' + nodes.tracked }, 403);
    const delayed = addDays(week, 92);
    const extension = await request(participant, nodes.late, { request_type: 'extension', requested_due: delayed, completion_note: '现场待确认' });
    await approve(extension);
    const completed = await request(participant, nodes.tracked, { completion_date: today, completion_note: '验收手续已完成' });
    const approved = await approve(completed);
    assert.deepEqual((await admin.query('SELECT done FROM public.milestones WHERE id=$1', [nodes.tracked])).rows, [{ done: true }]);
    for (const [id, patch] of [[owner, {}], ['pzo', { line: '' }]]) {
      const result = await list(id, patch), done = result.statuses.find(row => row.milestone_id === nodes.tracked);
      const late = result.statuses.find(row => row.milestone_id === nodes.late);
      assert.equal(done.completed, true);
      assert.equal(done.completion_date, today);
      assert.equal(late.effective_due, delayed);
      assert.equal(late.extension_approved, true);
      assert.equal(late.carryover, true);
      assert.equal(late.tracking, true);
    }
    const lateFeedback = await save(owner, { milestone_id: nodes.late });
    await approve(await request(participant, nodes.late, { completion_date: today, completion_note: '销项后核对反馈留痕' }));
    assert.deepEqual(await save(owner, { milestone_id: nodes.late }), lateFeedback);
    await save(owner, { milestone_id: nodes.late, revision: 1, progress: '非跟踪范围的新反馈' }, 400);
    await call('ops', 'completions/review', { id: approved.id, expected_revision: approved.revision, decision: 'reopen', note: '复核实际完成时间' });
    assert.equal((await list(owner)).statuses.find(row => row.milestone_id === nodes.tracked).completed, false);
  });

  await t.test('滚动月遵循下月同日并处理大小月和跨年', async () => {
    for (const [reportWeek, start, end] of [
      ['2028-01-31', '2028-01-31', '2028-02-28'], ['2026-02-23', '2026-02-27', '2026-03-26'], ['2026-12-28', '2026-12-31', '2027-01-30']
    ]) {
      await admin.query(`INSERT INTO public.reports(project_id,period,author_id,author_name,line,submitted_at,biz)
        VALUES('hf',$1,$2,'隔离填报人',$3,($4::date::timestamp AT TIME ZONE 'Asia/Shanghai'),'{}')`,[reportWeek,owner,line,start]);
      const { window } = await list('ops', { line: '', week: reportWeek });
      assert.equal(window.start, start);
      assert.equal(window.end, end);
    }
  });

  await t.test('暂停只影响全景计划，既有弘坊节点、填报和反馈仍可在恢复后使用', async () => {
    const stored=await list(owner);
    const priorNodeRequests=await call('ops','completions/list',{project_id:'hf',status:'all'});
    assert.ok(priorNodeRequests.some(row=>row.kind==='milestone'));
    await admin.query("UPDATE public.projects SET baseline_plan_enabled=false WHERE id='hf'");
    for (const id of [owner,'ops','pzo']) {
      const milestones=await call(id,'db',{table:'milestones',filters:[{column:'project_id',value:'hf'}]});
      assert.deepEqual(milestones,[]);
      await list(id,id==='ops'?{line:'',view:'management'}:{},403);
    }
    const dbRead=(table,project)=>call('ops','db',{table,filters:[{column:'project_id',value:project}]});
    assert.equal((await dbRead('milestones','outside')).length,1);
    assert.ok((await dbRead('reports','hf')).length>0);
    const savedRequest=priorNodeRequests.find(row=>row.kind==='milestone');
    assert.deepEqual(await call('ops','completions/list',{id:savedRequest.id}),[]);
    assert.ok(!(await call('ops','completions/list',{project_id:'hf',status:'all'})).some(row=>row.kind==='milestone'));
    assert.ok(!(await call('viewer','management-read',{view:'completions',project_id:'hf'})).rows.some(row=>row.kind==='milestone'));
    assert.ok(!(await call('ops','completions/statistics',{project_id:'hf'})).filters.kinds.some(kind=>kind.id==='milestone'));
    await call(owner,'completions/preview',{source_key:'milestone:hf:'+nodes.tracked},404);
    await save(owner,{revision:2,progress:'旧页面不能继续写入'},403);
    await call('ops','db',{table:'projects',operation:'update',filters:[{column:'id',value:'hf'}],values:{baseline_plan_enabled:true}},403);
    const httpProjection=await call('ops','project-plan-statistics',{});
    assert.ok(httpProjection.options.projects.every(project=>project.id!=='hf'));
    await admin.query("UPDATE public.projects SET baseline_plan_enabled=true WHERE id='hf'");
    assert.deepEqual((await list(owner)).rows,stored.rows);
    assert.equal((await call('ops','completions/list',{id:savedRequest.id}))[0].id,savedRequest.id);
    assert.equal((await dbRead('milestones','hf')).length,4);
  });
});

test('057 applies only to the existing Hongfang project and preserves data and a later explicit restart',async t=>{
  const db=await initializedDatabase({through:56});
  t.after(()=>db.close());
  await db.exec(`INSERT INTO public.projects(id,name) VALUES('hf','匿名弘坊'),('other','匿名其他');
    INSERT INTO public.milestones(project_id,name) VALUES('hf','已录节点'),('other','另一项目节点');
    INSERT INTO public.plan_versions(project_id,version_name) VALUES('hf','原版本');`);
  const sql=await readFile(new URL('../db/057-project-baseline-availability.sql',import.meta.url),'utf8');
  await db.exec(sql);
  assert.deepEqual((await db.query('SELECT id,baseline_plan_enabled FROM public.projects ORDER BY id')).rows,
    [{id:'hf',baseline_plan_enabled:false},{id:'other',baseline_plan_enabled:true}]);
  assert.equal((await db.query('SELECT count(*)::int AS total FROM public.milestones')).rows[0].total,2);
  assert.equal((await db.query('SELECT count(*)::int AS total FROM public.plan_versions')).rows[0].total,1);
  await db.exec("UPDATE public.projects SET baseline_plan_enabled=true WHERE id='hf'");
  await db.exec(sql);
  assert.equal((await db.query("SELECT baseline_plan_enabled FROM public.projects WHERE id='hf'")).rows[0].baseline_plan_enabled,true);
});
