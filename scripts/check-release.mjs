import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => readFileSync(path.join(root,name),'utf8');
const migrations = readdirSync(path.join(root,'db')).filter(name => /^\d{3}-.*\.(sql|sh)$/.test(name)).sort();
assert.ok(migrations.length > 0, '数据库初始化清单为空');
for (const [index,name] of migrations.entries()) {
  assert.equal(Number(name.slice(0,3)),index,'数据库迁移编号需连续且唯一');
}
const latest = migrations.at(-1).slice(0,3);
const mounts = [...read('compose.yaml').matchAll(/^\s*-\s+\.\/db\/([^:\s]+):\/docker-entrypoint-initdb\.d\/([^:\s]+):ro\s*$/gm)];
assert.deepEqual(mounts.map(match=>match[1]),migrations,'Compose 未按顺序装入所有初始化文件');
assert.deepEqual(mounts.map(match=>match[2]),migrations,'容器内初始化文件名与源码不符');
for(const file of ['README.md','docs/MIGRATIONS.md']){
  assert.equal(/新空库[^\n。]*初始化至 (\d{3})/.exec(read(file))?.[1],latest,file+' 声明的初始化版本不一致');
}
const documented = [...read('docs/MIGRATIONS.md').matchAll(/^\| \[(\d{3})\]\(\.\.\/db\/([^)]+)\)/gm)];
assert.deepEqual(documented.map(match=>match[2]),migrations.slice(5),'迁移说明的升级表与源码不符');
assert.ok(documented.every(match=>match[1]===match[2].slice(0,3)),'升级表中的编号与文件名不一致');

// A private release manifest can be checked in the staging directory without copying it into Git.
const args = process.argv.slice(2);
if(args.length){
  assert.ok(args.length===2 && args[0]==='--manifest','用法：npm run check:release -- --manifest <发布清单>');
  const manifestPath=path.resolve(args[1]);
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  const git=(...params)=>execFileSync('git',params,{cwd:root,windowsHide:true,maxBuffer:32*1024*1024});
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  assert.equal(manifest.schemaThrough,latest,'发布清单的数据库目标版本不一致');
  assert.ok(migrations.some(name=>name.slice(0,3)===manifest.schemaBefore) && manifest.schemaBefore<=latest,'无效的在役数据库版本');
  assert.equal(git('rev-parse','HEAD').toString().trim(),manifest.sourceCommit,'发布清单的源提交不一致');
  assert.equal(git('rev-parse','HEAD^{tree}').toString().trim(),manifest.sourceTree,'发布清单的源文件树不一致');
  assert.match(manifest.baseCommit,/^[0-9a-f]{40}$/,'无效的在役源提交');
  git('merge-base','--is-ancestor',manifest.baseCommit,manifest.sourceCommit);
  const changed=git('diff','--name-only','-z',manifest.baseCommit,manifest.sourceCommit,'--','db','server','web','scripts','package.json').toString().split('\0').filter(Boolean);
  for(const name of changed)assert.ok(Object.hasOwn(manifest.files,name),'候选清单遗漏运行文件 '+name);
  const overlays=manifest.runtimeOverlay || {};
  for(const name of Object.keys(overlays))assert.ok(Object.hasOwn(manifest.files,name),'环境差异未包含在候选文件清单中');
  for(const [name,checksum] of Object.entries(manifest.files)){
    const runtimePath=/^(db|server|web|scripts)\/(?:[\w.-]+\/)*[\w.-]+$/.test(name) && !name.split('/').includes('..');
    assert.ok(runtimePath || name==='package.json','无效发布路径');
    const staged=readFileSync(path.join(path.dirname(manifestPath),'payload',name));
    assert.equal(hash(staged),checksum,name+' 打包内容与清单不一致');
    const source=git('show',manifest.sourceCommit+':'+name);
    const overlay=overlays[name];
    if(overlay){
      assert.equal(overlay.branchSha256,hash(source),name+' 环境差异对应的源码不一致');
      assert.equal(overlay.baseSha256,manifest.baseFiles[name],name+' 环境差异对应的在役基线不一致');
      assert.equal(overlay.overlaySha256,checksum,name+' 环境差异对应的候选不一致');
    }else if(hash(source)!==checksum){
      assert.ok(source.toString('utf8').replaceAll('\r\n','\n')===staged.toString('utf8').replaceAll('\r\n','\n') && !source.includes(0),name+' 存在未登记的环境差异');
    }
  }
  for(const name of migrations.filter(name=>name.slice(0,3)>manifest.schemaBefore)){
    assert.ok(Object.hasOwn(manifest.files,'db/'+name),'发布清单缺少待执行的迁移 '+name);
  }
}
console.log('已核对 '+migrations.length+' 个初始化文件，数据库目标版本 '+latest+'。');
