import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import sharp from 'sharp';
import { createApp } from '../server/app.mjs';
import { createUser } from '../scripts/create-user.mjs';
import { seedDemo } from '../scripts/seed-demo.mjs';
import { initializedDatabase, testPool } from './helpers/pglite-pool.mjs';

const api = '/api/project-archive';
const secret = 'ORIGINAL PRIVATE MARKER 889900';
const approved = 'APPROVED EDITION';
const fixturePassword = 'archive-fixture-password';

function archivedFileName(response) {
  const encoded = response.headers.get('content-disposition')?.split("filename*=UTF-8''")[1];
  assert.ok(encoded);
  assert.doesNotMatch(encoded, /['()*]/u);
  return decodeURIComponent(encoded);
}

async function makePdf(text, { reverseCrop = false } = {}) {
  const document = await PDFDocument.create();
  document.setSubject(text);
  const page = document.addPage([400, 300]);
  if (reverseCrop) page.setCropBox(0, 300, 400, -300);
  page.drawText(text, { x: 30, y: 220, font: await document.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await document.save());
}

async function addItem(admin, item) {
  const id = randomUUID();
  await admin.query(`INSERT INTO app_private.project_archive_items
    (id,project_id,title,category,coverage,aliases,credential_number,summary,version,status,
      requires_redaction,file_variant,storage_key,file_sha256)
    VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
    id, item.project, item.title, item.category || '施工许可', JSON.stringify(item.coverage || []), item.aliases || [],
    item.number || '', item.summary || '', item.version || '', item.status,
    item.variant !== 'ordinary', item.variant || null, item.file ? `project-archive/${id}.pdf` : null,
    item.file ? createHash('sha256').update(item.file).digest('hex') : null
  ]);
  return id;
}

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'project-archive-test-'));
  const uploadDir = path.join(folder, 'uploads');
  const database = await initializedDatabase();
  const admin = testPool(database, null);
  const pool = testPool(database);
  const app = createApp({ pool, config: { uploadDir, authCodeSecret: randomUUID(), readOnly: false, sessionHours: 1, cookieSecure: false } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await database.close();
    await rm(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const accounts = await seedDemo(admin);
  for (const [id, access] of [['material-platform', 'materials'], ['full-scope-reader', 'full']]) {
    const email = `${id}@example.invalid`;
    await createUser(admin, { userId: id, name: id, email, password: fixturePassword, role: 'viewer', viewerAccess: access, viewerScope: 'all' });
    accounts.push({ id, email, password: fixturePassword });
  }
  const bytes = await makePdf(approved);
  const original = await makePdf(secret, { reverseCrop: true });
  const ids = {};
  ids.res = await addItem(admin, { project: 'demo-res', title: '已核准查阅施工证', status: 'available', variant: 'redacted', file: bytes,
    aliases: ['测试住宅别名'], number: 'ANON-001', summary: '安全摘要', version: '批准查阅版',
    coverage: [{ phase: '一期', parcel: '东地块', buildings: ['1号楼'] }, { phase: '二期', parcel: '西地块', buildings: ['2号楼'] }] });
  ids.com = await addItem(admin, { project: 'demo-com', title: '商业目录施工证', status: 'missing_original',
    coverage: [{ phase: '二期', parcel: '南地块', buildings: [] }] });
  ids.pending = await addItem(admin, { project: 'demo-res', title: '等待复核资料', category: '合同', status: 'pending_redaction' });
  ids.conflict = await addItem(admin, { project: null, title: '待核项目归属', category: '用地', status: 'ownership_pending' });
  await mkdir(path.join(uploadDir, 'project-archive'), { recursive: true });
  const publishedFile = path.join(uploadDir, 'project-archive', `${ids.res}.pdf`);
  await writeFile(publishedFile, bytes);
  await writeFile(path.join(folder, 'controlled-original.pdf'), original);

  const request = (suffix, cookie, body) => fetch(base + suffix, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin: base, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const login = async id => {
    const { email, password } = accounts.find(a => a.id === id);
    const response = await request('/api/auth/login', null, { email, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  const data = async (suffix, cookie, body) => {
    const response = await request(suffix, cookie, body);
    assert.equal(response.status, 200, JSON.stringify((await response.clone().json()).error));
    return (await response.json()).data;
  };
  return { admin, base, ids, login, request, data, bytes, original, publishedFile };
}

test('project page, direct search and direct links share current project and platform grants', { timeout: 45000 }, async t => {
  const f = await fixture(t), { ids, request, data } = f;
  const [resident, commercial, ops, finance, legacy, full] = await Promise.all([
    f.login('demo-pm-res'), f.login('demo-pm-com'), f.login('demo-ops'),
    f.login('demo-president'), f.login('material-platform'), f.login('full-scope-reader')
  ]);
  const projectIDs = async cookie => (await data(`${api}/projects`, cookie)).map(p => p.id).sort();
  const list = (cookie, project_id, filters = {}) => data(`${api}/list`, cookie, { project_id, ...filters });
  const search = (cookie, q) => data(`${api}/search`, cookie, { q });
  const statuses = value => Object.fromEntries(value.items.map(item => [item.id, item.status]));
  assert.deepEqual(await projectIDs(resident), ['demo-res']);
  assert.deepEqual(await projectIDs(commercial), ['demo-com']);
  assert.deepEqual(await projectIDs(legacy), ['demo-com', 'demo-res']);
  assert.deepEqual(await projectIDs(full), []);
  assert.deepEqual(await projectIDs(finance), []);
  assert.deepEqual(await projectIDs(ops), ['demo-com', 'demo-res']);
  assert.deepEqual((await search(ops, '施工证')).items.map(row => row.project_id).sort(), ['demo-com', 'demo-res']);
  for (const query of ['?inline=1', '']) {
    assert.equal((await request(`${api}/${ids.res}${query}`, ops)).status, 200);
  }
  assert.deepEqual(statuses(await list(resident, 'demo-res')), { [ids.res]: 'available', [ids.pending]: 'pending_redaction' });
  assert.deepEqual(statuses(await list(commercial, 'demo-com')), { [ids.com]: 'missing_original' });
  assert.deepEqual(statuses(await list(resident, 'demo-res', { phase: '一期', parcel: '东地块', category: '施工许可' })), { [ids.res]: 'available' });
  assert.deepEqual((await list(resident, 'demo-res', { phase: '一期', parcel: '西地块' })).items, []);
  assert.equal((await request(`${api}/list`, resident, { project_id: 'demo-com' })).status, 403);
  assert.equal((await request(`${api}/${ids.res}?inline=1`, commercial)).status, 404);
  const uppercaseList=await request('/API/project-archive/projects', resident);
  assert.equal(uppercaseList.status, 200);
  assert.match(uppercaseList.headers.get('cache-control'), /no-store/);
  assert.equal((await request(`${api}/${ids.res}`, commercial)).status, 404);
  assert.equal((await request(`${api}/${ids.res}`, null)).status, 401);
  assert.equal((await request(`${api}/search`, null, { q: '施工证' })).status, 401);
  for (const keyword of ['ANON-001', '安全摘要', '测试住宅别名', '1号楼']) {
    const found = (await search(resident, keyword)).items;
    assert.deepEqual(found.map(item => item.id), [ids.res]);
    assert.equal(found[0].project_id, 'demo-res');
    assert.equal(found[0].redacted, true);
    assert.equal(found[0].file_available, true);
  }
  for (const keyword of [secret, '889900', '商业目录施工证', '待核项目归属']) assert.deepEqual((await search(resident, keyword)).items, []);
  assert.equal((await request(`${api}/review`, resident)).status, 403);
  assert.deepEqual(statuses(await data(`${api}/review`, ops)), { [ids.conflict]: 'ownership_pending' });
  assert.equal((await request(`${api}/grants`, resident, { user_id: 'demo-pm-res', enabled: true })).status, 403);
  const before = await f.admin.query("SELECT role,project_id,management_viewer FROM public.profiles WHERE user_id='demo-president'");
  await data(`${api}/grants`, ops, { user_id: 'demo-president', enabled: true });
  assert.deepEqual(await projectIDs(finance), ['demo-com', 'demo-res']);
  assert.deepEqual((await search(finance, '施工证')).items.map(row => row.project_id).sort(), ['demo-com', 'demo-res']);
  assert.equal((await request(`${api}/${ids.res}?inline=1`, finance)).status, 200);
  assert.deepEqual((await data(`${api}/grants`, ops)).grants.map(row => row.user_id), ['demo-president']);
  await data(`${api}/grants`, ops, { user_id: 'demo-president', enabled: false });
  assert.deepEqual(await projectIDs(finance), []);
  assert.deepEqual((await search(finance, '施工证')).items, []);
  assert.equal((await request(`${api}/${ids.res}?inline=1`, finance)).status, 404);
  assert.equal((await request(`${api}/${ids.res}`, finance)).status, 404);
  assert.deepEqual((await f.admin.query("SELECT role,project_id,management_viewer FROM public.profiles WHERE user_id='demo-president'")).rows, before.rows);
  assert.equal((await f.admin.query('SELECT count(*)::int n FROM app_private.project_archive_grant_events')).rows[0].n, 2);
  await f.admin.query("DELETE FROM public.project_members WHERE user_id='demo-pm-res'");
  await f.admin.query("UPDATE public.profiles SET project_id=NULL WHERE user_id='demo-pm-res'");
  assert.deepEqual(await projectIDs(resident), []);
  assert.equal((await request(`${api}/${ids.res}`, resident)).status, 404);
  await f.admin.query("UPDATE public.profiles SET role='viewer' WHERE user_id='demo-ops'");
  assert.deepEqual(await projectIDs(ops), []);
  assert.equal((await request(`${api}/${ids.res}?inline=1`, ops)).status, 404);
  assert.equal((await request(`${api}/${ids.res}`, ops)).status, 404);
});

test('preview and download only deliver the registered redacted document and audit the access', { timeout: 45000 }, async t => {
  const { ids, admin, request, login, data, bytes, original, publishedFile } = await fixture(t);
  const resident = await login('demo-pm-res'), commercial = await login('demo-pm-com');
  const records = await data(`${api}/list`, resident, { project_id: 'demo-res' });
  assert.doesNotMatch(JSON.stringify(records), /storage_key|file_sha256|controlled-original|889900/);
  assert.equal((await request(`${api}/${ids.pending}?inline=1`, resident)).status, 409);
  assert.equal((await request(`${api}/${ids.com}`, commercial)).status, 409);
  assert.equal((await request(`/api/files/project-archive/${ids.res}.pdf`, resident)).status, 400);
  assert.notEqual((await request('/api/db', resident, { table: 'project_archive_items', columns: '*' })).status, 200);
  for (const [root, query, disposition] of [[api, '?inline=1', 'inline'], ['/API/project-archive', '', 'attachment']]) {
    const response = await request(`${root}/${ids.res}${query}`, resident);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(response.headers.get('content-disposition'), new RegExp(`^${disposition}`));
    assert.doesNotMatch(response.headers.get('content-disposition'), /889900|controlled-original/);
    assert.equal(archivedFileName(response), '已核准查阅施工证_脱敏版.pdf');
    const body = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(body, bytes);
    assert.notDeepEqual(body, original);
    assert.equal((await PDFDocument.load(body)).getSubject(), approved);
    const loading = getDocument({ data: new Uint8Array(body), verbosity: 0, useSystemFonts: false, disableFontFace: true });
    try {
      const pdf = await loading.promise;
      const page = await pdf.getPage(1);
      const content = (await page.getTextContent()).items.map(item => item.str || '').join(' ');
      assert.match(content, new RegExp(approved));
      assert.doesNotMatch(content, /889900|ORIGINAL PRIVATE MARKER/);
    } finally { await loading.destroy(); }
  }
  const originalRequest = await request(`${api}/${ids.res}?original=1`, resident);
  if (originalRequest.status === 200) assert.notDeepEqual(Buffer.from(await originalRequest.arrayBuffer()), original);
  else assert.ok([400, 403, 404].includes(originalRequest.status));
  await admin.query('UPDATE app_private.project_archive_items SET title=$2 WHERE id=$1', [ids.res, '封存施工证.PDF']);
  const protectedEdition = await request(`${api}/${ids.res}`, resident);
  assert.equal(protectedEdition.status, 200);
  assert.equal(archivedFileName(protectedEdition), '封存施工证_脱敏版.pdf');
  assert.deepEqual(Buffer.from(await protectedEdition.arrayBuffer()), bytes);
  const audit = (await admin.query('SELECT action FROM app_private.project_archive_access_events')).rows.map(row => row.action);
  assert.ok(audit.includes('preview') && audit.includes('download'));
  await writeFile(publishedFile, original);
  assert.notEqual((await request(`${api}/${ids.res}`, resident)).status, 200);
});

test('approved originals use a separate storage key and retain the project access checks', { timeout: 45000 }, async t => {
  const { ids, admin, request, login, data, original, publishedFile } = await fixture(t);
  const [resident, commercial, ops] = await Promise.all([
    login('demo-pm-res'), login('demo-pm-com'), login('demo-ops')
  ]);
  const newKey = `project-archive/${ids.res}-original.pdf`;
  await writeFile(path.join(path.dirname(publishedFile), path.basename(newKey)), original);
  const originalHash = createHash('sha256').update(original).digest('hex');
  await assert.rejects(admin.query('UPDATE app_private.project_archive_items SET storage_key=$2 WHERE id=$1', [ids.res, newKey]));
  await admin.query(`UPDATE app_private.project_archive_items
    SET requires_redaction=false,file_variant='ordinary',storage_key=$2,file_sha256=$3 WHERE id=$1`,
    [ids.res, newKey, originalHash]);
  const found = (await data(`${api}/search`, resident, { q: '施工证' })).items[0];
  assert.equal(found.redacted, false);
  assert.equal(found.file_available, true);
  for (const query of ['?inline=1', '']) {
    assert.equal((await request(`${api}/${ids.res}${query}`, commercial)).status, 404);
    const response = await request(`${api}/${ids.res}${query}`, ops);
    assert.equal(response.status, 200);
    assert.equal(archivedFileName(response), '已核准查阅施工证.pdf');
    const file = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(file, original);
    assert.equal((await PDFDocument.load(file)).getSubject(), secret);
  }
});

test('archive duplicates preserve same-project links and JPEG and OFD originals keep their source filenames', { timeout: 45000 }, async t => {
  const { ids, admin, request, login, data, bytes, publishedFile } = await fixture(t);
  const resident = await login('demo-pm-res'), commercial = await login('demo-pm-com');
  const alias = await addItem(admin, { project: 'demo-res', title: 'WPS 重复占位', status: 'missing_original' });
  await assert.rejects(admin.query('UPDATE app_private.project_archive_items SET duplicate_of=$2 WHERE id=$1', [ids.com, ids.res]));
  await admin.query('UPDATE app_private.project_archive_items SET duplicate_of=$2 WHERE id=$1', [alias, ids.res]);
  const list = await data(`${api}/list`, resident, { project_id: 'demo-res' });
  assert.ok(!list.items.some(item => item.id === alias));
  for (const [route, params] of [['list', { project_id: 'demo-res', id: alias }], ['search', { q: 'WPS 重复占位' }]]) {
    assert.deepEqual((await data(`${api}/${route}`, resident, params)).items.map(item => item.id), [ids.res]);
  }
  assert.equal((await request(`${api}/${alias}?inline=1`, commercial)).status, 404);
  const original = await request(`${api}/${alias}`, resident);
  assert.equal(original.status, 200);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
  assert.equal((await admin.query('SELECT item_id FROM app_private.project_archive_access_events')).rows[0].item_id, ids.res);

  const formats = [
    { name: "版式许可证 (一期's 100%).OFD", ext: 'ofd', type: 'application/ofd', preview: false,
      file: Buffer.from('504b03044f46442e786d6c', 'hex') },
    { name: "施工照片 A'1（补图） (二期).JpEg", ext: 'jpg', type: 'image/jpeg', preview: true,
      file: await sharp({ create: { width: 40, height: 30, channels: 3, background: '#8be' } }).jpeg().toBuffer() }
  ];
  for (const { name, ext, type, preview, file } of formats) {
    const id = await addItem(admin, { project: 'demo-res', title: name, status: 'missing_original' });
    const storageKey = `project-archive/${id}-original.${ext}`;
    await writeFile(path.join(path.dirname(publishedFile), path.basename(storageKey)), file);
    await admin.query(`UPDATE app_private.project_archive_items SET status='available',
      requires_redaction=false,file_variant='ordinary',storage_key=$2,file_sha256=$3 WHERE id=$1`,
      [id, storageKey, createHash('sha256').update(file).digest('hex')]);
    const listed = (await data(`${api}/search`, resident, { q: name })).items;
    assert.deepEqual(listed.map(item => [item.id, item.title, item.file_available, item.preview_available]), [[id, name, true, preview]]);
    assert.equal((await request(`${api}/${id}`, commercial)).status, 404);
    const downloaded = await request(`${api}/${id}`, resident);
    assert.equal(downloaded.status, 200);
    assert.match(downloaded.headers.get('content-disposition'), /^attachment/);
    assert.equal(archivedFileName(downloaded), name);
    assert.equal(downloaded.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), file);
    const inline = await request(`${api}/${id}?inline=1`, resident);
    assert.equal(inline.status, preview ? 200 : 415);
    if (preview) {
      assert.equal(archivedFileName(inline), name);
      assert.deepEqual(Buffer.from(await inline.arrayBuffer()), file);
    }
  }
});

test('archive group summaries count canonical authorized entries beyond the list limit', { timeout: 45000 }, async t => {
  const { ids, admin, request, login, data } = await fixture(t);
  const [resident, commercial] = await Promise.all([login('demo-pm-res'), login('demo-pm-com')]);
  const construction = await addItem(admin, { project: 'demo-res', title: '住宅竣工备案', category: '竣工备案', status: 'missing_original' });
  const alias = await addItem(admin, { project: 'demo-res', title: '旧施工证索引', category: '未识别类别', status: 'missing_original' });
  await admin.query('UPDATE app_private.project_archive_items SET duplicate_of=$2 WHERE id=$1', [alias, ids.res]);
  await admin.query(`INSERT INTO app_private.project_archive_items (id,project_id,title,category,status)
    SELECT gen_random_uuid(),'demo-res','匿名图纸 '||n,'工程图纸','missing_original' FROM generate_series(1,1002) AS n`);

  const project_id = 'demo-res';
  const counts = { 证照批文: 1, 规划设计: 1002, 施工验收: 1, 其他资料: 1 };
  const summary = await data(`${api}/list`, resident, { project_id, summary_only: true });
  assert.deepEqual(summary.group_counts, counts);
  assert.equal(summary.truncated, false);
  assert.equal(Object.hasOwn(summary, 'items'), false);
  assert.ok(summary.filters.categories.includes('工程图纸'));
  assert.equal((await request(`${api}/list`, commercial, { project_id, summary_only: true })).status, 403);
  assert.equal((await request(`${api}/list`, null, { project_id, summary_only: true })).status, 401);
  assert.equal((await request(`${api}/list`, resident, { project_id, summary_only: 'true' })).status, 400);
  assert.equal((await request(`${api}/list`, resident, { project_id, group: '未知分组' })).status, 400);

  const drawings = await data(`${api}/list`, resident, { project_id, group: '规划设计' });
  assert.equal(drawings.items.length, 1000);
  assert.ok(drawings.truncated);
  assert.ok(drawings.items.every(item => item.group === '规划设计' && item.category === '工程图纸'));
  assert.deepEqual(drawings.group_counts, counts);
  const filtered = await data(`${api}/list`, resident, { project_id, group: '施工验收', category: '竣工备案' });
  assert.deepEqual(filtered.items.map(item => [item.id, item.group]), [[construction, '施工验收']]);
  assert.deepEqual(filtered.group_counts, { 证照批文: 0, 规划设计: 0, 施工验收: 1, 其他资料: 0 });
  const other = await data(`${api}/list`, resident, { project_id, group: '其他资料' });
  assert.deepEqual(other.items.map(item => [item.id, item.category, item.status]), [[ids.pending, '合同', 'pending_redaction']]);
  for (const [route, params] of [['list', { project_id, id: alias }], ['search', { q: '旧施工证索引' }]]) {
    const result = await data(`${api}/${route}`, resident, params);
    assert.deepEqual(result.items.map(item => [item.id, item.group]), [[ids.res, '证照批文']]);
    assert.deepEqual(result.group_counts, { 证照批文: 1, 规划设计: 0, 施工验收: 0, 其他资料: 0 });
  }
});
