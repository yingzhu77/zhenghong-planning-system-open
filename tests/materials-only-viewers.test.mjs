import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import {PDFDocument} from 'pdf-lib';
import {applyTestMigrations,initializedDatabase,testPool} from './helpers/pglite-pool.mjs';
import {seedDemo} from '../scripts/seed-demo.mjs';
import {createUser} from '../scripts/create-user.mjs';
import {executeDatabase,withIdentity} from '../server/database.mjs';
import {managementRead,withManagementRead} from '../server/management-read.mjs';
import {listProjectPeople} from '../server/reporter-tasks.mjs';
import {confirmMonthlyPlan} from '../server/monthly-plans.mjs';
import {listProjectLibrary,setLibraryPassword,unlockProjectLibrary,uploadProjectDocument,loadProjectDocument} from '../server/project-library.mjs';
import {loadFile} from '../server/files.mjs';

const viewer={id:'materials-viewer'},ops={id:'demo-ops'},pm={id:'demo-pm-com'};
const denied=e=>[403,404].includes(e.status),password='anonymous-password';
function projectNavigation(page){
 const nav=page.locator('.planning-mainnav');
 return {nav,trigger:nav.locator('.planning-primary-trigger',{hasText:/^项目资料$/}),menu:nav.locator('[aria-label="项目资料子菜单"]')};
}
async function openProjectPage(page,name){
 const {trigger,menu}=projectNavigation(page);
 await trigger.click();await menu.getByRole('button',{name,exact:true}).click();
}
async function fixture(t){
 const db=await initializedDatabase();t.after(()=>db.close());const admin=testPool(db,null),pool=testPool(db);
 const accounts=await seedDemo(admin);
 await createUser(admin,{userId:viewer.id,email:'materials@example.invalid',name:'匿名资料查看人',role:'viewer',viewerAccess:'materials',viewerScope:'projects',projects:['demo-com'],password});
 return {db,admin,pool,accounts};
}

test('040 preserves all existing profiles and business rows, defaults to full access, and is repeatable',async t=>{
 const db=await initializedDatabase({through:39});t.after(()=>db.close());const admin=testPool(db,null);await seedDemo(admin);
 await admin.query("INSERT INTO public.profiles(user_id,name,role,status) VALUES('legacy-viewer','原查看人','viewer','approved')");
 const before=(await admin.query('SELECT to_jsonb(p) AS data FROM public.profiles p ORDER BY user_id')).rows;
 const business=(await admin.query('SELECT to_jsonb(p) AS data FROM public.projects p ORDER BY id')).rows;
 const sql=await readFile(new URL('../db/040-materials-only-viewers.sql',import.meta.url),'utf8');
 await db.exec(sql);await db.exec(sql);
 assert.deepEqual((await admin.query("SELECT to_jsonb(p)-'viewer_access' AS data FROM public.profiles p ORDER BY user_id")).rows,before);
 assert.deepEqual((await admin.query('SELECT to_jsonb(p) AS data FROM public.projects p ORDER BY id')).rows,business);
 assert.equal((await admin.query("SELECT count(*)::int AS n FROM public.profiles WHERE viewer_access<>'full'")).rows[0].n,0);
 await applyTestMigrations(db,{after:40});
 assert.equal((await managementRead(testPool(db),{id:'legacy-viewer'},{view:'projects'})).projects.length,2);
});

