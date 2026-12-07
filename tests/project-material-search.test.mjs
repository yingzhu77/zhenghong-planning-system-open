import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash,randomBytes,randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { initializedDatabase,testPool } from './helpers/pglite-pool.mjs';
import { withIdentity } from '../server/database.mjs';
import { listProjectArchive } from '../server/project-archive.mjs';
import { searchProjectMaterials } from '../server/project-material-search.mjs';
import { createApp } from '../server/app.mjs';

test('真实 HTTP 试跑开关、会话资格与跨项目可搜索范围彼此独立',async t=>{
  const db=await initializedDatabase(), pool=testPool(db), admin=testPool(db,null), servers=[];
  t.after(async()=>{
    for(const server of servers) await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await db.close();
  });
  const start=async enabled=>{
    const app=createApp({pool,config:{projectMaterialSearchTrial:enabled,authCodeSecret:randomUUID(),cookieName:'material_test',sessionHours:1,readOnly:false}});
    const server=app.listen(0,'127.0.0.1');servers.push(server);
    await new Promise(resolve=>server.once('listening',resolve));
    return 'http://127.0.0.1:'+server.address().port;
  };
  const on=await start(true),off=await start(false),path='/api/project-material-search?q='+encodeURIComponent('施工证');
  await admin.query("INSERT INTO public.projects(id,name) VALUES('search-api','示例住宅')");
  await admin.query("INSERT INTO app_private.project_archive_items(id,project_id,title,category,status) VALUES($1,'search-api','建设施工许可','施工许可','missing_original')",[randomUUID()]);
  const token=randomBytes(32).toString('base64url'),headers={cookie:'material_test='+token};
  await admin.query("INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES('search-reader','http@example.invalid','unused')");
  await admin.query("INSERT INTO public.profiles(user_id,name,role,status) VALUES('search-reader','匿名查看人','viewer','approved')");
  await admin.query("INSERT INTO app_private.sessions(token_hash,user_id,expires_at) VALUES($1,'search-reader',now()+interval '1 hour')",[createHash('sha256').update(token).digest('hex')]);
  assert.equal((await fetch(off+path,{headers})).status,404);
  assert.equal((await fetch(on+path)).status,401);
  const res=await fetch(on+path,{headers});
  assert.equal(res.status,200);
  assert.deepEqual((await res.json()).data.items.map(i=>[i.title,i.archive_id,i.can_open_archive]),[['建设施工许可',null,false]]);
  assert.equal((await fetch(on+'/api/project-archive/list',{method:'POST',headers:{...headers,origin:on,'content-type':'application/json'},body:JSON.stringify({project_id:'search-api'})})).status,403);
  await admin.query("UPDATE app_private.auth_users SET must_change_password=true WHERE user_id='search-reader'");
  assert.equal((await fetch(on+path,{headers})).status,403);
  await admin.query("UPDATE app_private.auth_users SET disabled=true WHERE user_id='search-reader'");
  assert.equal((await fetch(on+path,{headers})).status,401);
});

