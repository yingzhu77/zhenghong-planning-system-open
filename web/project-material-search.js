(function (global) {
  'use strict';
  var cfg, user, session, lastProject, generation=0, controller;
  var draft='', scope='all', searched='', loading=false, result=null, error='';

  function currentProject() {
    var project=cfg.currentProject && cfg.currentProject();
    return typeof project==='string' ? {id:project,name:''} : project || {};
  }
  function cancel() {
    generation++;
    if(controller) controller.abort();
    controller=null;
    loading=false;
  }
  function configure(options) {
    cfg=options;
    var project=currentProject().id || '';
    if (cfg.S.uid!==user || cfg.S.session!==session) {
      cancel();draft='';scope='all';searched='';result=null;error='';
    } else if (scope==='current' && project!==lastProject) {
      cancel();searched='';result=null;error='';
      if(!project) scope='all';
    }
    user=cfg.S.uid;session=cfg.S.session;lastProject=project;
  }
  function active() {
    return cfg.S.view==='projectMaterialSearch' && cfg.S.profile?.status==='approved'
      && cfg.S.uid===user && cfg.S.session===session;
  }
  function searchInput(value) { draft=value; }
  async function submit(event) {
    if(event) event.preventDefault();
    if(!active()) return;
    var query=draft.trim(), current=currentProject();
    cancel();result=null;error='';searched=query;
    if(!query) { cfg.render();return; }
    var params=new URLSearchParams({q:query});
    if(scope==='current' && current.id) params.set('project_id',current.id);
    var pending=generation;
    controller=new AbortController();loading=true;cfg.render();
    try {
      var response=await global.fetch('/api/project-material-search?'+params.toString(), {
        credentials:'same-origin',cache:'no-store',signal:controller.signal
      });
      var body=await response.json();
      if(!response.ok || body.error) throw new Error(body.error?.message || '资料搜索失败，请重试');
      if(pending===generation && active()) result=body.data;
    } catch (e) {
      if(pending===generation && active()) error=e.message || '资料搜索失败，请重试';
    } finally {
      if(pending===generation) {
        controller=null;loading=false;
        if(active())cfg.render();
      }
    }
  }
  function changeScope(value) { scope=value==='current' && currentProject().id?'current':'all';return submit(); }
  function openResult(index) {
    var item=result?.items[index];
    if(active() && item?.can_open_archive && item.archive_id && cfg.openArchive) cfg.openArchive(item.project_id,item.archive_id);
  }
  function resultCard(item,index) {
    var esc=cfg.esc, archive=item.kind==='archive', type=archive?'项目档案':item.kind==='fact'?'方案指标':'方案概况';
    var detail=archive?['类别',item.source,'证号',item.note]:['来源',item.source,'版本',item.edition];
    if(archive && item.edition) detail.push('版本',item.edition);
    if(archive) detail.push('入档状态',({available:'已入档',missing_original:'原件未入档',pending_redaction:'待脱敏'})[item.status] || '');
    if(item.kind==='fact') detail.push('原文页码',item.source_page?'第 '+item.source_page+' 页':'未登记');
    if(item.scope) detail.push('适用范围',item.scope);
    var metadata='';
    for(var n=0;n<detail.length;n+=2) if(detail[n+1]) metadata+='<div><dt>'+esc(detail[n])+'</dt><dd>'+esc(detail[n+1])+'</dd></div>';
    return '<article class="ms-hit"><div class="ms-hit-context">'+esc(item.project_name)+' · '+esc(type)+'</div><h3>'+esc(item.title)+'</h3>'
      +(item.content?'<p class="'+(item.kind==='fact'?'ms-fact':'ms-excerpt')+'">'+esc(item.content)+'</p>':'')
      +(item.status==='review'?'<span class="ms-review">待核对</span>':'')
      +(!archive && item.note?'<p class="ms-note">'+esc(item.note)+'</p>':'')
      +(metadata?'<dl>'+metadata+'</dl>':'')
      +(archive && item.can_open_archive && item.archive_id && cfg.openArchive?'<button type="button" class="btn xs" onclick="ProjectMaterialSearch.openResult('+index+')">定位档案</button>':'')
      +'</article>';
  }
  function html() {
    var esc=cfg.esc, current=currentProject();
    var scopeControl='<select aria-label="检索范围" onchange="ProjectMaterialSearch.changeScope(this.value)"><option value="all"'+(scope==='all'?' selected':'')+'>全部项目</option>'
      +(current.id?'<option value="current"'+(scope==='current'?' selected':'')+'>当前项目'+(current.name?' · '+esc(current.name):'')+'</option>':'')+'</select>';
    var hits=result?.items || [],status=loading?'正在搜索…':error || (result
      ? hits.length?'“'+searched+'” 找到 '+hits.length+(result.truncated?' 条以上结果，请增加关键词缩小范围':' 条结果'):'未找到“'+searched+'”相关资料，请尝试项目名、指标简称或档案类别。':'');
    return '<section class="ms-page" aria-label="项目资料搜索"><div class="ms-toolbar"><h2>资料搜索</h2><form role="search" onsubmit="ProjectMaterialSearch.submit(event)">'
      +'<input type="search" id="material-search-query" aria-label="资料关键词" maxlength="160" required placeholder="输入项目、指标或档案关键词" value="'+esc(draft)+'" oninput="ProjectMaterialSearch.searchInput(this.value)">'
      +scopeControl+'<button class="btn primary" type="submit">搜索</button></form></div>'
      +'<div class="ms-status" role="status">'+esc(status)+'</div>'
      +(hits.length?'<div class="ms-results">'+hits.map(resultCard).join('')+'</div>':'')+'</section>';
  }
  global.ProjectMaterialSearch={configure:configure,html:html,submit:submit,changeScope:changeScope,searchInput:searchInput,openResult:openResult};
}(window));
