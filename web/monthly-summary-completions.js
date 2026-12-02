(function(global) {
  'use strict';
  let onConfirmed;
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
    form.onsubmit=async event=>{
      event.preventDefault();if (submit.disabled || !form.reportValidity()) return;
      const body={summary_id:summaryId,summary_item_id:row.summary_item_id,plan_id:row.plan_id,plan_item_id:row.plan_item_id,
        source_version:row.source_version,completion_date:day.value,review_note:note.value,confirmed:check.checked};
      for (const control of form.elements) control.disabled=true;
      status.textContent='正在保存销项确认…';
      try {
        await request('confirm',body);
        onConfirmed?.();
        form.replaceChildren(element('p','已销项 · '+body.completion_date));
      } catch(error) {
        status.textContent=error.message || '保存结果待核对，请重新读取。';
        for (const control of form.elements) control.disabled=false;
      }
    };
  }
  async function toggle(button) {
    const panel=button.nextElementSibling;
    if (!panel.hidden) {panel.hidden=true;button.setAttribute('aria-expanded','false');return;}
    panel.hidden=false;button.disabled=true;button.setAttribute('aria-expanded','true');
    panel.textContent='正在读取月度销项记录…';
    try {
      const result=await request('preview',{summary_id:button.dataset.summaryId});
      if (!panel.isConnected) return;
      const fragment=document.createDocumentFragment();
      for (const [index,row] of result.rows.entries()) {
        const article=element('article','','monthly-summary-review-row'),heading=element('h4',(index+1)+'．'+row.name);
        article.append(heading,element('p','原表反馈　'+(row.progress || '未填写')),
          element('p',row.match_label+'　'+(row.record || row.assessment.label),'muted'));
        if (row.can_confirm) {
          article.append(element('p','正式计划　'+result.month+' · '+result.line+' · '+result.owner_name+
            (row.actual_project_id?' · 分期 '+row.actual_project_id:'')+' · '+(row.plan_due || '未设日期')+'　'+row.plan_name));
          form(result.summary_id,row,article);
        }
        fragment.append(article);
      }
      panel.replaceChildren(fragment);
    } catch(error) {panel.textContent=error.message || '读取失败，请收起后重新打开。';}
    finally {button.disabled=false;}
  }
  global.MonthlySummaryCompletions={toggle,configure(options){onConfirmed=options.onConfirmed;}};
})(window);
