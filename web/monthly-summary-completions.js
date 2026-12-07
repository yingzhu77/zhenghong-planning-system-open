(function(global) {
  'use strict';
  let onConfirmed, user, session, generation=0;
  const drafts=new Map(), expanded=new Set(), saving=new Set();
  function reset() {
    generation++;
    drafts.clear();expanded.clear();saving.clear();
  }
  function configure(options) {
    if (options.user!==user || options.session!==session) reset();
    user=options.user;session=options.session;onConfirmed=options.onConfirmed;
  }
  function rowKey(summaryId,row) { return JSON.stringify([summaryId,row.summary_item_id]); }
  function element(tag, text, className) {
    const node=document.createElement(tag);
    if (text) node.textContent=text;
    if (className) node.className=className;
    return node;
  }
  async function request(action,body) {
    const response=await fetch('/api/monthly-summary-completions/'+action,{method:'POST',credentials:'same-origin',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json();
    if (!response.ok || result.error) throw new Error(result.error?.message || '月度销项请求失败，请重新读取。');
    return result.data;
  }
  function form(summaryId,row,article) {
    const form=element('form','','monthly-summary-confirm'),day=element('input'),note=element('input'),check=element('input');
    const submit=element('button','确认本项销项','btn sm'),status=element('p');
    function field(title,input) {const label=element('label',title);label.append(input);form.append(label);}
    day.type='date';day.value=row.assessment.date || '';day.required=true;
    if (row.assessment.date) day.readOnly=true;
    note.maxLength=1000;note.required=row.assessment.status==='verify';
    field('实际完成日 ',day);field(note.required?'核对说明（必填） ':'核对说明 ',note);
    check.type='checkbox';check.required=true;
    const box=element('label','','monthly-summary-consent');box.append(check,document.createTextNode(' 已核对原表、计划归属及整项完成标准'));form.append(box);
    submit.type='submit';status.setAttribute('role','status');form.append(submit,status);article.append(form);
    const key=rowKey(summaryId,row), epoch=generation;
    const version=JSON.stringify([row.source_version,row.plan_id,row.plan_item_id,row.name,row.progress,row.due,row.mod,
      row.assessment.date,row.assessment.status]);
    const saved=drafts.get(key);
    if (saved?.version===version) {
      if (!day.readOnly) day.value=saved.date;
      note.value=saved.note;check.checked=saved.checked;
    } else if (saved) {
      drafts.delete(key);status.textContent='原表或计划事项已变化，请重新核对。';
    }
    function remember() {
      if (epoch===generation) drafts.set(key,{version,date:day.value,note:note.value,checked:check.checked});
    }
    form.addEventListener('input',remember);form.addEventListener('change',remember);
    form.onsubmit=async event=>{
      event.preventDefault();if (submit.disabled || saving.has(key) || !form.reportValidity()) return;
      saving.add(key);
      const body={summary_id:summaryId,summary_item_id:row.summary_item_id,plan_id:row.plan_id,plan_item_id:row.plan_item_id,
        source_version:row.source_version,completion_date:day.value,review_note:note.value,confirmed:check.checked};
      for (const control of form.elements) control.disabled=true;
      status.textContent='正在保存销项确认…';
      try {
        await request('confirm',body);
        if (generation!==epoch) return;
        drafts.delete(key);
        onConfirmed?.();
        form.replaceChildren(element('p','已销项 · '+body.completion_date));
      } catch(error) {
        status.textContent=error.message || '保存结果待核对，请重新读取。';
        for (const control of form.elements) control.disabled=false;
      } finally { if (generation===epoch) saving.delete(key); }
    };
  }
  async function toggle(button) {
    const panel=button.nextElementSibling,id=button.dataset.summaryId,epoch=generation;
    if (!panel.hidden) {expanded.delete(id);panel.hidden=true;button.setAttribute('aria-expanded','false');return;}
    expanded.add(id);
    panel.hidden=false;button.disabled=true;button.setAttribute('aria-expanded','true');
    panel.textContent='正在读取月度销项记录…';
    try {
      const result=await request('preview',{summary_id:button.dataset.summaryId});
      if (!panel.isConnected || epoch!==generation) return;
      const fragment=document.createDocumentFragment();
      for (const [index,row] of result.rows.entries()) {
        const article=element('article','','monthly-summary-review-row'),heading=element('h4',(index+1)+'．'+row.name);
        article.append(heading,element('p','原表反馈　'+(row.progress || '未填写')),
          element('p',row.match_label+'　'+(row.record || row.assessment.label),'muted'));
        if (row.can_confirm) {
          article.append(element('p','正式计划　'+result.month+' · '+result.line+' · '+result.owner_name+
            (row.actual_project_id?' · 分期 '+row.actual_project_id:'')+' · '+(row.plan_due || '未设日期')+'　'+row.plan_name));
          form(result.summary_id,row,article);
        } else drafts.delete(rowKey(result.summary_id,row));
        fragment.append(article);
      }
      panel.replaceChildren(fragment);
    } catch(error) {panel.textContent=error.message || '读取失败，请收起后重新打开。';}
    finally {button.disabled=false;}
  }
  function restore(scope) {
    for (const button of scope.querySelectorAll('button[data-summary-id]')) {
      if (expanded.has(button.dataset.summaryId) && button.nextElementSibling.hidden) toggle(button);
    }
  }
  global.MonthlySummaryCompletions={toggle,restore,configure,reset};
})(window);