test('materials viewers read only assigned archives; API and RLS deny plans even with the management context',async t=>{
 const f=await fixture(t);
 await confirmMonthlyPlan(f.pool,pm,{project_id:'demo-com',line:'土建工程（东地块）',month:'2026-11',items:[{source_id:'a',mod:'匿名',name:'不可见计划',due:'2026-11-30'}]});
 const archive=await managementRead(f.pool,viewer,{view:'archive'});
 assert.deepEqual(archive.projects.map(p=>p.id),['demo-com']);assert.deepEqual(archive.archive.milestones,[]);
 for(const view of ['plans','coordination','completions','meetings'])await assert.rejects(managementRead(f.pool,viewer,{view}),denied);
 await assert.rejects(managementRead(f.pool,viewer,{view:'archive',project_id:'demo-res'}),denied);
 for(const table of ['monthly_plans','reports','milestones','coordination_tasks','completion_requests','reporter_tasks','project_members']){
  assert.equal((await withManagementRead(f.pool,viewer,c=>c.query('SELECT * FROM public.'+table))).rows.length,0,table);
 }
 assert.equal((await withIdentity(f.pool,viewer.id,async c=>{
  await c.query("SELECT set_config('app.management_read','on',true)");return c.query('SELECT * FROM public.monthly_plans');
 })).rows.length,0);
 assert.deepEqual(await executeDatabase(f.pool,viewer,{table:'projects',columns:'id'}),[]);
 await assert.rejects(executeDatabase(f.pool,viewer,{table:'profiles',operation:'update',filters:[{column:'user_id',value:viewer.id}],values:{viewer_access:'full'}}),denied);
 await assert.rejects(withManagementRead(f.pool,viewer,c=>c.query("INSERT INTO public.project_master(project_id,fields) VALUES('demo-com','{}')")),e=>e.code==='42501');
 assert.ok(!(await listProjectPeople(f.pool,pm,{project_id:'demo-com'})).some(p=>p.user_id===viewer.id));
 await executeDatabase(f.pool,ops,{table:'profiles',operation:'update',filters:[{column:'user_id',value:viewer.id}],values:{viewer_scope:'all'}});
 assert.equal((await managementRead(f.pool,viewer,{view:'projects'})).projects.length,2);
 await assert.rejects(managementRead(f.pool,viewer,{view:'plans'}),denied);
 await executeDatabase(f.pool,ops,{table:'profiles',operation:'update',filters:[{column:'user_id',value:viewer.id}],values:{viewer_access:'full'}});
 assert.equal((await managementRead(f.pool,viewer,{view:'plans',month:'2026-11'})).rows.length,1);
 await executeDatabase(f.pool,ops,{table:'profiles',operation:'update',filters:[{column:'user_id',value:viewer.id}],values:{viewer_access:'materials',viewer_scope:'projects'}});
 await f.admin.query('DELETE FROM public.project_members WHERE user_id=$1',[viewer.id]);
 assert.equal((await managementRead(f.pool,viewer,{view:'projects'})).projects.length,0);
});

