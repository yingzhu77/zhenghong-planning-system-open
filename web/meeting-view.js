/* Projection reads use the existing authenticated APIs; window messages contain selectors only. */
(function(global){
  'use strict';
  var sections={monthly:'月度会',all:'完整周报',nodes:'核心节点',plans:'当月计划',summaries:'月度完成情况',coord:'需要协调',followups:'待办反馈',media:'总图与附件'};
  function esc(value){return String(value==null?'':value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function shiftMonth(month,amount){var parts=month.split('-').map(Number),index=parts[0]*12+parts[1]-1+amount;return String(Math.floor(index/12)).padStart(4,'0')+'-'+String(index%12+1).padStart(2,'0');}
  function months(selection) {
    var windows=global.PlanningWindows,start=windows.periodStart(selection.period);
    var summary=selection.section==='monthly'
      ?selection.summaryMonth || shiftMonth(windows.addDays(start,6).slice(0,7),-1)
      :start.slice(0,7);
    return {summary:summary,plan:shiftMonth(summary,1)};
  }
  function reportWeek(report){return global.PlanningWindows.periodStart(report.scope_week || report.period,report.submitted_at);}
  function reportMonth(report){
    var storedMonth=report.biz?.monthly_plan_month;
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(storedMonth || '')?storedMonth:reportWeek(report).slice(0,7);
  }
  function monthLabel(month){return month.slice(0,4)+'年'+Number(month.slice(5))+'月';}
  function target(value){
    if(!value || typeof value!=='object' || !Array.isArray(value.projectIds) || !value.projectIds.length || value.projectIds.length>30
      || value.projectIds.some(function(id){return typeof id!=='string' || !id || id.length>200;}) || new Set(value.projectIds).size!==value.projectIds.length
      || !['res','com'].includes(value.type) || typeof value.period!=='string' || !global.PlanningWindows.periodStart(value.period)
      || typeof value.line!=='string' || value.line.length>200 || !Object.hasOwn(sections,value.section)
      || value.kind!==undefined && value.kind!=='report' && value.kind!=='arrangement'
      || value.kind==='arrangement' && (value.projectIds.length!==1 || !/^[a-f0-9-]{36}$/i.test(value.taskId || ''))
      || value.section==='monthly' && value.summaryMonth!==undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.summaryMonth))throw new Error('投影选择无效，请重新选择。');
    return {kind:value.kind || 'report',type:value.type,projectIds:value.projectIds.slice(),period:value.period,line:value.line,section:value.section,
      ...(value.section==='monthly'?{summaryMonth:months(value).summary}:{}),
      ...(value.kind==='arrangement'?{taskId:value.taskId}:{})};
  }
  async function request(url,body,signal){
    var response=await fetch(url,{method:body===undefined?'GET':'POST',credentials:'same-origin',signal:signal,
      ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
    var result=await response.json();
    if(!response.ok || result.error)throw new Error(result.error && result.error.message || '投影读取失败，请检查登录和网络。');
    return result.data;
  }
  async function readSummaries(month,signal){
    try{
      var rows=await request('/api/monthly-summaries?month='+encodeURIComponent(month),undefined,signal);
      if(!Array.isArray(rows) || rows.some(function(row){return !row || row.month!==month || !Array.isArray(row.items);}))throw new Error('月度汇总返回范围不完整，请重新读取。');
      return {rows:rows};
    }catch(error){return {rows:[],error:error.message || '月度汇总读取失败，请重新读取。'};}
  }
  async function readMeetingDrafts(selection,planMonth,signal){
    try{
      var rows=await request('/api/monthly-plans/meeting-drafts',{project_ids:selection.projectIds,line:selection.line,month:planMonth},signal);
      if(!Array.isArray(rows) || rows.some(function(row){return row?.plan_month!==planMonth+'-01' || !Array.isArray(row.items);}))
        throw new Error('待确认计划返回范围不完整。');
      return {rows:rows};
    }catch(error){return {rows:[],error:error.message || '待确认计划读取失败。'};}
  }
  async function readHongfang(selection,signal){
    if(!selection.projectIds.includes('hf') || !['all','nodes','monthly'].includes(selection.section))return null;
    var windows=global.PlanningWindows,monthly=selection.section==='monthly';
    var range=monthly?windows.windowFor(months(selection).summary+'-01','month'):null;
    var week=monthly?windows.monday(range.end):windows.periodStart(selection.period);
    try{
      var feedback=await request('/api/milestone-feedback/list',{project_id:'hf',week:week,line:selection.line,view:'management'},signal);
      if(feedback?.week!==week || feedback.line!==selection.line || !Array.isArray(feedback.statuses)
        || !Array.isArray(feedback.rows) || monthly && !Array.isArray(feedback.recent))throw new Error('节点反馈返回的周期或专业不完整。');
      return feedback;
    }catch(error){return {error:error.message || '节点反馈读取失败，请重新读取。'};}
  }
  function select(table,pid,columns,signal){return request('/api/db',{table:table,operation:'select',columns:columns,filters:[{column:'project_id',value:pid}],limit:5000},signal);}
  function selectedPlans(plans,projectIds){
    return (plans || []).filter(function(plan){
      return projectIds.includes(plan.project_id) && (!plan.report_scope_id
        || Array.isArray(plan.scope_project_ids) && plan.scope_project_ids.includes(plan.project_id)
          && plan.scope_project_ids.every(function(pid){return projectIds.includes(pid);}));
    });
  }
  async function authorize(uid,selection,signal,operatorRequired){
    var data=await request('/api/auth/session',undefined,signal),user=data && data.session && data.session.user;
    if(!user || user.id!==uid || user.must_change_password)throw new Error('登录身份已变化，请从管理员窗口重新开启投影。');
    var profiles=await request('/api/db',{table:'profiles',operation:'select',columns:'user_id,name,role,status',filters:[{column:'user_id',value:uid}]},signal);
    if(!profiles[0] || profiles[0].status!=='approved' || !['ops','president','pzo'].includes(profiles[0].role))throw new Error('当前身份无权使用会议投影。');
    var operator=profiles[0].role==='ops';
    if(operatorRequired && !operator)throw new Error('管理员权限已变化，待确认计划已收起。');
    var found=await Promise.all(selection.projectIds.map(function(pid){return request('/api/db',{table:'projects',operation:'select',columns:'id,name,project_type,display_group,baseline_plan_enabled',filters:[{column:'id',value:pid}]},signal);}));
    var projects=found.map(function(rows){return rows[0];});
    if(projects.some(function(project){return !project || (project.project_type==='com'?'com':'res')!==selection.type;}))throw new Error('项目读取权限或类型已变化，请重新选择。');
    return {projects:projects,operator:operator};
  }
  async function read(uid,value,signal){
    var selection=target(value),access=await authorize(uid,selection,signal),projects=access.projects;
    if(selection.kind==='arrangement'){
      var tasks=await request('/api/reporter-tasks/list',{project_id:projects[0].id,id:selection.taskId},signal),task=tasks.filter(function(row){return row.id===selection.taskId;})[0];
      if(!task || task.project_id!==projects[0].id || task.meeting_kind!=='requirement')throw new Error('该工作安排已不可读取，请核对保存结果。');
      global.ZHRichText.attach(task);await authorize(uid,selection,signal);
      return {target:selection,projects:projects,task:task,readAt:new Date().toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})};
    }
    var selectedMonths=months(selection),monthly=selection.section==='monthly',week=global.PlanningWindows.periodStart(selection.period);
    var summaryRead=['monthly','all','summaries'].includes(selection.section)?readSummaries(selectedMonths.summary,signal):{rows:[]};
    var draftsRead=monthly && access.operator?readMeetingDrafts(selection,selectedMonths.plan,signal):{rows:[]};
    var hongfangRead=projects.some(function(project){return project.id==='hf' && project.baseline_plan_enabled!==false;})
      ?readHongfang(selection,signal):null;
    var bundles=await Promise.all(projects.map(async function(project){
      var values=await Promise.all([
        select('reports',project.id,'id,project_id,period,scope_week,line,author_id,author_name,submitted_at,updated_at,biz,coord_items,coord,change_text,dev_text,projection,impact,speed_items,effect_items,next_items,rich_text,report_scope_id,scope_project_ids',signal),
        project.baseline_plan_enabled===false?[]:select('milestones',project.id,'id,project_id,name,plan_date,forecast_date,is_key,discipline,biz_line,done,sort_order,rich_text'+(project.id==='hf'?',level,owner_name':''),signal),
        select('project_drawings',project.id,'id,project_id,kind,name,path,url',signal),
        request('/api/monthly-plans/list',{project_id:project.id},signal),
        selection.type==='res' && selection.line?request('/api/project-people/list',{project_id:project.id},signal):[]
      ]);
      if(values.some(function(rows){return rows.length>=5000;}))throw new Error('记录较多，请按项目缩小投影范围后重试。');
      return {reports:values[0],nodes:values[1],drawings:values[2],plans:values[3],people:values[4]};
    }));
    var known=projects.map(function(project){return project.id;}),reports=bundles.flatMap(function(b){return b.reports;}).filter(function(report){
      return report.submitted_at && (selection.type==='res' || !selection.line || report.line===selection.line)
        && (reportWeek(report)===week || monthly && [selectedMonths.summary,selectedMonths.plan].includes(reportMonth(report)))
        && (!report.report_scope_id || Array.isArray(report.scope_project_ids) && report.scope_project_ids.includes(report.project_id)
          && report.scope_project_ids.every(function(pid){return known.includes(pid);}));
    });
    var plans=selectedPlans(bundles.flatMap(function(bundle){return bundle.plans;}),known);
    reports.forEach(function(report){global.ZHRichText.attach(report);});
    if(selection.type==='res' && selection.line){
      if(!global.MonthlyPlans)throw new Error('专业展示组件读取失败，请重新打开投影。');
      reports=global.MonthlyPlans.residentialReports(reports,selection.line,bundles.flatMap(function(bundle){return bundle.people;}),plans);
    }
    var monthlyReports=monthly?reports.filter(function(report){return [selectedMonths.summary,selectedMonths.plan].includes(reportMonth(report));}):[];
    reports=reports.filter(function(report){return reportWeek(report)===week;});
    var attachments=[],attachmentError='';
    await Promise.all((monthly?monthlyReports:reports).filter(function(report){return report.biz && Array.isArray(report.biz.attachments) && report.biz.attachments.length;}).map(async function(report){
      try{
        var files=await request('/api/report-attachments/list',{project_id:report.project_id,period:report.period,line:report.line,...(report.report_scope_id?{report_scope_id:report.report_scope_id}:{})},signal);
        files.filter(function(file){return report.biz.attachments.includes(file.id);}).forEach(function(file){if(!attachments.some(function(old){return old.id===file.id;}))attachments.push(file);});
      }catch(error){
        if(!monthly || error.name==='AbortError')throw error;
        attachmentError='部分月内周报附件暂时无法读取，请刷新大屏。';
      }
    }));
    var summaries=await summaryRead,hongfangFeedback=await hongfangRead,drafts=await draftsRead;
    var operatorRequired=drafts.rows.length>0;
    await authorize(uid,selection,signal,operatorRequired);
    return {target:selection,projects:projects,reports:reports,plans:plans,monthlyReports:monthlyReports,
      monthlySummaries:summaries.rows,monthlySummaryError:summaries.error || '',meetingDrafts:drafts.rows,meetingDraftError:drafts.error || '',
      operatorRequired:operatorRequired,hongfangFeedback:hongfangFeedback,nodes:bundles.flatMap(function(b){return b.nodes;}),drawings:bundles.flatMap(function(b){return b.drawings;}),attachments:attachments,attachmentError:attachmentError,readAt:new Date().toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})};
  }
  function rich(row,key,fallback){return global.ZHRichText.field(row,key,fallback || '');}
  function projectName(model,pid){var project=model.projects.find(function(p){return p.id===pid;});return project?project.name:pid;}
  function table(labels,rows,source,items,className,embedded){
    if(!rows.length)return '<p class="meeting-empty">所选范围暂无记录。</p>';
    var summaries=items && global.MonthlySummaries,spans=summaries?summaries.moduleRowSpans(rows.map(function(row){return row[0];})):[];
    var classes=[source?(embedded?'monthly-summary-table overview-plan-table':'meeting-plan-table'):'',className].filter(Boolean).join(' ');
    var columns=className==='meeting-month-plan-table'?'<colgroup><col><col><col></colgroup>'
      :summaries?summaries.contentColumns(items,{balanceProgress:true}):'';
    return '<div class="'+(embedded?'tablewrap meeting-table-scroll monthly-summary-group':'meeting-table-scroll')+'"><table'+(classes?' class="'+esc(classes)+'"':'')+'>'
      +(source?'<caption>'+source+'</caption>':'')+columns+'<thead><tr>'+labels.map(function(label){return '<th scope="col">'+esc(label)+'</th>';}).join('')
      +'</tr></thead><tbody>'+rows.map(function(row,index){return '<tr>'+row.map(function(cell,i){
        var span=i===0?spans[index]:undefined;
        return span===0?'':'<td data-label="'+esc(labels[i])+'"'+(span>1?' rowspan="'+span+'"':'')+'>'+cell+'</td>';
      }).join('')+'</tr>';}).join('')+'</tbody></table></div>';
  }
  function followupOrigin(row){
    var key=String(row.source_key || '').split(':'), label='';
    if(row.source_type==='coord' && key[0]==='coord'){
      if(key.length===3)label='独立协调';
      else if(key.length===5){
        if(key[3]==='coord')label='周报协调';
        if(key[3]==='handover')label='周报移交';
      }
    }
    if(row.source_type==='meeting')label=String(row.title || '').trim() || '会议记录';
    if(row.source_type==='leader')label='领导安排';
    var details=[label,String(row.source_period || '').trim()].filter(Boolean);
    return esc(String(row.source_author || '').trim() || '未记录提出人')
      +(details.length?'<small>'+esc(details.join(' · '))+'</small>':'');
  }
  function projectionWindow(model,projectId,week) {
    return global.PlanningWindows.rollingReportWindow(week,(model.reports || []).filter(function(report){
      return (report.project_id===projectId || report.scope_project_ids?.includes(projectId))
        && (!model.target.line || report.line===model.target.line || model.target.type==='res');
    }));
  }
  function hongfangNodes(model,range,reference,summaryMonth){
    var selection=model.target;
    if(!model.projects.some(function(project){return project.id==='hf' && project.baseline_plan_enabled!==false;})
      || !['all','nodes','monthly'].includes(selection.section))return '';
    var windows=global.PlanningWindows,feedback=model.hongfangFeedback,today=windows.todayShanghai(),monthly=selection.section==='monthly';
    var feedbackRange=monthly?windows.windowFor(summaryMonth+'-01','month'):null;
    var groups=windows.hongfangMilestones(model.nodes,feedback?.statuses,selection.line,range);
    var feedbackByNode=new Map(),seen=new Set();
    var candidates=(feedback?.rows || []).concat(monthly?feedback?.recent || []:[]);
    for(var row of candidates){
      if(monthly && (row.week<windows.monday(feedbackRange.start) || row.week>windows.monday(feedbackRange.end)))continue;
      var id=String(row.milestone_id);
      var author=JSON.stringify([id,row.author_id]);
      if(seen.has(author))continue;
      seen.add(author);
      if(!feedbackByNode.has(id))feedbackByNode.set(id,[]);
      feedbackByNode.get(id).push(row);
    }
    function renderGroup(key,title,entries){
      function feedbackHtml(rows,field){
        if(!rows.length)return '<span class="muted">未填报</span>';
        return rows.map(function(row){return '<p>'+esc(row.author_name || '填报人')+(monthly?' · '+esc(row.week):'')+'：'+(row[field]?esc(row[field]).replace(/\n/g,'<br>'):'—')+'</p>';}).join('');
      }
      var rendered=entries.map(function(entry){
        var node=entry.node,status=entry.status,rows=feedbackByNode.get(String(node.id)) || [];
        var extra=[node.level,node.owner_name].filter(Boolean).join(' · ');
        return [esc(node.biz_line || '未分配'),rich(node,'name')+(extra?'<small>'+esc(extra)+'</small>':''),esc(entry.plan),
          esc(node.forecast_date || '未设置'),esc(windows.hongfangStateText(status,today))
            +(status?.extension_approved?'<small>执行期限 '+esc(status.effective_due)+'</small>':''),feedbackHtml(rows,'progress'),feedbackHtml(rows,'blocker')];
      });
      return '<div data-hf-projection-group="'+key+'"><h4>'+title+'（'+entries.length+'）</h4>'
        +table(['专业','基准节点','计划完成日','预计完成日','执行状态',monthly?'最新进展':'当周进展',monthly?'最新卡点':'当周卡点'],rendered)+'</div>';
    }
    return '<div data-hf-projection><h3>'+esc(projectName(model,'hf'))+'</h3><p class="muted">计划日期 '+esc(range.start+' 至 '+range.end)
      +(monthly?' · 月内最新反馈':' · 反馈周 '+esc(reference+' 至 '+windows.addDays(reference,6)))+'</p>'
      +(feedback?.error?'<p class="meeting-data-issue" role="alert">节点状态与反馈读取失败：'+esc(feedback.error)+'</p>':'')
      +(groups.missingDate?'<p class="muted">另有 '+groups.missingDate+' 项缺有效计划日期。</p>':'')
      +renderGroup('due','计划节点',groups.due)+renderGroup('carry','往期未闭环',groups.carry)+'</div>';
  }
  function section(key,title,content,selection){return selection && selection.section!=='all' && selection.section!==key?'':'<section class="meeting-section" data-projection-section="'+key+'"><h2>'+esc(title)+'</h2>'+content+'</section>';}
  function fileLink(id,name){return '<a href="/api/report-attachments/'+id+'" target="_blank" rel="noopener noreferrer">'+esc(name)+'</a>';}
  function monthGroup(row,line){
    return JSON.stringify([row.project_id,row.report_scope_id || '',line || row.line || '综合',row.owner_id || row.confirmed_by || row.author_id || '']);
  }
  function actualProject(model,record,item){
    var ids=record.report_scope_id?record.scope_project_ids:[record.project_id];
    if(item.project_id && !ids.includes(item.project_id))return '';
    return item.project_id?projectName(model,item.project_id):record.report_scope_id?ids.map(function(id){return projectName(model,id);}).join('、'):projectName(model,record.project_id);
  }
  function monthPlanTables(model,plans,label,draft,asSummary,embedded){
    return plans.map(function(plan){
      var groups=new Map();
      (plan.items || []).forEach(function(item,index){
        var project=actualProject(model,plan,item);
        if(!project || !String(item.name || '').trim())return;
        var actualId=item.project_id || '';
        if(!groups.has(actualId))groups.set(actualId,{project:project,rows:[],items:[]});
        var group=groups.get(actualId),format=function(key){return draft?rich(item,key):rich(plan,'items.'+index+'.'+key,item[key]);};
        group.items.push(item);
        var row=[format('mod'),format('name'),esc(item.due || '未设置')];
        if(asSummary)row.push('暂无已提交周报反馈');
        group.rows.push(row);
      });
      return Array.from(groups.values(),function(group){
        var owner=plan.owner_name || plan.confirmed_name || '未记录提报人';
        var caption=esc(group.project)+'<small>'+esc([owner,plan.line || '综合',label].join(' · '))+'</small>';
        var labels=['模块','事项',embedded?'计划完成时间':'完成时间'];
        if(asSummary)labels.push('月内进展');
        return table(labels,group.rows,caption,group.items,asSummary?'':'meeting-month-plan-table',embedded);
      }).join('');
    }).join('');
  }
  function monthReportTables(model,summaries,plans,summaryMonth,embedded){
    var groups=new Map(),covered=new Set(summaries.filter(function(row){return row.items.length;}).map(function(row){return monthGroup(row);}));
    var byId=new Map(plans.map(function(plan){return [plan.id,plan];}));
    var reports=reportsInMonth(model,summaryMonth);
    reports.forEach(function(report){
      var biz=report.biz || {};
      var items=Array.isArray(biz.items)?biz.items.filter(function(item){return item && String(item.name || '').trim();}):[];
      if(!items.length && report.change_text)items=[{name:report.change_text,prog:report.dev_text,legacy:true}];
      items.forEach(function(item,index){
        var refs=biz.monthly_plan_ids || [],linkedId=item.monthly_plan_id || biz.monthly_plan_id;
        var linked=linkedId && (linkedId===biz.monthly_plan_id || Array.isArray(refs) && refs.includes(linkedId)) && byId.get(linkedId);
        var linkedHere=linked && linked.project_id===report.project_id && (linked.report_scope_id || '')===(report.report_scope_id || '');
        var line=(linkedHere?linked.line:'') || item.discipline || report.line || '综合',project=actualProject(model,report,item);
        var key=monthGroup(report,line);
        if(!project || covered.has(key))return;
        if(!groups.has(key))groups.set(key,{line:line,owner:report.author_name || '未记录提报人',items:new Map()});
        var group=groups.get(key),identity=JSON.stringify([item.project_id || report.project_id,linkedId || '',
          item.source_id || 'report:'+report.id+':'+index]);
        var existing=group.items.get(identity),hasFeedback=String(item.prog || item.blocker || '').trim();
        if(existing && (existing.hasFeedback || !hasFeedback))return;
        group.items.set(identity,{project:project,item:item,hasFeedback:hasFeedback,week:reportWeek(report),
          name:item.legacy?rich(report,'change_text'):rich(item,'name'),progress:item.legacy?rich(report,'dev_text','未反馈'):rich(item,'prog','未反馈')});
      });
    });
    var tables=Array.from(groups,function(entry){
      var details=entry[1],byProject=new Map();
      details.items.forEach(function(row){
        var item=row.item,actualId=item.project_id || '';
        if(!byProject.has(actualId))byProject.set(actualId,{project:row.project,rows:[],items:[]});
        var group=byProject.get(actualId);
        group.items.push({mod:item.mod,name:item.name,due:item.due,progress:item.prog,blocker:item.blocker});
        group.rows.push([rich(item,'mod'),row.name,esc(item.due || '未设置'),row.progress
          +(item.blocker?'<p>卡点：'+rich(item,'blocker')+'</p>':'')
          +(embedded && item.actual_completion_date?'<p>实际完成时间：'+esc(item.actual_completion_date)+'</p>':'')
          +(row.week?'<small>报告周 '+esc(row.week)+' 起</small>':'')]);
      });
      return Array.from(byProject.values(),function(group){
        var caption=esc(group.project)+'<small>'+esc([details.owner,details.line,'月内已提交周报'].join(' · '))+'</small>';
        return table(['模块','事项',embedded?'计划完成时间':'完成时间','最近周报反馈'],group.rows,caption,group.items,'',embedded);
      }).join('');
    }).join('');
    return tables+monthPlanTables(model,plans.filter(function(plan){
      var key=monthGroup(plan);
      return plan.plan_month?.slice(0,7)===summaryMonth && (!model.target.line || plan.line===model.target.line)
        && !covered.has(key) && !groups.has(key);
    }),'本月已确认事项',false,true,embedded);
  }
  function historicalSummaryHtml(options) {
    var projectIds=options.projects.map(function(project){return project.id;});
    var plans=selectedPlans(options.plans || [],projectIds);
    var reports=selectedPlans(options.reports || [],projectIds).filter(function(report){
      return report.submitted_at && (!options.commercial || !options.line || report.line===options.line);
    });
    if(!options.commercial && options.line && global.MonthlyPlans) {
      reports=global.MonthlyPlans.residentialReports(reports,options.line,options.people,plans);
    }
    var model={projects:options.projects,reports:reports,target:{line:options.line || ''}};
    return monthReportTables(model,options.summaries || [],plans,options.month,true);
  }
  function newestReportFirst(a,b){
    return reportWeek(b).localeCompare(reportWeek(a)) || Date.parse(b.updated_at || b.submitted_at)-Date.parse(a.updated_at || a.submitted_at)
      || String(b.id || '').localeCompare(String(a.id || ''),undefined,{numeric:true});
  }
  function reportsInMonth(model,month){
    return (model.monthlyReports || model.reports || []).filter(function(report){return reportMonth(report)===month;}).sort(newestReportFirst);
  }
  function followupTable(rows){
    return table(['项目／承办人','类别','提出人／来源','事项','完成时间','反馈'],rows,null,null,'meeting-followup-table');
  }
  function html(model){
    var selection=model.target,groupNames=[...new Set(model.projects.map(function(project){return String(project.display_group || '').trim();}))];
    var title=selection.kind!=='arrangement' && groupNames.length===1 && groupNames[0]?groupNames[0]:model.projects.map(function(project){return project.name;}).join('、');
    var planReports=model.reports || [],selectedStart=global.PlanningWindows.periodStart(selection.period),selectedMonths=months(selection),monthly=selection.section==='monthly';
    if(!monthly && !model.task && model.plans && model.plans.length){
      if(!global.MonthlyPlans)throw new Error('月计划展示组件读取失败，请重新打开投影。');
      var available=selectedPlans(model.plans,selection.projectIds),common={projectIds:selection.projectIds,line:selection.line,month:selectedStart.slice(0,7),
        includeUnsubmitted:selectedStart===global.PlanningWindows.periodStart(global.PlanningWindows.todayShanghai())};
      planReports=global.MonthlyPlans.projectReports(Object.assign({},common,{plans:available.filter(function(plan){return !plan.report_scope_id;}),reports:planReports}));
      var scopeIds=[...new Set(available.map(function(plan){return plan.report_scope_id;}).filter(Boolean))],seen=new Set();
      scopeIds.forEach(function(scopeId){
        var rows=global.MonthlyPlans.projectReports(Object.assign({},common,{scope_id:scopeId,
          plans:available.filter(function(plan){return plan.report_scope_id===scopeId;}),reports:(model.reports || []).filter(function(report){return report.report_scope_id===scopeId;})}));
        rows.filter(function(report){return report._monthly_preview;}).forEach(function(report){
          var key=scopeId+':'+(report.biz && report.biz.monthly_plan_id);
          if(!seen.has(key)){seen.add(key);planReports.push(report);}
        });
      });
    }
    var pendingPlans=planReports.filter(function(report){return report._monthly_preview;}).length;
    var summaryRows=global.MonthlySummaries?global.MonthlySummaries.select(model.monthlySummaries || [],{projectIds:selection.projectIds,month:selectedMonths.summary,line:selection.line}):[];
    var heading=selection.kind==='arrangement'?'已保存工作安排'
      :monthly?(selection.type==='com'?'月度会':'月度计划会')
      :selection.type==='com'?'周例会'
      :summaryRows.length?(model.reports.length?'周报与月度汇总':'月度完成情况')
      :pendingPlans?(model.reports.length?'周报与月计划':'已确认月计划'):'已提交周报';
    var periodLabel=monthly?monthLabel(selectedMonths.summary)+'总结 · '+monthLabel(selectedMonths.plan)+'计划':selection.period;
    if(!monthly && selection.type==='com')periodLabel=monthLabel(selectedMonths.summary)+' · '+periodLabel;
    var head='<header class="meeting-topic"><span class="meeting-eyebrow">'+esc(heading)+'</span><h1>'+esc(title)+'</h1><p>'+(model.task?'保存时间：'+esc(model.task.updated_at?new Date(model.task.updated_at).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'}):'未记录'):esc(periodLabel)+(selection.line?' · '+esc(selection.line==='__unassigned__'?'未归专业':selection.line):''))+'</p></header>';
    if(model.task){var task=model.task;return head+'<section class="meeting-section meeting-arrangement"><h2>'+esc(task.title || '领导工作安排')+'</h2><div class="meeting-arrangement-body">'+rich(task,'what')+'</div><dl><dt>提出领导</dt><dd>'+esc(task.proposer_name || '未记录')+'</dd><dt>责任人</dt><dd>'+esc(task.owner_name || '未记录')+'</dd><dt>完成时间</dt><dd>'+esc(task.due || '未设置')+'</dd></dl><p class="meeting-saved">已保存到系统，按原待办流程办理</p></section>';}
    var nodes=[];
    var baselineProjects=model.projects.filter(function(project){return project.baseline_plan_enabled!==false;});
    baselineProjects.filter(function(project){return project.id!=='hf';}).forEach(function(project){
      var range=projectionWindow(model,project.id,selectedStart);
      global.PlanningWindows.scopedMilestones(model.nodes,{projectId:project.id,commercial:selection.type==='com',bizLine:selection.line,discipline:selection.line,allScopes:!selection.line,keyOnly:false,includeUnassigned:!selection.line || selection.line==='__unassigned__',window:range}).forEach(function(node){
      nodes.push([esc(project.name)+'<small>'+esc(node.biz_line || node.discipline || '未分配')+'</small><small>'+esc(range.start+' 至 '+range.end)+'</small>',rich(node,'name'),esc(node.plan_date || '未设置'),esc(node.forecast_date || node.plan_date || '未设置')]);
    });});
    var hongfang=hongfangNodes(model,projectionWindow(model,'hf',selectedStart),selectedStart,selectedMonths.summary);
    var plans=[],coords=[],followups=[],legacy=[],issues=[];
    var monthDetails=new Map();
    if(monthly)[selectedMonths.summary,selectedMonths.plan].forEach(function(month){
      monthDetails.set(month,{followups:[],handover:[],legacy:[]});
    });
    var seenFollowups=new Set(),detailReports=monthly
      ?reportsInMonth(model,selectedMonths.plan).concat(reportsInMonth(model,selectedMonths.summary))
      :planReports;
    if(monthly && selection.type==='res')detailReports=detailReports.concat(planReports.filter(function(report){
      return !monthDetails.has(reportMonth(report));
    }));
    if(monthly)detailReports.sort(newestReportFirst);
    detailReports.forEach(function(report){
      var sourceMonth=monthly?reportMonth(report):'';
      function detailMonth(...dates){
        var date=dates.find(function(value){return global.PlanningWindows.addDays(value,0);});
        return date?date.slice(0,7):sourceMonth;
      }
      function allowedRow(row){
        var projects=report.report_scope_id?report.scope_project_ids || []:[report.project_id];
        return row && (!row.project_id || projects.includes(row.project_id) && selection.projectIds.includes(row.project_id));
      }
      function sourceFor(row,ownerName){
        var line=report.line || '综合',refs=Array.isArray(report.biz && report.biz.monthly_plan_ids)?report.biz.monthly_plan_ids:[];
        var plan=row && row.monthly_plan_id && refs.includes(row.monthly_plan_id) && (model.plans || []).find(function(entry){
          return entry.id===row.monthly_plan_id && entry.report_scope_id===report.report_scope_id;
        });
        if(plan)line=plan.line;
        var context=[ownerName || report.author_name || '未记录填报人',line];
        if(monthly && reportWeek(report))context.push('报告周 '+reportWeek(report)+' 起');
        return esc(row && row.project_id?projectName(model,row.project_id):report.report_scope_id?'统一范围 · 未明确子项目':projectName(model,report.project_id))+'<small>'+esc(context.join(' · '))+'</small>';
      }
      var source=sourceFor(null),biz=report.biz || {};
      ['items','handover','followups'].forEach(function(key){if(Object.hasOwn(biz,key) && !Array.isArray(biz[key]))issues.push('部分已保存事项格式异常，请在原报告核对。');});
      var planGroups=[];
      (!monthly && Array.isArray(biz.items)?biz.items:[]).forEach(function(row){
        var source=sourceFor(row)+(report._monthly_preview?'<small>已确认月计划 · 本周尚未提交</small>':''),group=planGroups[planGroups.length-1];
        var projectId=row.project_id || (report.report_scope_id?'':report.project_id);
        if(!group || group.source!==source || group.projectId!==projectId){group={source:source,projectId:projectId,rows:[],items:[]};planGroups.push(group);}
        group.items.push({mod:row.mod,name:row.name,due:row.due,progress:row.prog,blocker:row.blocker});
        group.rows.push([rich(row,'mod'),rich(row,'name'),esc(row.due || '未设置'),rich(row,'prog','未填写')+(row.blocker?'<p>遇到卡点：'+rich(row,'blocker')+'</p>':'')+(global.MonthlySummaries?global.MonthlySummaries.attentionHtml(row,{referenceDate:selectedStart}):'')]);
      });
      planGroups.forEach(function(group){plans.push(table(['模块','事项','完成时间','当周进展'],group.rows,group.source,group.items));});
      (Array.isArray(biz.followups)?biz.followups:[]).forEach(function(row){
        if(!allowedRow(row))return;
        if(monthly && row.source_key){
          var key=JSON.stringify([row.project_id || report.project_id,row.source_key,row.owner_id || row.owner_name || report.author_id]);
          if(seenFollowups.has(key))return;
          seenFollowups.add(key);
        }
        var month=monthly?detailMonth(row.effective_due,row.due):'';
        if(monthly && !monthDetails.has(month))return;
        var category={leader:'领导安排事项',meeting:'会议要求事项',coord:'他人协调事项'}[row.source_type] || '待办事项';
        var due=esc(row.due || '未设置')+(row.effective_due && row.effective_due!==row.due?'<small>执行期限 '+esc(row.effective_due)+'</small>':'');
        var status={open:'待处理',in_progress:'推进中',completed:'本人反馈完成（以审核为准）'}[row.status] || '未记录状态';
        (monthly?monthDetails.get(month).followups:followups).push([sourceFor(row,biz.weekly_collaboration && row.owner_name),esc(category),followupOrigin(row),rich(row,'what'),due,rich(row,'progress','未填写')+'<small>'+esc(status)+'</small>']);
      });
      var sourceDetail=monthDetails.get(sourceMonth);
      if(monthly && !sourceDetail)return;
      if(!monthly){
        var coordination=Array.isArray(report.coord_items)?report.coord_items:[];
        coordination.filter(allowedRow).forEach(function(row){
          coords.push([sourceFor(row),esc(row.who || '未指定'),rich(row,'what'),esc(row.by || '未设置')]);
        });
        if(!coordination.length && report.coord && report.coord!=='无'){
          coords.push([source,'未指定',rich(report,'coord'),'未设置']);
        }
      }
      (Array.isArray(biz.handover)?biz.handover:[]).filter(allowedRow).forEach(function(row){
        var rows=monthly?monthDetails.get(detailMonth(row.due))?.handover:coords;
        rows?.push([sourceFor(row),(monthly?'':'移交给 ')+esc(row.to || '未指定'),rich(row,'what'),esc(row.due || '未设置')]);
      });
      var extra=['change_text','dev_text','projection','impact'].filter(function(key){return report[key];}).map(function(key){return '<p><b>'+esc({change_text:'本周实质变化',dev_text:'风险说明',projection:'影响与对策',impact:'影响'}[key])+'：</b>'+rich(report,key)+'</p>';}).join('');
      [['speed_items','提速对策','gain'],['effect_items','效果保障','target']].forEach(function(spec){var items=report[spec[0]];if(Array.isArray(items) && items.length)extra+='<h3>'+spec[1]+'</h3>'+items.map(function(row){return '<p>'+rich(row,'act')+' · '+rich(row,spec[2])+'</p>';}).join('');});
      if(Array.isArray(report.next_items) && report.next_items.length)extra+='<h3>下周必须完成</h3>'+report.next_items.map(function(text,index){return '<p>'+rich(report,'next_items.'+index,text)+'</p>';}).join('');
      if(extra)(monthly?sourceDetail.legacy:legacy).push('<details class="meeting-legacy"'+(monthly?' open':'')+'><summary>补充记录 · '+source+'</summary>'+extra+'</details>');
    });
    var media=model.drawings.filter(function(d){return String(d.kind || '').startsWith('项目总图');}).map(function(d){
      var crop=/^\/api\/scheme-previews\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/[a-f0-9]{64}\.webp$/.exec(d.url || '');
      var url=crop?(crop[1]===String(d.project_id)?d.url:''):/^https?:\/\//i.test(d.url || '')?d.url:/^drawings\/[A-Za-z0-9_./-]+$/.test(d.path || '') && !d.path.split('/').includes('..')?'/api/files/'+d.path:'';
      if(!url)return '';
      return '<figure><figcaption>'+esc(projectName(model,d.project_id)+' · '+(d.name || '项目总图'))+'</figcaption>'
        +(/\.(?:png|jpe?g|gif|webp|avif)(?:[?#]|$)/i.test(url)?'<img src="'+esc(url)+'" alt="'+esc(d.name || '项目总图')+'">':'<a target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">打开总图资料</a>')+'</figure>';
    }).join('')+model.attachments.map(function(file){if(!/^[a-f0-9-]{36}$/i.test(file.id))return '';return '<figure><figcaption>'+fileLink(file.id,file.name || '报告附件')+'</figcaption>'+(file.inline && /^image\//.test(file.mime || '')?'<img src="/api/report-attachments/'+file.id+'" alt="'+esc(file.name)+'" loading="lazy">':'')+'</figure>';}).join('');
    var summaryContent=model.monthlySummaryError?'<p class="meeting-data-issue" role="alert">月度汇总读取失败：'+esc(model.monthlySummaryError)+'</p>'
      : monthly && !summaryRows.length?'':global.MonthlySummaries?global.MonthlySummaries.html(model.monthlySummaries || [],{projectIds:selection.projectIds,projects:model.projects,month:selectedMonths.summary,line:selection.line,projection:true,referenceDate:selectedMonths.plan+'-01'})
      : (model.monthlySummaries || []).length?'<p class="meeting-data-issue" role="alert">月度汇总组件读取失败，请重新打开投影。</p>':'';
    if(monthly){
      var scopedPlans=selectedPlans(model.plans,selection.projectIds),planIds=new Set();
      scopedPlans=scopedPlans.filter(function(plan){
        if(planIds.has(plan.id))return false;
        planIds.add(plan.id);return true;
      });
      var shownPlans=scopedPlans.filter(function(plan){return !selection.line || plan.line===selection.line;});
      var confirmed=shownPlans.filter(function(plan){return plan.plan_month?.slice(0,7)===selectedMonths.plan;});
      var confirmedGroups=new Set(confirmed.map(function(plan){return monthGroup(plan);}));
      var drafts=selectedPlans(model.meetingDrafts,selection.projectIds).filter(function(row){
        return row.plan_month?.slice(0,7)===selectedMonths.plan && (!selection.line || row.line===selection.line) && !confirmedGroups.has(monthGroup(row));
      });
      var monthReport=monthReportTables(model,summaryRows,scopedPlans,selectedMonths.summary);
      var monthlyPlans=monthPlanTables(model,confirmed,'月计划',false,false)+monthPlanTables(model,drafts,'协同稿',true,false);
      var draftError=model.meetingDraftError?'<p class="meeting-data-issue" role="alert">协同稿读取失败：'+esc(model.meetingDraftError)+'</p>':'';
      var monthGroups=[
        ['monthly-summary',selectedMonths.summary,'工作汇报','工作总结 · 事项汇报',summaryContent+monthReport || '<p class="meeting-empty">所选月份和专业暂无月度汇总、已提交周报或已确认事项。</p>'],
        ['monthly-plans',selectedMonths.plan,'工作计划','工作计划',draftError+(monthlyPlans || '<p class="meeting-empty">所选项目和专业暂无工作计划。</p>')]
      ];
      var mediaContent=media+(model.attachmentError?'<p class="meeting-data-issue" role="alert">'+esc(model.attachmentError)+'</p>':'');
      var nav=monthGroups.map(function(group){
        return '<button type="button" data-meeting-jump="'+group[0]+'">'+esc(monthLabel(group[1])+group[2])+'</button>';
      }).join('')+(mediaContent?'<button type="button" data-meeting-jump="media">项目总图与附件</button>':'');
      return head+'<nav class="meeting-month-nav" aria-label="月度会议内容">'+nav+'</nav><div class="meeting-month-stack">'
        +(hongfang?section('monthly-nodes','一、项目全景计划滚动节点计划',hongfang):'')
        +monthGroups.map(function([key,month,,title,content]){
          var detail=monthDetails.get(month),label=monthLabel(month);
          var other=(detail.handover.length?'<h3>工作面移交</h3>'+table(['来源','接收人','移交内容','完成时间'],detail.handover,null,null,'meeting-coordinate-table'):'')+detail.legacy.join('');
          return '<div class="meeting-month-group" data-meeting-month="'+month+'">'
            +section(key,label+title,content)
            +(detail.followups.length?section('followups',label+'待处理事项清单',followupTable(detail.followups)):'')
            +(other?section('other',label+'其他事项',other):'')+'</div>';
        }).join('')+(mediaContent?section('media','项目总图与附件',mediaContent):'')+'</div>';
    }
    var hasSummaries=model.monthlySummaryError || summaryRows.length;
    var body=(baselineProjects.length && (nodes.length || hongfang || selection.section!=='all')?section('nodes','一、项目全景计划滚动节点计划',(nodes.length || !hongfang?table(['实际项目／专业','节点','原计划完成日','预计完成日'],nodes):'')+hongfang,selection):'')
      +(plans.length || selection.section!=='all'?section('plans',(baselineProjects.length?'二':'一')+'、当月计划',plans.join('') || '<p class="meeting-empty">所选范围暂无记录。</p>',selection):'')
      +(hasSummaries || selection.section==='summaries'?section('summaries','本月计划完成情况（月度汇总）',summaryContent,selection):'')
      +(coords.length || selection.section!=='all'?section('coord',(baselineProjects.length?'三':'二')+'、需要协调',table(['来源','协调对象','事项','最晚时间'],coords),selection):'')
      +(followups.length || legacy.length || selection.section!=='all'?section('followups',(baselineProjects.length?'四':'三')+'、待处理事项清单',(followups.length || !legacy.length?followupTable(followups):'')+legacy.join(''),selection):'')
      +(media || selection.section!=='all'?section('media','项目总图与附件',media || '<p class="meeting-empty">所选范围暂无总图或报告附件。</p>',selection):'');
    return head+(issues.length?'<p class="meeting-data-issue" role="alert">'+esc(issues[0])+'</p>':'')+(body || '<p class="meeting-empty">所选范围暂无可展示内容。</p>');
  }
  global.MeetingView={sections:sections,target:target,months:months,authorize:authorize,read:read,html:html,esc:esc,historicalSummaryHtml:historicalSummaryHtml};
})(window);
