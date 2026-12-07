/* Read peer reports beside the form without replacing its editors. */
(function (global) {
  'use strict';
  var cfg, active;
  var clock = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function periodKey(period, reference) { return global.PlanningWindows.periodStart(period, reference) || period; }
  function rowPeriod(row) { return row.scope_week || periodKey(row.period, row.submitted_at || row.updated_at); }
  function close() {
    var s = active;
    if (!s) return;
    active = null;
    clearTimeout(s.timer);
    s.liveRequest?.abort(); s.historyRequest?.abort();
    document.removeEventListener('visibilitychange', s.visibility);
    s.dialog.close(); s.dialog.remove();
    document.body.style.overflow = s.overflow;
    if (s.focus && s.focus.isConnected) s.focus.focus({preventScroll:true});
  }
  function valid(s) {
    if (s !== active) return false;
    var now = cfg.getContext();
    if (now?.canRead && s.context.key === now.key) {
      var allowed=new Set(now.readableProjects.map(function(project){return project.id;}));
      if(s.context.readableProjects.every(function(project){return allowed.has(project.id);}))return true;
    }
    close(); return false;
  }
  function refresh() { if (active) valid(active); }
  function configure(options) { cfg = options; refresh(); }
  function visible(row,s) {
    return row.author_id && row.author_id !== s.context.uid
      && global.ReportScopes.reportProjects(row).some(function(pid){return s.context.projectIds.includes(pid);})
      && global.ReportScopes.readable(row,s.context.readableProjects);
  }
  function livePeriod(s) { return cfg.loadLive && /^\d{4}-\d{2}-\d{2}$/.test(s.week); }
  function label(row) { return row.reference_status === 'draft' ? '填报中' : '已提交'; }
  function setOptions(select, entries, value) {
    var options = select.options;
    if (options.length !== entries.length || entries.some(function(entry,i){return options[i].value !== entry[0] || options[i].text !== entry[1];})) {
      select.replaceChildren();
      entries.forEach(function(entry){var option = el('option','',entry[1]); option.value=entry[0]; select.appendChild(option);});
    }
    select.value = value;
  }
  function render(s) {
    var choices = new Map([[s.start,s.context.period]]);
    s.history.forEach(function(row){var key=rowPeriod(row); if(!choices.has(key))choices.set(key,row.period);});
    if (!choices.has(s.week)) choices.set(s.week,s.week);
    var periods = Array.from(choices.keys()).sort().reverse().map(function(key){var text=choices.get(key);return [key,text+(key===text?'':' · '+key)];});
    setOptions(s.period,periods,s.week);
    var live = livePeriod(s);
    var list = (live ? s.live : s.history.filter(function(row){return rowPeriod(row)===s.week;})).slice().sort(function(a,b){
      return String(a.line || '').localeCompare(String(b.line || ''),'zh-CN') || String(a.author_name || '').localeCompare(String(b.author_name || ''),'zh-CN');
    });
    var row=list.find(function(r){return String(r.id)===s.selected;});
    // When a draft becomes a submitted report, continue showing the same author's work.
    function identity(r) {return JSON.stringify([r.project_id,r.report_scope_id || null,r.line,r.author_id]);}
    if (!row && s.identity) row=list.find(function(r){return identity(r)===s.identity;});
    if (!row) row=list[0];
    s.selected=row?String(row.id):''; s.identity=row?identity(row):null;
    var entries=list.map(function(r){var project=s.context.projectIds.length>1?' · '+cfg.projectName(r.project_id):'';
      return [String(r.id),(r.line || '综合')+' · '+(r.author_name || '未记录姓名')+project+' · '+label(r)];});
    setOptions(s.report,entries.length?entries:[['','暂无填报']],s.selected);
    s.report.disabled=!list.length;
    var pending=live?s.livePending && !s.liveLoaded:s.historyRequest && !s.historyLoaded;
    var errors=[s.liveError,s.historyError].filter(Boolean);
    var drafts=list.filter(function(r){return r.reference_status==='draft';}).length;
    var message=errors.length?errors.join('；'):pending?'正在读取填报…':(live?'填报中 '+drafts+' 份 · ':'')+'已提交 '+(list.length-drafts)+' 份';
    if(s.truncated)message+='；历史记录较多，当前仅显示已加载周期';
    if(s.status.textContent!==message)s.status.textContent=message;
    s.status.setAttribute('role',errors.length?'alert':'status'); s.status.classList.toggle('is-error',!!errors.length);
    var signature=row ? JSON.stringify(row) : JSON.stringify([s.week,!!pending,errors.length>0,!!live]);
    if(signature===s.signature)return;
    var top=s.shown===s.identity && row?s.content.scrollTop:0;
    s.signature=signature; s.shown=s.identity; s.content.replaceChildren();
    if(row) {
      var when=row.updated_at || row.submitted_at, date=when && new Date(when);
      var meta=el('p','report-reference-meta');
      meta.append(el('strong',row.reference_status==='draft'?'is-draft':'',label(row)));
      if(date && Number.isFinite(+date))meta.append('最近更新 '+clock.format(date));
      var snapshot=el('div','report-reference-snapshot');
      var copy=JSON.parse(JSON.stringify(row));
      snapshot.innerHTML=row.reference_status==='draft'?cfg.draftHtml(copy):cfg.snapshotHtml(copy);
      s.content.append(meta,snapshot);
    } else if(!pending && !errors.length) {
      s.content.appendChild(el('p','empty',live?'所选周期暂无其他人的填报。':'所选周期暂无其他人的已提交填报。'));
    }
    s.content.scrollTop=top;
  }
  function schedule(s) {
    clearTimeout(s.timer);
    if(valid(s) && livePeriod(s) && !document.hidden) s.timer=setTimeout(function(){loadLive(s);},5000);
  }
  function denied(error) {return error?.status===401 || error?.status===403;}
  function clearDenied(s) {
    s.liveRequest?.abort(); s.historyRequest?.abort();
    s.liveRequest=null; s.historyRequest=null; s.livePending=false;
    s.history=[]; s.live=[]; s.liveLoaded=false; s.historyLoaded=false;
    s.truncated=false; s.identity=null; s.selected=''; s.week=s.start;
    s.liveError='当前账号已无法读取这些填报。'; s.historyError='';
    render(s);
  }
  async function loadHistory(s) {
    if(!valid(s) || s.historyRequest)return;
    var request=new AbortController(); s.historyRequest=request; s.historyError=''; render(s);
    try {
      var result=await cfg.loadReports(s.context,request.signal);
      if(!valid(s) || request.signal.aborted)return;
      s.history=result.rows.filter(function(row){return row.submitted_at && visible(row,s);});
      s.historyLoaded=true; s.truncated=result.truncated;
    } catch(error) {
      if(!valid(s) || request.signal.aborted)return;
      if(denied(error))return clearDenied(s);
      s.historyError='往期填报读取失败：'+(error.message || '请重试。');
    } finally {
      if(active===s && s.historyRequest===request){s.historyRequest=null;render(s);}
    }
  }
  async function loadLive(s) {
    if(!valid(s) || !livePeriod(s) || document.hidden || s.liveRequest)return;
    clearTimeout(s.timer);
    var request=new AbortController(); s.liveRequest=request; s.livePending=true; render(s);
    try {
      var result=await cfg.loadLive(s.context,s.week,request.signal);
      if(!valid(s) || request.signal.aborted)return;
      s.live=result.rows.filter(function(row){return (row.reference_status==='draft' || row.submitted_at) && rowPeriod(row)===s.week && visible(row,s);});
      s.liveError=''; s.liveLoaded=true;
    } catch(error) {
      if(!valid(s) || request.signal.aborted)return;
      if(denied(error))return clearDenied(s);
      s.liveError='实时填报读取失败：'+(error.message || '请重试。')+(s.liveLoaded?' 当前显示上次读取的内容。':'');
    } finally {
      if(active===s && s.liveRequest===request){s.liveRequest=null;s.livePending=false;render(s);schedule(s);}
    }
  }
  function cancelLive(s) {
    clearTimeout(s.timer); s.liveRequest?.abort(); s.liveRequest=null;s.livePending=false;
  }
  function open() {
    close();
    var now = cfg && cfg.getContext();
    if (!now || !now.canRead) return;
    var context=JSON.parse(JSON.stringify(now)), start=periodKey(context.period,context.reference);
    var dialog=el('dialog','report-reference');
    var s=active={context:context,start:start,week:start,dialog:dialog,history:[],live:[],livePending:!!cfg.loadLive,
      focus:document.activeElement,overflow:document.body.style.overflow};
    dialog.setAttribute('aria-labelledby','report-reference-title');
    var header = el('header','report-reference-header'), titles=el('div');
    titles.appendChild(el('h2','','查看其他专业填报')); titles.firstChild.id='report-reference-title';
    titles.appendChild(el('p','',context.projectName+' · 只读查看'));
    var back=el('button','btn primary','返回填报');back.type='button';back.onclick=close;
    header.append(titles,back);
    var toolbar=el('div','report-reference-toolbar');
    [['period','查看周期'],['report','专业 / 填报人']].forEach(function(spec){
      var field=el('label','',spec[1]),select=el('select'); select.name=spec[0]; s[spec[0]]=select;
      select.onchange=function(){
        if(!valid(s))return;
        if(spec[0]==='period'){
          cancelLive(s);s.week=select.value;s.live=[];s.liveLoaded=false;s.liveError='';s.selected='';s.identity=null;s.shown=null;
          loadLive(s);render(s);
        }else{s.selected=select.value;render(s);}
      };
      field.appendChild(select);toolbar.appendChild(field);
    });
    var reload=el('button','btn ghost','刷新结果');reload.type='button';reload.dataset.refresh='';
    reload.onclick=function(){loadHistory(s);loadLive(s);};toolbar.appendChild(reload);
    s.status=el('p','report-reference-status');s.status.setAttribute('aria-live','polite');
    s.content=el('div','report-reference-content');
    dialog.append(header,toolbar,s.status,s.content);
    s.visibility=function(){if(document.hidden)cancelLive(s);else loadLive(s);};
    document.addEventListener('visibilitychange',s.visibility);
    dialog.addEventListener('cancel', function (event) { event.preventDefault(); close(); });
    dialog.addEventListener('keydown', function (event) {
      if (event.key !== 'Tab') return;
      var controls = Array.from(dialog.querySelectorAll('button:not(:disabled),select:not(:disabled),a[href],summary,[tabindex="0"]')).filter(function(node){return node.getClientRects().length;});
      var first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    dialog.addEventListener('click', function (event) {
      if (event.target !== dialog) return;
      var rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    });
    document.body.appendChild(dialog); dialog.showModal(); document.body.style.overflow = 'hidden'; back.focus(); loadHistory(s); loadLive(s);
  }
  global.ReportReference = {configure:configure, open:open, close:close, refresh:refresh};
})(window);
