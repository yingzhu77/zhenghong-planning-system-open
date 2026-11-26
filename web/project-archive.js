/* 项目归档和直接搜索共用服务端提供的查阅索引。 */
(function (global) {
  'use strict';

  var cfg, identity, session, page, revision = 0, mode = 'projectArchive';
  var projects = [], result = null, error = '', loading = false, focusItem = false;
  var search = { q: '', project_id: '' };
  var filters = { phase: '', parcel: '', category: '' };
  var statusLabels = {
    available: '可查阅',
    missing_original: '原件未入档',
    pending_redaction: '待脱敏',
    ownership_pending: '归属待核'
  };

  function reset() {
    revision++;
    page = null;
    mode = 'projectArchive';
    projects = [];
    result = null;
    error = '';
    loading = false;
    focusItem = false;
    search = { q: '', project_id: '' };
    filters = { phase: '', parcel: '', category: '' };
  }

  function configure(options) {
    if (identity !== options.S.uid || session !== options.S.session) reset();
    cfg = options;
    identity = cfg.S.uid;
    session = cfg.S.session;
    var target = cfg.S.view === 'projectArchive' ? cfg.S.archiveTarget || {} : {};
    var next = JSON.stringify([cfg.S.view, target.project, target.item]);
    if (next === page) return;
    revision++;
    page = next;
    mode = 'projectArchive';
    projects = [];
    result = null;
    error = '';
    loading = false;
    focusItem = cfg.S.view === 'projectArchive' && !!target.item;
    filters = { phase: '', parcel: '', category: '' };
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
    var selection = Object.assign({}, filters);
    var query = { q: search.q.trim(), project_id: search.project_id };
    function current() {
      return request === revision && active() && mode === view && cfg.S.uid === identity && cfg.S.session === session
        && target.project === cfg.S.archiveTarget?.project && target.item === cfg.S.archiveTarget?.item;
    }
    loading = true;
    result = null;
    error = '';
    function redraw() {
      if (!render) return;
      cfg.render();
      if (focusId) global.document.getElementById(focusId)?.focus({ preventScroll: true });
    }
    redraw();
    try {
      var allowed = view === 'projectArchiveReview' ? [] : cfg.projects();
      if (!current()) return;
      projects = allowed;
      if (view === 'projectArchiveReview') {
        var queue = await cfg.request('/api/project-archive/review');
        if (current()) result = checked(queue);
      } else if (view === 'projectArchive' && target.project) {
        if (!allowed.some(function (project) { return project.id === target.project; })) {
          throw new Error('当前账号无法查看此项目档案。');
        }
        var list = await cfg.request('/api/project-archive/list', Object.assign(selection, {
          project_id: target.project, id: target.item || undefined
        }));
        if (current()) result = checked(list);
      } else if (view === 'projectArchiveSearch' && query.q) {
        if (query.project_id && !allowed.some(function (project) { return project.id === query.project_id; })) {
          search.project_id = '';
          throw new Error('所选项目已超出当前查阅范围，请重新搜索。');
        }
        var matches = await cfg.request('/api/project-archive/search', query);
        if (current()) result = checked(matches);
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

  function projectSelect(selected, prompt, action) {
    return '<div class="archive-field"><label for="archive-project">搜索范围</label><select id="archive-project" name="project_id" ' + action + '><option value="">' + prompt + '</option>'
      + options(projects, selected) + '</select></div>';
  }

  function facet(label, key, values) {
    var choices = Array.from(new Set((values || []).concat(filters[key] ? [filters[key]] : [])));
    return '<div class="archive-field"><label for="archive-' + key + '">' + label + '</label><select id="archive-' + key + '" name="' + key
      + '" onchange="ProjectArchive.filter(this.name,this.value)"><option value="">全部</option>'
      + options(choices.map(function (value) { return { id: value, name: value }; }), filters[key]) + '</select></div>';
  }

  function archiveLink(item) {
    return '<a href="' + esc(cfg.href(item.project_id, item.id)) + '" data-archive-project="' + esc(item.project_id) + '" data-archive-item="' + esc(item.id)
      + '" onclick="ProjectArchive.follow(event,this)">' + esc(item.title) + '</a>';
  }

  function row(item, view, focused) {
    var title = view === 'projectArchiveSearch' ? archiveLink(item) : esc(item.title);
    var status = Object.hasOwn(statusLabels, item.status) ? statusLabels[item.status] : '状态待核';
    var coverage = (item.coverage || []).map(function (scope) {
      var bits = [scope.phase, scope.parcel].concat(scope.buildings || []).filter(Boolean);
      return bits.length ? '<li>' + esc(bits.join(' / ')) + '</li>' : '';
    }).join('');
    var file = '/api/project-archive/' + encodeURIComponent(item.id);
    var open = view !== 'projectArchiveReview' && item.status === 'available' && item.file_available === true;
    return '<article class="archive-entry"' + (focused ? ' id="archive-focused-item" tabindex="-1"' : '') + '><div class="archive-entry-main">'
      + '<h3>' + title + '</h3><div class="archive-entry-meta">'
      + (view !== 'projectArchive' ? '<span>' + esc(item.project_name || '项目待核') + '</span>' : '')
      + '<span>' + esc(item.category) + '</span>'
      + (item.version ? '<span>版本 ' + esc(item.version) + '</span>' : '')
      + (item.credential_number ? '<span>证号 ' + esc(item.credential_number) + '</span>' : '')
      + '</div>' + (coverage ? '<ul class="archive-coverage" aria-label="适用范围">' + coverage + '</ul>' : '')
      + (item.summary ? '<p>' + esc(item.summary) + '</p>' : '') + '</div>'
      + '<div class="archive-entry-actions"><span class="badge' + (open ? ' green' : '') + '">' + (open && item.redacted ? '脱敏版' : status) + '</span>'
      + (open && item.preview_available !== false ? '<a class="btn ghost sm" href="' + esc(file) + '?inline=1" target="_blank" rel="noopener">预览</a>' : '')
      + (open ? '<a class="btn ghost sm" href="' + esc(file) + '">' + (item.preview_available === false ? '下载 OFD 原件' : '下载') + '</a>' : '') + '</div></article>';
  }

  function html() {
    var view = mode, target = view === 'projectArchive' ? cfg.S.archiveTarget || {} : {}, facets = result?.filters || {};
    var searchMode = view === 'projectArchiveSearch', review = view === 'projectArchiveReview';
    var project = projects.find(function (item) { return item.id === target.project; });
    var heading = searchMode ? '项目档案 · 资料搜索' : review ? '项目档案 · 归属待核' : project ? project.name + ' · 项目档案' : '项目档案';
    var controls = searchMode ? '<form class="archive-controls" role="search" onsubmit="ProjectArchive.submit(event,this)">'
      + '<div class="archive-field archive-query"><label for="archive-query">资料关键词</label><input id="archive-query" type="search" name="q" maxlength="200" required value="' + esc(search.q)
      + '" oninput="ProjectArchive.searchInput(this.name,this.value)" placeholder="项目、资料名称、证号、分期或楼栋"></div>'
      + projectSelect(search.project_id, '全部授权项目', 'onchange="ProjectArchive.searchInput(this.name,this.value)"')
      + '<button id="archive-search-submit" class="btn primary" type="submit">搜索</button></form>' : review ? '' : '<div class="archive-controls">'
      + (project && !target.item ? facet('分期', 'phase', facets.phases) + facet('地块', 'parcel', facets.parcels) + facet('资料类别', 'category', facets.categories) : '')
      + (project && target.item ? '<button class="btn ghost" type="button" data-archive-project="' + esc(project.id)
        + '" onclick="ProjectArchive.selectProject(this.dataset.archiveProject)">查看项目全部档案</button>' : '') + '</div>';
    var items = result?.items || [];
    var rows = items.map(function (item) { return row(item, view, !!target.item && items.length === 1); }).join('');
    var empty = target.item ? '此条目已不存在或超出当前查阅范围。' : searchMode ? '没有匹配的资料。' : review ? '暂无归属待核条目。' : '暂无符合条件的档案。';
    return '<section class="card project-archive"><div class="archive-header"><h2>' + esc(heading) + '</h2><div class="archive-header-actions">'
      + (view !== 'projectArchive' ? '<button id="archive-return" type="button" class="btn ghost sm" onclick="ProjectArchive.openMode(\'projectArchive\')">返回项目档案</button>' : '')
      + (!searchMode ? '<button id="archive-open-search" type="button" class="btn ghost sm" onclick="ProjectArchive.openMode(\'projectArchiveSearch\')">搜索资料</button>' : '')
      + (!review && cfg.S.profile.role === 'ops' ? '<button type="button" class="btn ghost sm" onclick="ProjectArchive.openMode(\'projectArchiveReview\')">归属待核</button>' : '')
      + '</div></div>' + controls
      + (loading ? '<p class="archive-feedback" role="status">正在读取资料…</p>' : '')
      + (error ? '<p class="notice err" role="alert">' + esc(error) + '</p>' : '')
      + (!loading && !error && !review && !projects.length ? '<p class="archive-feedback">没有已授权项目。</p>' : '')
      + (result?.truncated ? '<p class="archive-feedback" role="status">显示前 ' + items.length + ' 条结果，请缩小查询范围。</p>'
        : searchMode && rows ? '<p class="archive-feedback" role="status">找到 ' + items.length + ' 条资料</p>' : '')
      + (result ? '<div class="archive-results" aria-label="资料条目">' + (rows || '<p class="archive-feedback" role="status">' + empty + '</p>') + '</div>' : '') + '</section>';
  }

  function afterRender() {
    if (!focusItem || !result) return;
    focusItem = false;
    global.document.getElementById('archive-focused-item')?.focus();
  }

  function filter(key, value) {
    if (!active() || mode !== 'projectArchive' || !Object.hasOwn(filters, key)) return;
    filters[key] = value;
    if (key === 'phase') filters.parcel = '';
    return load(true, 'archive-' + key);
  }

  function searchInput(key, value) {
    if (active() && mode === 'projectArchiveSearch' && Object.hasOwn(search, key)) search[key] = value;
  }

  function submit(event, form) {
    event.preventDefault();
    if (!active() || mode !== 'projectArchiveSearch') return;
    search.q = form.elements.q.value;
    search.project_id = form.elements.project_id.value;
    var focusId = global.document.activeElement?.id === 'archive-query' ? 'archive-query' : 'archive-search-submit';
    return load(true, focusId);
  }

  function selectProject(project) {
    return cfg.open(project, '');
  }

  function openMode(view) {
    if (!active() || !['projectArchive','projectArchiveSearch','projectArchiveReview'].includes(view)) return;
    if (view === 'projectArchiveReview' && cfg.S.profile.role !== 'ops') return;
    mode = view;
    return load(true, view === 'projectArchiveSearch' ? 'archive-query' : view === 'projectArchiveReview' ? 'archive-return' : 'archive-open-search');
  }

  function follow(event, link) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    return cfg.open(link.dataset.archiveProject, link.dataset.archiveItem);
  }

  global.ProjectArchive = { configure: configure, reset: reset, html: html, load: load, afterRender: afterRender,
    filter: filter, searchInput: searchInput, submit: submit, selectProject: selectProject, follow: follow, openMode: openMode };
})(window);
