(function (global) {
  'use strict';
  function mount(root,config,target,report,onChange) {
    const projects=report.scope_project_ids?.length ? report.scope_project_ids : [target.project_id || report.project_id];
    const existing=new Set(report.biz?.attachments || []);
    const selected=new Set(), rows=new Map(), controller=new AbortController();
    const files=global.ReportAttachments;
    let uploading=false, contacts;
    root.innerHTML='<details><summary>追加协调事项</summary><div data-additions-rows></div>'
      +'<button type="button" class="btn ghost sm" data-add-coordination>添加协调事项</button></details>'
      +'<details><summary>追加附件</summary><div data-additions-files></div>'
      +'<label class="btn ghost report-attachment-upload"><span>上传追加附件</span><input data-additions-upload type="file" multiple '
      +'accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.doc,.docx,.xls,.xlsx"></label></details>'
      +'<p data-additions-status role="status" class="muted"></p>';
    const list=root.querySelector('[data-additions-rows]'),library=root.querySelector('[data-additions-files]');
    const upload=root.querySelector('[data-additions-upload]'),message=root.querySelector('[data-additions-status]');
    function notify(){onChange?.();}
    function feedback(text){message.textContent=text;}
    function availablePeople(){
      if(!contacts){
        contacts=Promise.all(projects.map(id=>config.amendmentPeople(id,controller.signal))).then(groups=>
          groups[0].filter(person=>person.user_id!==report.author_id && groups.every(group=>group.some(p=>p.user_id===person.user_id))))
          .catch(error=>{contacts=null;throw error;});
      }
      return contacts;
    }
    function addCoordination(){
      const id=global.crypto.randomUUID(),field=document.createElement('fieldset');
      field.innerHTML='<legend>新增协调事项</legend><div class="f2"><label>项目<select data-project></select></label>'
        +'<div>'+global.App.coordinationPersonPicker('<select data-person aria-label="接收人" disabled><option value="">正在读取…</option></select>',true)+'</div></div>'
        +'<div>协调事项内容</div><div class="collaboration-editor" data-what></div>'
        +'<label>最晚日期<input type="date" data-by></label> <button type="button" class="btn ghost sm" data-remove>移除这条</button>';
      list.append(field);
      const project=field.querySelector('[data-project]'),person=field.querySelector('[data-person]'),by=field.querySelector('[data-by]');
      projects.forEach(pid=>project.add(new Option(config.amendmentProjectName(pid),pid)));
      const editor=new global.Quill(field.querySelector('[data-what]'),{formats:['bold','color'],modules:{toolbar:false}});
      editor.root.setAttribute('role','textbox');editor.root.setAttribute('aria-label','协调事项内容');
      let composing=false;
      const selection=global.ZHRichEditor.bindSelection(editor,()=>field.isConnected && !field.matches(':disabled'),()=>composing);
      editor.root.addEventListener('compositionstart',()=>{composing=true;selection.hide();});
      editor.root.addEventListener('compositionend',()=>{composing=false;});
      const row={project,person,by,editor,selection,isComposing:()=>composing};
      rows.set(id,row);
      field.querySelector('[data-remove]').onclick=()=>{selection.hide();rows.delete(id);field.remove();notify();};
      editor.on('text-change',notify);field.addEventListener('change',notify);
      availablePeople().then(people=>{
        if(!rows.has(id))return;
        person.replaceChildren(new Option(people.length?'请选择接收人':'当前项目范围内没有可选接收人',''));
        people.forEach(p=>{
          const option=new Option(p.name,p.user_id);
          option.dataset.personName=p.name;
          person.add(option);
        });
        person.disabled=!people.length;
        field.querySelector('.coord-person-search-button').disabled=!people.length;
      }).catch(error=>{if(rows.has(id)){person.replaceChildren(new Option('读取失败，请移除后重新添加',''));feedback(error.message);}});
      notify();
    }
    function drawFiles(){
      library.replaceChildren();
      for(const file of files.amendmentFiles(report)){
        if(existing.has(file.id))continue;
        const label=document.createElement('label'),input=document.createElement('input');
        input.type='checkbox';input.checked=selected.has(file.id);
        input.onchange=()=>{if(input.checked)selected.add(file.id);else selected.delete(file.id);notify();};
        label.append(input,document.createTextNode(file.name));library.append(label);
      }
    }
    function validateTotals(extra){
      const ids=new Set([...existing,...selected]);
      const current=files.amendmentFiles(report).filter(file=>ids.has(file.id)).reduce((sum,file)=>sum+file.size,0);
      if(ids.size+extra.length>20 || current+extra.reduce((sum,file)=>sum+file.size,0)>40*1024*1024)
        throw new Error('原附件和追加附件合计最多 20 件、40 MiB。');
    }
    upload.onchange=async()=>{
      const incoming=Array.from(upload.files);upload.value='';
      if(!incoming.length || uploading)return;
      uploading=true;upload.disabled=true;notify();
      try{
        validateTotals(incoming);
        for(const file of incoming){
          feedback('正在上传 '+file.name);
          const added=await files.uploadForAmendment(report,file,controller.signal);
          selected.add(added.id);drawFiles();
        }
        feedback('追加附件已选入，随本次修改提交。');
      }catch(error){if(!controller.signal.aborted)feedback(error.message);}
      finally{uploading=false;upload.disabled=false;if(!controller.signal.aborted)notify();}
    };
    root.querySelector('[data-add-coordination]').onclick=addCoordination;
    try{drawFiles();}catch(error){feedback(error.message);}
    return {
      dirty(){return Boolean(rows.size || selected.size || uploading);},
      values(){
        if(uploading)throw new Error('请等追加附件上传完成后再提交。');
        if(selected.size)validateTotals([]);
        const coordination=[];
        for(const [id,row] of rows){
          if(row.isComposing())throw new Error('请先确认正在输入的协调事项文字。');
          const model=global.ZHRichText,doc=model.normalize(row.editor.getContents(0,row.editor.getLength()-1));
          const what=model.text(doc).trim();
          if(!what || !row.person.value)throw new Error('请填写追加协调事项的内容和接收人，或移除空行。');
          const item={source_id:id,project_id:row.project.value,who_id:row.person.value,by:row.by.value,what};
          const formatted=model.fit(doc,what);
          if(formatted?.ops.some(op=>op.attributes))item.rich_text={v:1,fields:{what:formatted}};
          coordination.push(item);
        }
        return {coordination,attachment_ids:[...selected]};
      },
      destroy(){controller.abort();for(const row of rows.values())row.selection.hide();rows.clear();}
    };
  }
  global.WeeklyAmendmentAdditions={mount};
})(window);
