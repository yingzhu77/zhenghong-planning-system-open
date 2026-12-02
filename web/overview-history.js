/* Only an expanded project summary reads its historical reports and plans. */
(function(global) {
  'use strict';
  const pending=new WeakMap();

  function query(options) {
    const month=options.month;
    return {project_ids:options.projects.map(project=>project.id),report_months:[month],
      plan_months:[month],summary_months:[month],...(options.commercial && options.line?{line:options.line}:{})};
  }
  function html(options, attrs) {
    const esc=options.escape;
    return '<details class="card monthly-summary-section" data-summary-month="'+esc(options.month)+'" data-history-context="'+esc(options.context)+'"'+attrs+'>'+
      '<summary>月度完成情况 · '+esc(options.month)+'</summary><div class="cardbody">'+
      '<label class="monthly-summary-picker">完成汇总月份 <input type="month" value="'+esc(options.month)+'" onchange="App.overviewSummarySelect(this.value,this.closest(\'details\'))"></label>'+
      '<div data-overview-history></div></div></details>';
  }
  function content(data,options) {
    if (!data || !Array.isArray(data.summaries) || !Array.isArray(data.plans) || !Array.isArray(data.reports))
      throw new Error('所选月份的记录不完整。');
    const selected=global.MonthlySummaries.select(data.summaries,options);
    const summaries=selected.map(summary=>global.MonthlySummaries.html([summary],options)+(options.mayReview?
      '<button type="button" class="btn sm" aria-expanded="false" data-summary-id="'+options.escape(summary.id)+'" onclick="MonthlySummaryCompletions.toggle(this)">核对并办理月度销项</button><div hidden></div>':'')).join('');
    for (const report of data.reports) global.ZHRichText?.attach(report);
    const history=global.MeetingView.historicalSummaryHtml({...options,summaries:selected,reports:data.reports,plans:data.plans});
    return summaries+history || '<p class="muted">该项目及专业在所选月份没有月度汇总、已提交周报或已确认事项。</p>';
  }
  function close(section) {
    const controller=pending.get(section);
    if (controller) {controller.abort();pending.delete(section);}
  }
  async function load(section,options,request,isCurrent) {
    close(section);
    if (!section.open || !section.isConnected || !isCurrent()) return;
    const controller=new AbortController();
    pending.set(section,controller);
    const body=section.querySelector('[data-overview-history]');
    section.dataset.summaryMonth=options.month;
    section.querySelector('summary').textContent='月度完成情况 · '+options.month;
    section.querySelector('input[type="month"]').value=options.month;
    body.textContent='正在读取所选月份的月度汇总…';
    const active=()=>section.isConnected && section.open && pending.get(section)===controller && isCurrent();
    try {
      const result=await request('/api/meeting-data/rows',query(options),controller.signal);
      if (!active()) return;
      if (result.error) throw new Error(result.error.message || '读取失败');
      body.innerHTML=content(result.data,options);
      global.MonthlySummaryCompletions?.restore(body);
    } catch(error) {
      if (active()) body.innerHTML='<p class="notice err" role="alert">月度汇总读取失败：'+options.escape(error.message)+'。请收起后重新展开。</p>';
    } finally {
      if (pending.get(section)===controller) pending.delete(section);
    }
  }
  global.OverviewHistory={html,load,close,query};
})(window);
