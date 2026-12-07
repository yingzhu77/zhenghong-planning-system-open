/* 项目归档和搜索共用同一授权目录。 */
(function (global) {
  'use strict';

  var cfg, identity, session, page, revision = 0;
  var mode, selectedGroup, result, summary, facets, error, loading, focusItem, visible;
  var search, filters;
  var groups = ['证照批文', '规划设计', '施工验收', '其他资料'];
  var batchSize = 12;
  var statusLabels = {
    available: '可查阅',
    missing_original: '原件未入档',
    pending_redaction: '待脱敏',
    ownership_pending: '归属待核'
  };

  function resetPage(project) {
    revision++;
    mode = 'browse';
    selectedGroup = null;
    result = summary = facets = null;
    error = '';
    loading = focusItem = false;
    visible = batchSize;
    search = {q:'', project_id:project || ''};
    filters = {phase:'', parcel:'', category:''};
  }

  function reset() {
    page = null;
    resetPage('');
  }

  function configure(options) {
    if (identity !== options.S.uid || session !== options.S.session) reset();
    cfg = options;
    identity = cfg.S.uid;
    session = cfg.S.session;
    var target = cfg.S.view === 'projectArchive' ? cfg.S.archiveTarget || {} : {};
    var next = JSON.stringify([cfg.S.view, target.project, target.item]);
    if (next === page) return;
    page = next;
    resetPage(target.project);
    focusItem = !!target.item;
  }

  function active() {
    return cfg.S.profile?.status === 'approved' && cfg.S.view === 'projectArchive';
  }

  function checked(response) {
    if (!response || response.error) throw new Error(response?.error?.message || '资料读取失败，请重试。');
    return response.data;
  }

  async function load(render, focusId) {
    if (!active()) return;
    var request = ++revision, view = mode, target = cfg.S.archiveTarget || {};
    var pid = target.project, projects = cfg.projects();
    function current() {
      return request === revision && active() && cfg.S.uid === identity && cfg.S.session === session
        && pid === cfg.S.archiveTarget?.project && target.item === cfg.S.archiveTarget?.item;
    }
    function redraw() {
      if (!render) return;
      cfg.render();
      if (focusId) global.document.getElementById(focusId)?.focus({preventScroll:true});
    }
    loading = true;
    result = null;
    error = '';
    visible = batchSize;
    redraw();
    try {
      if (view === 'review') {
        var queue = await cfg.request('/api/project-archive/review');
        if (current()) result = checked(queue);
      } else if (view === 'search') {
        if (search.project_id && !projects.some(function (p) { return p.id === search.project_id; }))
          throw new Error('所选项目已超出当前查阅范围，请重新搜索。');
        var matches = await cfg.request('/api/project-archive/search', search);
        if (current()) result = checked(matches);
      } else if (pid) {
        if (!projects.some(function (p) { return p.id === pid; })) {
          if (target.item || !cfg.knownProject(pid)) throw new Error('当前账号无法查看此项目档案。');
          return;
        }
        var query = {project_id:pid};
        if (target.item) query.id = target.item;
        else if (selectedGroup === null) query.summary_only = true;
        else {
          if (selectedGroup) query.group = selectedGroup;
          Object.assign(query, filters);
        }
        var list = await cfg.request('/api/project-archive/list', query);
        if (current()) {
          var data = checked(list);
          if (data.group_counts && !target.item && !Object.values(filters).some(Boolean)) summary = data.group_counts;
          if (!target.item) facets = data.filters;
          result = data;
        }
      }
    } catch (failure) {
      if (current()) error = failure.message;
    } finally {
      if (current()) {
        loading = false;
        redraw();
      }
    }
  }

  function esc(value) { return cfg.esc(value); }

  function options(values, selected) {
    return values.map(function (item) {
      return '<option value="' + esc(item.id) + '"' + (item.id === selected ? ' selected' : '') + '>' + esc(item.name) + '</option>';
    }).join('');
  }

  function searchHtml() {
    var pid = cfg.S.archiveTarget?.project, projects = cfg.projects();
    if (!projects.some(function (p) { return p.id === pid; })) return '';
    var scopes = [{id:pid, name:'当前项目'}, {id:'', name:'全部授权项目'}];
    return '<form id="project-materials-search" class="project-materials-search" role="search" onsubmit="ProjectArchive.submit(event,this)">'
      + '<div class="archive-search-input"><span class="archive-search-icon" aria-hidden="true"></span><input id="archive-query" type="search" name="q" aria-label="资料关键词" maxlength="200" required value="'
      + esc(search.q) + '" placeholder="搜索文件名、证号、分期、地块或楼栋"></div>'
      + '<select id="archive-project" aria-label="搜索范围" name="project_id">' + options(scopes, search.project_id) + '</select>'
      + '<button id="archive-search-submit" class="btn primary" type="submit">搜索</button></form>';
  }

  function facet(label, key, values) {
    var choices = Array.from(new Set((values || []).concat(filters[key] ? [filters[key]] : [])));
    return '<div class="archive-field"><label for="archive-' + key + '">' + label + '</label><select id="archive-' + key + '" name="' + key
      + '" onchange="ProjectArchive.filter(this.name,this.value)"><option value="">全部</option>'
      + options(choices.map(function (value) { return {id:value, name:value}; }), filters[key]) + '</select></div>';
  }

  function archiveLink(item) {
    return '<a href="' + esc(cfg.href(item.project_id, item.id)) + '" data-archive-project="' + esc(item.project_id)
      + '" data-archive-item="' + esc(item.id) + '" onclick="ProjectArchive.follow(event,this)">' + esc(item.title) + '</a>';
  }

  function row(item, focused) {
    var title = mode === 'search' ? archiveLink(item) : esc(item.title);
    var status = Object.hasOwn(statusLabels, item.status) ? statusLabels[item.status] : '状态待核';
    var coverage = (item.coverage || []).map(function (scope) {
      var bits = [scope.phase, scope.parcel].concat(scope.buildings || []).filter(Boolean);
      return bits.length ? '<li>' + esc(bits.join(' / ')) + '</li>' : '';
    }).join('');
    var file = '/api/project-archive/' + encodeURIComponent(item.id);
    var open = mode !== 'review' && item.status === 'available' && item.file_available === true;
    return '<tr class="archive-entry"' + (focused ? ' id="archive-focused-item" tabindex="-1"' : '') + '>'
      + '<td data-label="文件名称"><div class="archive-title">' + title + '</div><div class="archive-entry-meta">'
      + (mode !== 'browse' ? '<span>' + esc(item.project_name || '项目待核') + '</span>' : '')
      + '<span>' + esc(item.category) + '</span>'
      + (item.version ? '<span>版本 ' + esc(item.version) + '</span>' : '')
      + (item.credential_number ? '<span>证号 ' + esc(item.credential_number) + '</span>' : '')
      + '</div>' + (item.summary ? '<details class="archive-note"><summary>摘要</summary><p>' + esc(item.summary) + '</p></details>' : '') + '</td>'
      + '<td data-label="适用范围">' + (coverage ? '<ul class="archive-coverage" aria-label="适用范围">' + coverage + '</ul>' : '—') + '</td>'
      + '<td data-label="状态"><span class="archive-state' + (open ? ' is-available' : '') + '">' + (open && item.redacted ? '脱敏版' : status) + '</span></td>'
      + '<td data-label="操作"><div class="archive-entry-actions">'
      + (open && item.preview_available !== false ? '<a href="' + esc(file) + '?inline=1" target="_blank" rel="noopener">预览</a>' : '')
      + (open ? '<a href="' + esc(file) + '">' + (item.preview_available === false ? '下载 OFD 原件' : '下载') + '</a>' : '—') + '</div></td></tr>';
  }

  function groupControls() {
    if (!summary) return '';
    return '<div class="archive-groups" aria-label="档案分类">' + groups.map(function (group, index) {
      return '<button type="button" id="archive-group-' + index + '" data-archive-group="' + group + '" aria-pressed="' + (selectedGroup === group)
        + '" onclick="ProjectArchive.selectGroup(this.dataset.archiveGroup,this.id)">' + group + '<span>' + esc(summary[group] ?? 0) + '</span></button>';
    }).join('') + '</div>';
  }

  function html() {
    var target = mode === 'browse' ? cfg.S.archiveTarget || {} : {};
    var searchMode = mode === 'search', review = mode === 'review';
    var heading = review ? '项目档案 · 归属待核' : '项目档案';
    var browsing = mode === 'browse' && !target.item && selectedGroup !== null;
    var controls = mode === 'browse' && !target.item ? groupControls() : '';
    if (browsing && facets) controls += '<div class="archive-controls">' + facet('分期', 'phase', facets.phases)
      + facet('地块', 'parcel', facets.parcels) + facet('资料类别', 'category', facets.categories) + '</div>';
    if (target.item) controls += '<div class="archive-controls"><button class="btn ghost sm" type="button" data-archive-project="' + esc(target.project)
      + '" onclick="ProjectArchive.selectProject(this.dataset.archiveProject)">查看项目全部档案</button></div>';
    var items = result?.items || [];
    var showTable = browsing || searchMode || review || !!target.item;
    var empty = target.item ? '此条目已不存在或超出当前查阅范围。' : searchMode ? '没有匹配的资料。' : review ? '暂无归属待核条目。' : '暂无符合条件的档案。';
    var table = items.length ? '<div class="tablewrap archive-table-wrap"><table class="archive-table" aria-label="资料条目"><thead><tr>'
      + ['文件名称','适用范围','状态','操作'].map(function (label) { return '<th scope="col">' + label + '</th>'; }).join('')
      + '</tr></thead><tbody>' + items.slice(0, visible).map(function (item) { return row(item, !!target.item && items.length === 1); }).join('')
      + '</tbody></table></div>' : '<p class="archive-feedback" role="status">' + empty + '</p>';
    return '<div class="card project-archive"><div class="archive-header"><h2>' + heading + '</h2><div class="archive-header-actions">'
      + (mode !== 'browse' ? '<button id="archive-return" type="button" class="btn ghost sm" onclick="ProjectArchive.openMode(\'browse\')">返回项目档案</button>' : '')
      + (!review && cfg.S.profile.role === 'ops' ? '<button type="button" class="btn ghost sm" onclick="ProjectArchive.openMode(\'review\')">归属待核</button>' : '')
      + '</div></div>' + controls
      + (loading ? '<p class="archive-feedback" role="status">正在读取资料…</p>' : '')
      + (error ? '<p class="notice err" role="alert">' + esc(error) + '</p>' : '')
      + (searchMode && result ? '<p class="archive-feedback" role="status">找到 ' + items.length + (result.truncated ? ' 条以上资料' : ' 条资料') + '</p>' : '')
      + (showTable && result ? table : '')
      + (visible < items.length ? '<button id="archive-more" class="btn ghost sm" type="button" onclick="ProjectArchive.more()">查看更多</button>' : '')
      + (result?.truncated ? '<p class="archive-feedback">已达单次查询上限，请缩小范围。</p>' : '')
      + (mode === 'browse' && !target.item && selectedGroup !== '' && summary && groups.some(function (key) { return summary[key] > 0; })
        ? '<div class="archive-all"><button id="archive-all" class="btn ghost sm" type="button" onclick="ProjectArchive.selectGroup(\'\',\'archive-phase\')">查看全部档案</button></div>' : '')
      + (mode === 'browse' && selectedGroup === null && result && summary && groups.every(function (key) { return !summary[key]; })
        ? '<p class="archive-feedback">当前项目暂无档案。</p>' : '') + '</div>';
  }

  function afterRender() {
    if (!focusItem || !result) return;
    focusItem = false;
    global.document.getElementById('archive-focused-item')?.focus();
  }

  function filter(key, value) {
    if (!active() || mode !== 'browse' || !Object.hasOwn(filters, key)) return;
    filters[key] = value;
    if (key === 'phase') filters.parcel = '';
    return load(true, 'archive-' + key);
  }

  function selectGroup(group, focusId) {
    if (!active() || mode !== 'browse' || (group && !groups.includes(group))) return;
    selectedGroup = group;
    filters = {phase:'', parcel:'', category:''};
    return load(true, focusId);
  }

  function submit(event, form) {
    event.preventDefault();
    if (!active()) return;
    var q = form.elements.q.value.trim();
    if (!q) return;
    var query = {q:q, project_id:form.elements.project_id.value};
    search = query;
    mode = 'search';
    return load(true).then(function () {
      if (active() && search === query && mode === 'search' && global.matchMedia?.('(max-width: 880px)').matches)
        global.document.getElementById('project-materials-archive')?.scrollIntoView({block:'start'});
    });
  }

  function selectProject(project) {
    return cfg.open(project, '');
  }

  function openMode(view) {
    if (!active() || !['browse','review'].includes(view)) return;
    if (view === 'review' && cfg.S.profile.role !== 'ops') return;
    mode = view;
    if (view === 'browse') {
      selectedGroup = null;
      filters = {phase:'', parcel:'', category:''};
      var input = global.document.getElementById('archive-query');
      if (input) input.value = '';
      search.q = '';
    }
    return load(true, view === 'review' ? 'archive-return' : 'archive-group-0');
  }

  function more() {
    if (!active() || !result) return;
    visible += batchSize;
    cfg.render();
    global.document.getElementById('archive-more')?.focus({preventScroll:true});
  }

  function follow(event, link) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    return cfg.open(link.dataset.archiveProject, link.dataset.archiveItem);
  }

  global.ProjectArchive = {configure:configure, reset:reset, html:html, searchHtml:searchHtml, load:load, afterRender:afterRender,
    filter:filter, selectGroup:selectGroup, submit:submit, selectProject:selectProject, follow:follow, openMode:openMode, more:more};
})(window);