test('全员试跑的组合检索只返回核准的资料字段，档案原权限和方案原件仍隔离', async t => {
  const db = await initializedDatabase({through:57});
  t.after(() => db.close());
  const migration = await readFile(new URL('../db/058-project-material-search.sql',import.meta.url),'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const admin=testPool(db,null),pool=testPool(db),user={id:'test-person'};
  await admin.query("INSERT INTO public.projects(id,name) VALUES('search-one','示例花园一期'),('search-two','示例花园二期')");
  await admin.query("INSERT INTO app_private.auth_users(user_id,email,password_hash) VALUES($1,'search@example.invalid','unused')",[user.id]);
  await admin.query("INSERT INTO public.profiles(user_id,name,role,status) VALUES($1,'匿名人员','pm','approved')",[user.id]);
  const facts=[{label:'总建筑面积',value:'8800',unit:'㎡',page:8,scope:'北地块'},
    {label:'绿地率',value:35,unit:'%',page:5,status:'review'},
    {label:'容积率',value:2.5,page:999,note:{secret:'不应返回的私有内容'}}];
  const catalog={version:1,kind:'建筑方案',edition:'报审稿',source:{name:'示例方案',url:'/private-original'},
    summary:'商业配套空间',facts,pages:[{page:8,text:'不应返回的私有内容'},{page:5,text:'不可检索的整页'}]};
  await admin.query("INSERT INTO public.project_master(project_id,fields) VALUES('search-one',$1),('search-two',$1)",[JSON.stringify({scheme_catalog:catalog})]);
  const fileId=randomUUID();
  await admin.query(`INSERT INTO app_private.project_archive_items(id,project_id,title,category,aliases,summary,credential_number,status)
    VALUES ($1,'search-one','施工许可材料','施工许可',ARRAY['历史登记名'],'许可摘要','建〔26〕011','missing_original'),
    ($2,'search-one','归属材料','其他','{}','','','ownership_pending')`,[fileId,randomUUID()]);
  const search=(q,more={})=>searchProjectMaterials(pool,user,{q,...more});
  let result=await search('一期总建面是多少');
  assert.deepEqual(result.items.map(i=>[i.title,i.content,i.scope,i.source_page]),[['总建筑面积','8800㎡','北地块','8']]);
  result=await search('绿化率',{project_id:'search-two'});
  assert.deepEqual(result.items.map(i=>[i.project_id,i.status,i.source_page]),[['search-two','review','5']]);
  assert.equal((await search('容积率')).items[0].source_page,'');
  assert.equal((await search('配套空间')).items.length,2);
  for(const q of ['不应返回的私有内容','不可检索的整页','归属材料','private-original'])assert.deepEqual((await search(q)).items,[]);
  result=await search('历史登记名');
  assert.equal(result.items[0].content,'许可摘要');assert.equal(result.items[0].can_open_archive,false);assert.equal(result.items[0].archive_id,null);
  await assert.rejects(listProjectArchive(pool,user,{project_id:'search-one'}),e=>e.status===403);
  await admin.query("INSERT INTO public.project_members(user_id,project_id) VALUES($1,'search-one')",[user.id]);
  result=await search('施工证');assert.equal(result.items[0].archive_id,fileId);assert.equal(result.items[0].can_open_archive,true);
  await assert.rejects(withIdentity(pool,user.id,c=>c.query('SELECT * FROM app_private.project_material_search_records(NULL)')),e=>e.code==='42501');
  for(const [table,assignment] of [['app_private.auth_users','must_change_password=true'],['app_private.auth_users','must_change_password=false,disabled=true'],['public.profiles',"status='pending'"]]) {
    if(table==='public.profiles')await admin.query('UPDATE app_private.auth_users SET disabled=false WHERE user_id=$1',[user.id]);
    await admin.query('UPDATE '+table+' SET '+assignment+' WHERE user_id=$1',[user.id]);
    await assert.rejects(search('总建面'),error=>error.status===403);
  }
  await assert.rejects(search('是多少'),e=>e.status===400);
});

test('检索页以全部项目起步，切换当前范围重查，移动端展示页码，换账号清空结果',async t => {
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const hits=[{project_id:'one',project_name:'示例一期',kind:'fact',title:'建筑面积',content:'8000㎡',source:'建筑方案',source_page:'8',scope:'东区'},
    {project_id:'one',project_name:'示例一期',kind:'archive',title:'许可资料',content:'已登记',can_open_archive:false}];
  const queries=[];
  await page.route('http://materials.test/**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname!=='/api/project-material-search') return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><main></main>'});
    queries.push([...url.searchParams.entries()]);
    return route.fulfill({json:{data:{items:hits,truncated:false}}});
  });
  await page.goto('http://materials.test/');
  await page.addScriptTag({path:fileURLToPath(new URL('../web/project-material-search.js',import.meta.url))});
  await page.addStyleTag({path:fileURLToPath(new URL('../web/project-material-search.css',import.meta.url))});
  await page.evaluate(()=>{
    const S={view:'projectMaterialSearch',uid:'first',session:{},profile:{status:'approved'}};
    window.setup=(uid,project)=>{
      S.uid=uid;
      const render=()=>{document.querySelector('main').innerHTML=ProjectMaterialSearch.html();};
      ProjectMaterialSearch.configure({S,esc:s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;'),render,
        currentProject:()=>project,openArchive:()=>{throw Error('unexpected archive click');}});
      render();
    };
    window.setup('first',null);
  });
  await expect(page.getByLabel('检索范围').locator('option')).toHaveCount(1);
  await page.getByRole('searchbox').fill('总建面');
  await page.getByRole('button',{name:'搜索',exact:true}).click();
  await expect(page.getByRole('status')).toContainText('2 条结果');
  await expect(page.getByText('第 8 页',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'定位档案'})).toHaveCount(0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.evaluate(()=>window.setup('first',{id:'one',name:'示例一期'}));
  await page.getByLabel('检索范围').selectOption('current');
  await expect.poll(()=>queries.length).toBe(2);
  assert.deepEqual(queries,[[['q','总建面']],[['q','总建面'],['project_id','one']]]);
  await page.evaluate(()=>window.setup('second',null));
  await expect(page.getByRole('searchbox')).toHaveValue('');
  await expect(page.getByText('第 8 页',{exact:true})).toHaveCount(0);
});