test('materials downloads retain password, watermark, audit, project and original-file protection',async t=>{
 const f=await fixture(t),dir=await mkdtemp(path.join(os.tmpdir(),'materials-only-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const bytes=await sharp({create:{width:300,height:150,channels:3,background:'#eee'}}).png().toBuffer(),session='a'.repeat(64);
 await setLibraryPassword(f.pool,ops,{project_id:'demo-com',password:'Library123!'});
 const doc=await uploadProjectDocument(f.pool,pm,dir,{project_id:'demo-com',filename:'anonymous.png',title:'匿名资料'},bytes);
 const list=await listProjectLibrary(f.pool,viewer,{project_id:'demo-com'},session);
 assert.equal(list.items.length,1);assert.equal(list.can_upload,false);assert.equal(list.can_manage,false);
 await assert.rejects(loadProjectDocument(f.pool,viewer,dir,doc.id,{sessionKey:session}),denied);
 await unlockProjectLibrary(f.pool,viewer,{project_id:'demo-com',password:'Library123!'},session);
 const file=await loadProjectDocument(f.pool,viewer,dir,doc.id,{sessionKey:session});assert.notDeepEqual(file.buffer,bytes);
 assert.deepEqual((await f.admin.query('SELECT action FROM public.project_library_events WHERE actor_id=$1',[viewer.id])).rows,[{action:'download'}]);
 await assert.rejects(loadProjectDocument(f.pool,viewer,dir,doc.id,{sessionKey:session,original:true}),denied);
 await assert.rejects(uploadProjectDocument(f.pool,viewer,dir,{project_id:'demo-com',filename:'rejected.png'},bytes),denied);
 await assert.rejects(setLibraryPassword(f.pool,viewer,{project_id:'demo-com',password:'Changed123!'}),denied);
 await assert.rejects(listProjectLibrary(f.pool,viewer,{project_id:'demo-res'},session),denied);
 const relative='drawings/demo-com/anonymous.png';await mkdir(path.join(dir,'drawings','demo-com'),{recursive:true});await writeFile(path.join(dir,relative),bytes);
 await f.admin.query("INSERT INTO public.project_drawings(project_id,kind,name,path) VALUES('demo-com','design','匿名图纸',$1)",[relative]);
 assert.deepEqual((await loadFile(f.pool,viewer,dir,relative)).buffer,bytes);
 await f.admin.query('DELETE FROM public.project_members WHERE user_id=$1',[viewer.id]);
 await assert.rejects(loadFile(f.pool,viewer,dir,relative),denied);
 await assert.rejects(loadProjectDocument(f.pool,viewer,dir,doc.id,{sessionKey:session}),denied);
});

test('actual Edge login opens materials only and desktop and narrow layouts remain usable',{timeout:90000},async t=>{
 const f=await fixture(t),{createApp}=await import('../server/app.mjs'),{chromium,expect}=await import('@playwright/test');
 const dir=await mkdtemp(path.join(os.tmpdir(),'materials-browser-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 await f.admin.query("INSERT INTO app_private.project_personnel_admins(user_id,project_id) VALUES($1,'demo-com')",[viewer.id]);
 const app=createApp({pool:f.pool,config:{authCodeSecret:randomUUID()+randomUUID(),readOnly:false,publicOrigin:'',cookieSecure:false,sessionHours:1,uploadDir:dir,mailer:{configured:false}}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const url='http://127.0.0.1:'+server.address().port,browser=await chromium.launch({channel:'msedge',headless:true}),errors=[];
 const artifacts=path.resolve('.local/materials-only-viewers');await mkdir(artifacts,{recursive:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url);await page.locator('#email').fill('materials@example.invalid');await page.locator('#password').fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await expect(page.locator('.planning-mainnav')).toContainText('项目资料');
  await expect(page.locator('.planning-mainnav')).not.toContainText('计划总览');
  await expect(page.locator('.planning-mainnav')).not.toContainText('事项管理');
  const settings=page.locator('.planning-mainnav').getByRole('button',{name:'系统设置',exact:true});
  await settings.click();await expect(page.locator('.planning-mainnav').getByRole('button',{name:'本项目人员',exact:true})).toBeVisible();
  await expect(page.locator('.planning-mainnav').getByRole('button',{name:'资料搜索',exact:true})).toHaveCount(0);
  const {trigger,menu}=projectNavigation(page);
  await trigger.click();await expect(menu.getByRole('button')).toHaveText(['项目资料']);
  await menu.getByRole('button',{name:'项目资料',exact:true}).click();
  for(const section of ['overview','archive'])await expect(page.locator('#project-materials-'+section)).toBeVisible();
  await expect(page.locator('#project-materials-sharing-toggle')).toBeVisible();
  await expect(page.locator('#project-materials-library')).toBeHidden();
  await page.locator('#project-materials-sharing-toggle').click();
  await expect(page.locator('#project-materials-library')).toBeVisible();
  await expect(page.locator('main textarea, main input[type=file], main [contenteditable=true]')).toHaveCount(0);
  await page.screenshot({path:path.join(artifacts,'materials-desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(artifacts,'materials-narrow.png'),fullPage:true});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1));
  for(const view of ['plans','coordination','meetings','completions'])assert.equal((await page.request.post(url+'/api/management-read',{headers:{Origin:url},data:{view}})).status(),403);
  await expect(page.locator('select#project-materials-project')).toHaveCount(0);
  await expect(page.locator('[data-current-material-project]')).toHaveText('演示 · 商业项目');
  assert.equal((await page.request.post(url+'/api/db',{headers:{Origin:url},data:{table:'profiles',operation:'update',filters:[{column:'user_id',value:viewer.id}],values:{viewer_access:'full'}}})).status(),403);
  assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections?.();});}
});

test('actual Edge browses archive groups, searches within approved scopes and lazily opens the shared library',{timeout:90000},async t=>{
 const f=await fixture(t),{createApp}=await import('../server/app.mjs'),{chromium,expect}=await import('@playwright/test');
 const dir=await mkdtemp(path.join(os.tmpdir(),'project-archive-browser-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const id=randomUUID(),fileKey=`project-archive/${id}.pdf`,pdf=await PDFDocument.create();
 const originalName="《匿名项目总图·图纸》 (A-1; D'Angelo 100% & Survey) "+'DETAIL-'.repeat(13)+'B.PDF';
 const formerTitle='旧版归档标准名称',mergedTitle='历史合并目录名称',mergedId=randomUUID();
 pdf.addPage([640,320]).drawText('Approved archive file',{x:48,y:240,size:24});
 const approved=await pdf.save();
 await mkdir(path.join(dir,'project-archive'));
 await writeFile(path.join(dir,fileKey),approved);
 const insert=(project,title,category,phase,parcel,status,options={})=>f.admin.query(`INSERT INTO app_private.project_archive_items
   (id,project_id,title,category,coverage,aliases,credential_number,status,requires_redaction,file_variant,storage_key,file_sha256)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[options.id||randomUUID(),project,title,category,
   JSON.stringify([{phase,parcel,buildings:['1号楼']}]),['示例档案别名',...(options.aliases||[])],options.number||'',status,
   !options.id,options.id?'ordinary':null,options.id?fileKey:null,options.id?createHash('sha256').update(approved).digest('hex'):null]);
 await insert('demo-com',originalName,'工程规划许可','一期','A地块','available',{id,number:'示例证号 A-1',aliases:[formerTitle]});
 await f.admin.query(`INSERT INTO app_private.project_archive_items(id,project_id,title,category,status,duplicate_of)
   VALUES($1,'demo-com',$2,'工程规划许可','missing_original',$3)`,[mergedId,mergedTitle,id]);
 await insert('demo-com','示例出让合同','土地出让','二期','B地块','pending_redaction');
 await insert('demo-com','示例目录参照','施工许可','一期','A地块','missing_original');
 await insert('demo-com','匿名建筑规划图','工程图纸','一期','A地块','missing_original');
 await insert('demo-com','匿名验收资料','竣工验收','一期','A地块','missing_original');
 await insert('demo-res','跨项目搜索夹具','工程规划许可','一期','A地块','missing_original');
 await f.admin.query(`INSERT INTO app_private.project_archive_items(id,project_id,title,category,status)
   SELECT gen_random_uuid(),'demo-com','匿名补充验收档案 '||n,'竣工验收','missing_original' FROM generate_series(1,12) AS n`);
 const image=await sharp({create:{width:300,height:150,channels:3,background:'#eee'}}).png().toBuffer();
 await uploadProjectDocument(f.pool,pm,dir,{project_id:'demo-com',filename:'commercial.png',title:'商业共享资料'},image);
 await uploadProjectDocument(f.pool,{id:'demo-pm-res'},dir,{project_id:'demo-res',filename:'residential.png',title:'住宅共享资料'},image);
 const app=createApp({pool:f.pool,config:{authCodeSecret:randomUUID()+randomUUID(),readOnly:false,publicOrigin:'',cookieSecure:false,sessionHours:1,uploadDir:dir,mailer:{configured:false}}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const url='http://127.0.0.1:'+server.address().port,browser=await chromium.launch({channel:'msedge',headless:true}),errors=[];
 const artifacts=path.resolve('.local/project-materials-archive-groups-browser');await mkdir(artifacts,{recursive:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',e=>errors.push(e.message));
  const main=page.locator('main'),archive=main.locator('#project-materials-archive'),overview=main.locator('#project-materials-overview');
  const search=main.locator('#project-materials-search'),archiveTable=archive.locator('table'),requests=[];
  page.on('request',request=>{
   const endpoint=new URL(request.url()).pathname;
   if(['/api/project-archive/list','/api/project-archive/search','/api/project-library/list'].includes(endpoint))requests.push({endpoint,body:request.postDataJSON()});
  });
  await page.goto(url);await page.locator('#email').fill('materials@example.invalid');await page.locator('#password').fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await openProjectPage(page,'项目资料');
  await expect(main.locator('select#project-materials-project')).toHaveCount(0);
  await expect(main.locator('[data-current-material-project]')).toHaveText('演示 · 商业项目');
  await expect(search.locator('option[value="demo-res"]')).toHaveCount(0);
  const groups=archive.locator('[data-archive-group]');
  await expect(groups).toHaveCount(4);
  for(const [group,count] of [['证照批文',2],['规划设计',1],['施工验收',13],['其他资料',1]]){
   await expect(groups.filter({hasText:group})).toContainText(String(count));
  }
  const overviewBox=await overview.boundingBox(),archiveBox=await archive.boundingBox();
  assert.ok(overviewBox.x+overviewBox.width<=archiveBox.x && Math.abs(overviewBox.y-archiveBox.y)<16);
  await expect(archiveTable).toHaveCount(0);
  assert.ok(requests.some(entry=>entry.endpoint==='/api/project-archive/list' && entry.body.summary_only===true && entry.body.project_id==='demo-com'));
  assert.ok(!requests.some(entry=>entry.endpoint==='/api/project-library/list'));
  await page.screenshot({path:path.join(artifacts,'groups-desktop.png'),fullPage:true});
  await groups.filter({hasText:'证照批文'}).click();
  await expect(archiveTable.locator('tbody tr')).toHaveCount(2);
  await expect(archiveTable.getByRole('columnheader')).toHaveText(['文件名称','适用范围','状态','操作']);
  await expect(archiveTable).toContainText('原件未入档');
  await expect(archiveTable).toContainText('A地块');
  assert.ok(requests.some(entry=>entry.endpoint==='/api/project-archive/list' && entry.body.group==='证照批文'));
  const permittedCategory=archive.getByLabel('资料类别',{exact:true});
  await expect(permittedCategory.locator('option')).toHaveText(['全部','工程规划许可','施工许可']);
  await archive.getByLabel('分期',{exact:true}).selectOption('一期');
  await archive.getByLabel('地块',{exact:true}).selectOption('A地块');
  await permittedCategory.selectOption('工程规划许可');
  await expect(archiveTable.locator('tbody tr')).toHaveCount(1);
  await expect(archiveTable.locator('.archive-title')).toHaveText(originalName);
  await groups.filter({hasText:'施工验收'}).click();
  await expect(archiveTable.locator('tbody tr')).toHaveCount(12);
  await archive.getByRole('button',{name:'查看更多',exact:true}).click();
  await expect(archiveTable.locator('tbody tr')).toHaveCount(13);
  await groups.filter({hasText:'其他资料'}).click();
  const pending=archiveTable.getByRole('row').filter({hasText:'示例出让合同'});
  await expect(pending).toContainText('待脱敏');
  await expect(pending.getByRole('link',{name:/预览|下载/})).toHaveCount(0);
  await page.screenshot({path:path.join(artifacts,'table-desktop.png'),fullPage:true});

  await expect(main.getByRole('searchbox')).toHaveCount(1);
  await search.locator('#archive-query').fill('示例档案别名');
  await search.getByRole('button',{name:'搜索',exact:true}).click();
  await expect(archiveTable.locator('tbody tr')).toHaveCount(5);
  assert.ok(requests.some(entry=>entry.endpoint==='/api/project-archive/search' && entry.body.project_id==='demo-com'));
  await expect(archive).not.toContainText('跨项目搜索夹具');
  await expect(overview).toBeVisible();
  await expect(main.locator('#project-materials-library')).toBeHidden();
  assert.ok(!requests.some(entry=>entry.endpoint==='/api/project-library/list'));
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:path.join(artifacts,'search-narrow.png'),fullPage:true});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1));
  assert.ok((await overview.boundingBox()).y<(await archive.boundingBox()).y);
  for(const q of [originalName,formerTitle,mergedTitle]){
   const response=page.waitForResponse(result=>result.url().endsWith('/api/project-archive/search') && result.request().postDataJSON()?.q===q);
   await search.locator('#archive-query').fill(q);
   await search.getByRole('button',{name:'搜索',exact:true}).click();
   assert.deepEqual((await (await response).json()).data.items.map(item=>item.id),[id]);
   await expect(archiveTable.locator('tbody tr')).toHaveCount(1);
   await expect(archive.getByRole('link',{name:originalName,exact:true})).toBeVisible();
  }
  await archive.getByRole('link',{name:originalName,exact:true}).click();
  await expect(page).toHaveURL(new RegExp(`#project-archive\\?project=demo-com&item=${id}$`));
  await expect(archive.locator('#archive-focused-item')).toBeFocused();
  await expect(archive.locator('#archive-focused-item')).toBeInViewport();
  await expect(archiveTable.locator('tbody tr')).toHaveCount(1);
  await expect(archive).toContainText('可查阅');
  await page.reload();
  await expect(archive.locator('#archive-focused-item .archive-title')).toHaveText(originalName);
  const [preview,previewResponse]=await Promise.all([page.waitForEvent('popup'),
    page.context().waitForEvent('response',response=>response.url()===url+`/api/project-archive/${id}?inline=1`),
    archive.getByRole('link',{name:'预览',exact:true}).click()]);
  await expect(preview).toHaveURL(url+`/api/project-archive/${id}?inline=1`);
  assert.match(previewResponse.headers()['content-disposition'],/^inline/);
  const encodedName=previewResponse.headers()['content-disposition'].split("filename*=UTF-8''")[1];
  assert.doesNotMatch(encodedName,/['()*]/u);
  assert.equal(decodeURIComponent(encodedName),originalName);
  assert.equal(previewResponse.headers()['content-type'],'application/pdf');
  await preview.close();
  const [download]=await Promise.all([page.waitForEvent('download'),archive.getByRole('link',{name:'下载',exact:true}).click()]);
  assert.equal(download.suggestedFilename(),originalName);
  assert.equal(await download.failure(),null);
  assert.deepEqual(await readFile(await download.path()),Buffer.from(approved));
  const mergedLink=`#project-archive?project=demo-com&item=${mergedId}`;
  await page.goto('about:blank');
  await page.goto(url+'/'+mergedLink);
  await expect(archive.locator('#archive-focused-item .archive-title')).toHaveText(originalName);
  const mergedDownload=await page.request.get(url+`/api/project-archive/${mergedId}`);
  assert.equal(mergedDownload.status(),200);
  assert.equal(decodeURIComponent(mergedDownload.headers()['content-disposition'].split("filename*=UTF-8''")[1]),originalName);
  assert.deepEqual(await mergedDownload.body(),Buffer.from(approved));
  await f.admin.query('DELETE FROM public.project_members WHERE user_id=$1',[viewer.id]);
  await page.reload();
  await expect(archive.getByRole('alert')).toContainText('当前账号无法查看此项目档案');
  assert.equal((await page.request.get(url+`/api/project-archive/${id}?inline=1`)).status(),404);
  const operator=f.accounts.find(account=>account.id===ops.id),operatorPage=await browser.newPage();
  operatorPage.on('pageerror',e=>errors.push(e.message));
  const libraryProjects=[];
  operatorPage.on('request',request=>{
   if(new URL(request.url()).pathname==='/api/project-library/list')libraryProjects.push(request.postDataJSON().project_id);
  });
  await operatorPage.goto(url);await operatorPage.locator('#email').fill(operator.email);await operatorPage.locator('#password').fill(operator.password);
  await operatorPage.getByRole('button',{name:'登录',exact:true}).click();await openProjectPage(operatorPage,'项目资料');
  const operatorProject=operatorPage.locator('#project-materials-project'),operatorArchives=operatorPage.locator('#project-materials-archive');
  const operatorLibrary=operatorPage.locator('#project-materials-library'),sharing=operatorPage.locator('#project-materials-sharing-toggle');
  const operatorSearch=operatorPage.locator('#project-materials-search'),searchProject=operatorSearch.locator('#archive-project');
  await operatorProject.selectOption('demo-com');
  await expect(searchProject).toHaveValue('demo-com');
  await expect(operatorLibrary).toBeHidden();assert.deepEqual(libraryProjects,[]);
  await sharing.click();await expect(operatorLibrary).toContainText('商业共享资料');
  assert.deepEqual(libraryProjects,['demo-com']);
  await sharing.click();await expect(operatorLibrary).toBeHidden();
  await operatorArchives.getByRole('button',{name:'归属待核',exact:true}).click();
  await expect(operatorArchives.getByRole('heading',{name:/归属待核/})).toBeVisible();
  await operatorSearch.locator('#archive-query').fill('跨项目搜索夹具');
  const scopedSearch=operatorPage.waitForResponse(response=>response.url().endsWith('/api/project-archive/search'));
  await operatorSearch.getByRole('button',{name:'搜索',exact:true}).click();
  const currentProjectResponse=await scopedSearch;
  assert.equal(currentProjectResponse.request().postDataJSON().project_id,'demo-com');
  assert.deepEqual((await currentProjectResponse.json()).data.items,[]);
  await searchProject.selectOption('');
  await operatorSearch.getByRole('button',{name:'搜索',exact:true}).click();
  await operatorArchives.getByRole('link',{name:'跨项目搜索夹具'}).click();
  await expect(operatorProject).toHaveValue('demo-res');
  await expect(searchProject).toHaveValue('demo-res');
  await expect(operatorArchives.locator('#archive-focused-item')).toBeFocused();
  await expect(operatorPage.locator('#project-materials-overview')).toBeVisible();
  assert.deepEqual(libraryProjects,['demo-com']);
  await sharing.click();
  await expect(operatorLibrary).toContainText('住宅共享资料');
  await expect(operatorLibrary).not.toContainText('商业共享资料');
  assert.deepEqual(libraryProjects,['demo-com','demo-res']);
  assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections?.();});}
});

test('actual Edge shares the project selection across roles and saves project plan edits only for operations',{timeout:90000},async t=>{
 const f=await fixture(t),{createApp}=await import('../server/app.mjs'),{chromium,expect}=await import('@playwright/test');
 const dir=await mkdtemp(path.join(os.tmpdir(),'project-materials-browser-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const scoped=await createUser(f.admin,{userId:'scoped-project-reader',email:'scoped-reader@example.invalid',name:'匿名项目查看人',role:'viewer',viewerScope:'projects',projects:['demo-com'],password});
 const full=await createUser(f.admin,{userId:'full-project-reader',email:'full-reader@example.invalid',name:'匿名全项目查看人',role:'viewer',password});
 const capable=await createUser(f.admin,{userId:'management-pm',email:'management-pm@example.invalid',name:'匿名扩展查看提报人',role:'pm',managementViewer:true,projects:['demo-res'],password});
 const archiveReader=await createUser(f.admin,{userId:'archive-only-reader',email:'archive-only@example.invalid',name:'匿名档案查看人',role:'pm',password});
 await f.admin.query("INSERT INTO app_private.project_archive_grants(user_id,granted_by) VALUES('demo-pm-res','demo-ops'),($1,'demo-ops')",[archiveReader.userId]);
 await f.admin.query("UPDATE public.milestones SET discipline='工程',biz_line='土建工程（东地块）' WHERE project_id='demo-com' AND name='东地块结构封顶'");
 const before=(await f.admin.query("SELECT id,project_id,sort_order,discipline,biz_line,done FROM public.milestones WHERE name='东地块结构封顶'")).rows[0];
 const app=createApp({pool:f.pool,config:{authCodeSecret:randomUUID()+randomUUID(),readOnly:false,publicOrigin:'',cookieSecure:false,sessionHours:1,uploadDir:dir,mailer:{configured:false}}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const url='http://127.0.0.1:'+server.address().port,browser=await chromium.launch({channel:'msedge',headless:true}),errors=[];
 const artifacts=path.resolve('.local/project-materials-pages-browser');await mkdir(artifacts,{recursive:true});
 const demo=id=>f.accounts.find(account=>account.id===id);
 const name='东地块结构封顶（复核）',standard='完成主体结构及分段验收记录',planDate='2027-06-18',forecastDate='2027-06-19';
 try{
  for(const testCase of [
   {account:demo('demo-ops'),projects:['demo-com','demo-res'],edit:true,allNodes:true,archive:true},
   {account:demo('demo-president'),projects:['demo-com','demo-res'],allNodes:true,legacyAdmin:true},
   {account:demo('demo-pzo'),projects:['demo-com'],allNodes:true,archive:true},
   {account:demo('demo-pm-com'),projects:['demo-com'],allNodes:false,archive:true},
   {account:{...scoped,password},projects:['demo-com'],allNodes:true,archive:true},
   {account:{...full,password},projects:['demo-com','demo-res'],allNodes:true},
   {account:{...capable,password},projects:['demo-com','demo-res'],allNodes:true},
   {account:demo('demo-pm-res'),projects:['demo-com','demo-res'],archiveOnly:true,ownPlan:true},
   {account:{...archiveReader,password},projects:['demo-com','demo-res'],archiveOnly:true}
  ]){
   const {account,projects,edit,allNodes,archive,archiveOnly,ownPlan,legacyAdmin}=testCase;
   const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',e=>errors.push(e.message));
   try{
    await page.goto(url);await page.locator('#email').fill(account.email);await page.locator('#password').fill(account.password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    const {nav,trigger,menu}=projectNavigation(page);
    await openProjectPage(page,'项目资料');
    await expect(nav.getByRole('button',{name:'资料搜索',exact:true})).toHaveCount(0);
    await expect(nav.getByRole('button',{name:'项目档案',exact:true})).toHaveCount(0);
    const project=page.locator('select#project-materials-project'),main=page.locator('main');
    const overview=main.locator('#project-materials-overview'),archives=main.locator('#project-materials-archive'),library=main.locator('#project-materials-library');
    const sharing=main.locator('#project-materials-sharing-toggle');
    async function expectCommercialSelection(plan=false){
     if(projects.length===1 && !plan){
      await expect(project).toHaveCount(0);
      await expect(main.locator('[data-current-material-project]')).toHaveText('演示 · 商业项目');
     }else await expect(project).toHaveValue('demo-com');
    }
    if(projects.length>1){
     await expect(project.locator('option[value="demo-com"]')).toHaveCount(1);
     assert.deepEqual((await project.locator('option:not([value=""])').evaluateAll(items=>items.map(x=>x.value))).sort(),projects);
     await project.selectOption('demo-com');
    }
    await expectCommercialSelection();
    if(archiveOnly){
     await expect(archives).toBeVisible();
     await expect(overview).toHaveCount(0);await expect(sharing).toHaveCount(0);
     await trigger.click();await expect(menu.getByRole('button')).toHaveText(ownPlan?['项目资料','项目计划']:['项目资料']);
     await expect(main).not.toContainText('东地块结构封顶');
     const res=await page.request.post(url+'/api/db',{headers:{Origin:url},data:{table:'milestones',operation:'select',filters:[{column:'project_id',value:'demo-com'}]}});
     assert.equal(res.status(),200);
     assert.deepEqual((await res.json()).data,[]);
     if(ownPlan){
      await menu.getByRole('button',{name:'项目计划',exact:true}).click();
      await expect(project).toHaveValue('demo-res');
      await expect(project.locator('option[value="demo-com"]')).toHaveCount(0);
      await expect(main).toContainText('主体结构封顶');
     }
     continue;
    }
    await expect(overview).toBeVisible();await expect(sharing).toBeVisible();await expect(library).toBeHidden();
    await expect(archives).toHaveCount(archive?1:0);
    await expect(main.locator('#project-materials-search')).toHaveCount(archive?1:0);
    await expect(main.locator('.project-plan,.personal-nodes')).toHaveCount(0);
    await trigger.click();await expect(menu.getByRole('button')).toHaveText(['项目资料','项目计划']);
    if(edit)await page.screenshot({path:path.join(artifacts,'materials-menu-desktop.png'),fullPage:true});
    await menu.getByRole('button',{name:'项目计划',exact:true}).click();
    await expectCommercialSelection(true);
    await expect(main.locator('#project-materials-overview,#project-materials-archive,#project-materials-library,#project-materials-sharing-toggle,#project-materials-search')).toHaveCount(0);
    await expect(main).toContainText(edit?'东地块结构封顶':name);
    if(allNodes)await expect(main).toContainText('正式开业');
    else await expect(main).not.toContainText('正式开业');
    await expect(main).not.toContainText('竣工备案');
    if(edit){
     const row=main.getByRole('row').filter({hasText:'东地块结构封顶'});
     await row.getByRole('button',{name:'编辑节点',exact:true}).click();
     await page.getByLabel('节点名称',{exact:true}).fill(name);
     await page.getByLabel('计划完成日期',{exact:true}).fill(planDate);
     await page.getByLabel('预计完成日期',{exact:true}).fill(forecastDate);
     await page.getByLabel('验收标准',{exact:true}).fill(standard);
     await page.getByRole('button',{name:'保存节点',exact:true}).click();
     await expect(main.getByRole('row').filter({hasText:name})).toContainText(standard);
     const stored=(await f.admin.query('SELECT id,project_id,sort_order,discipline,biz_line,done,name,standard,plan_date::text,forecast_date::text FROM public.milestones WHERE id=$1',[before.id])).rows[0];
     assert.deepEqual(stored,{...before,name,standard,plan_date:planDate,forecast_date:forecastDate});
     await main.getByRole('row').filter({hasText:name}).getByRole('button',{name:'编辑节点',exact:true}).click();
     const concurrentStandard='另一会话补充验收记录';
     await f.admin.query('UPDATE public.milestones SET standard=$1 WHERE id=$2',[concurrentStandard,before.id]);
     await page.getByLabel('验收标准',{exact:true}).fill('旧窗口尝试覆盖验收标准');
     await page.getByRole('button',{name:'保存节点',exact:true}).click();
     await expect(page.getByText('节点已更新或已超出当前权限。请刷新后核对再保存。',{exact:true})).toBeVisible();
     assert.equal((await f.admin.query('SELECT standard FROM public.milestones WHERE id=$1',[before.id])).rows[0].standard,concurrentStandard);
     await page.reload();
     await openProjectPage(page,'项目资料');await project.selectOption('demo-com');
     await expect(archives).toBeVisible();await openProjectPage(page,'项目计划');
     await expect(main.getByRole('row').filter({hasText:name})).toContainText(concurrentStandard);
     await page.screenshot({path:path.join(artifacts,'plan-desktop.png'),fullPage:true});
     await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(artifacts,'plan-narrow.png'),fullPage:true});
     assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1));
    }else{
     await expect(page.getByRole('button',{name:'编辑节点',exact:true})).toHaveCount(0);
     if(!legacyAdmin){
      const res=await page.request.post(url+'/api/db',{headers:{Origin:url},data:{table:'milestones',operation:'update',filters:[{column:'id',value:before.id}],values:{name:'未经授权的名称'}}});
      assert.equal(res.status(),403);
      assert.equal((await f.admin.query('SELECT name FROM public.milestones WHERE id=$1',[before.id])).rows[0].name,name);
     }
    }
    await openProjectPage(page,'项目资料');
    await expectCommercialSelection();await expect(overview).toBeVisible();await expect(sharing).toBeVisible();await expect(library).toBeHidden();
   }finally{await page.close();}
  }
  assert.deepEqual(errors,[]);
 }finally{await browser.close();await new Promise(r=>{server.close(r);server.closeAllConnections?.();});}
});
