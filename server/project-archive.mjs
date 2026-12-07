import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';
import { libraryFileType } from './library-watermark.mjs';

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const PROJECT_LIMIT = 1000;
const SEARCH_LIMIT = 200;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const unavailable = {
  missing_original: '原件未入档', pending_redaction: '待脱敏', ownership_pending: '归属待核'
};
const itemColumns = `i.id,i.project_id,p.name AS project_name,i.title,i.category,i.coverage,
  i.credential_number,i.summary,i.version,i.status,i.file_variant,i.storage_key LIKE '%.ofd' AS download_only`;
const duplicateMatch = `SELECT 1 FROM app_private.project_archive_items duplicate
  WHERE duplicate.duplicate_of=i.id AND duplicate.project_id=i.project_id`;
const order = new Intl.Collator('zh-CN', { numeric: true });
const categoriesByGroup = {
  证照批文: ['施工许可', '工程规划许可', '用地规划许可', '预售许可', '不动产权证', '立项备案', '土地批复', '成交确认'],
  规划设计: ['工程图纸', '图审', '人防', '消防审查', '红线图', '测绘', '岩土勘察'],
  施工验收: ['竣工验收', '竣工备案', '开工通知', '施工合同', '监理'],
  其他资料: []
};
const groupByCategory = new Map(Object.entries(categoriesByGroup).flatMap(([group, categories]) =>
  [group, ...categories].map(category => [category, group])));
let archiveFileJobs = 0;

function requestObject(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new HttpError(400, '档案请求格式不正确', 'invalid_archive_request');
  }
}

function requestText(value, label, { required = false } = {}) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value) || (required && !value.trim())) {
    throw new HttpError(400, `${label}格式不正确`, 'invalid_archive_request');
  }
  return value.trim();
}

function archiveId(value) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new HttpError(400, '档案标识不正确', 'invalid_archive_request');
  return value.toLowerCase();
}

function scopeValue(value) {
  return typeof value === 'string' && value.length <= 200 ? value.trim() : '';
}

function safeCoverage(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap(range => {
    const phase = scopeValue(range?.phase);
    const parcel = scopeValue(range?.parcel);
    const buildings = Array.isArray(range?.buildings) ? range.buildings.map(scopeValue).filter(Boolean).slice(0, 100) : [];
    return phase || parcel || buildings.length ? [{ phase, parcel, buildings }] : [];
  });
}

function publicItem(row) {
  return {
    id: row.id, project_id: row.project_id, project_name: row.project_name, title: row.title,
    category: row.category, group: groupByCategory.get(row.category.trim()) || '其他资料',
    coverage: safeCoverage(row.coverage), credential_number: row.credential_number,
    summary: row.summary, version: row.version, status: row.status,
    file_available: row.status === 'available', preview_available: row.status === 'available' && !row.download_only,
    redacted: row.file_variant === 'redacted'
  };
}

function normalize(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
}

function matchingCoverage(item, { phase, parcel }) {
  if (!phase && !parcel) return item.coverage;
  return item.coverage.filter(range => (!phase || range.phase === phase) && (!parcel || range.parcel === parcel));
}

function catalog(rows, request, limit) {
  const phases = new Set(), parcels = new Set(), categories = new Set(), items = [];
  const groupCounts = Object.fromEntries(Object.keys(categoriesByGroup).map(group => [group, 0]));
  const terms = normalize(request.q || '').split(' ').filter(Boolean);
  let truncated = false;
  for (const row of rows) {
    const item = publicItem(row);
    const inGroup = !request.group || item.group === request.group;
    const coverage = matchingCoverage(item, request);
    if (inGroup) {
      categories.add(item.category);
      for (const range of item.coverage) {
        if (range.phase) phases.add(range.phase);
        if (range.parcel && (!request.phase || range.phase === request.phase)) parcels.add(range.parcel);
      }
    }
    if ((request.phase || request.parcel) && !coverage.length) continue;
    if (request.category && item.category !== request.category) continue;
    if (terms.length) {
      const scopes = coverage.flatMap(range => [range.phase, range.parcel, ...range.buildings]);
      const approvedFields = [item.project_name, item.title, item.category, item.credential_number, item.summary, item.version,
        ...scopes, ...(row.aliases || [])].filter(value => typeof value === 'string').map(normalize);
      if (!terms.every(term => approvedFields.some(field => field.includes(term)))) continue;
    }
    groupCounts[item.group]++;
    if (request.summaryOnly || !inGroup) continue;
    if (items.length < limit) items.push(item);
    else truncated = true;
  }
  const filters = { phases: [...phases].sort(order.compare), parcels: [...parcels].sort(order.compare),
    categories: [...categories].sort(order.compare) };
  return { ...(!request.summaryOnly && { items }), group_counts: groupCounts, filters, truncated };
}

export async function listArchiveProjects(pool, user) {
  return withIdentity(pool, user.id, async client => (await client.query('SELECT id,name FROM app_private.project_archive_projects()')).rows);
}

export async function listProjectArchive(pool, user, input, { search = false } = {}) {
  const fields = ['project_id', 'q', 'phase', 'parcel', 'category', 'group', 'summary_only'];
  requestObject(input, search ? fields : [...fields, 'id']);
  const projectId = requestText(input.project_id, '项目', { required: !search });
  const id = input.id === undefined ? null : archiveId(input.id);
  const group = requestText(input.group, '资料分组');
  if ((group && !Object.hasOwn(categoriesByGroup, group)) ||
    (input.summary_only !== undefined && typeof input.summary_only !== 'boolean')) {
    throw new HttpError(400, '资料分组或摘要格式不正确', 'invalid_archive_request');
  }
  const request = {
    q: requestText(input.q, '搜索文字'), phase: requestText(input.phase, '分期'),
    parcel: requestText(input.parcel, '地块'), category: requestText(input.category, '资料类别'),
    group, summaryOnly: input.summary_only === true
  };
  return withIdentity(pool, user.id, async client => {
    if (projectId) {
      const scope = await client.query('SELECT id FROM app_private.project_archive_projects() WHERE id=$1', [projectId]);
      if (!scope.rows.length) throw new HttpError(403, '无权查看该项目档案', 'archive_project_forbidden');
    }
    const { rows } = await client.query(`SELECT ${itemColumns},i.aliases || ARRAY(
      SELECT duplicate.title FROM app_private.project_archive_items duplicate
      WHERE duplicate.duplicate_of=i.id AND duplicate.project_id=i.project_id) AS aliases
      FROM app_private.project_archive_items i JOIN app_private.project_archive_projects() p ON p.id=i.project_id
      WHERE i.duplicate_of IS NULL AND ($1::text IS NULL OR i.project_id=$1)
        AND ($2::uuid IS NULL OR i.id=$2 OR EXISTS(${duplicateMatch} AND duplicate.id=$2))
      ORDER BY p.name,i.title,i.id`, [projectId || null, id]);
    return catalog(rows, request, search ? SEARCH_LIMIT : PROJECT_LIMIT);
  }, { repeatableReadOnly: true });
}

export async function reviewProjectArchive(pool, user) {
  return withIdentity(pool, user.id, async client => {
    const { rows } = await client.query('SELECT * FROM app_private.project_archive_review()');
    return catalog(rows, {}, PROJECT_LIMIT);
  });
}

export async function listArchiveGrants(pool, user, input) {
  requestObject(input, ['user_id']);
  const id = requestText(input.user_id, '账号');
  return withIdentity(pool, user.id, async client => ({
    grants: (await client.query('SELECT user_id,granted_by,granted_at FROM app_private.list_project_archive_grants($1)', [id || null])).rows
  }));
}

export async function saveArchiveGrant(pool, user, input) {
  requestObject(input, ['user_id', 'enabled']);
  const id = requestText(input.user_id, '账号', { required: true });
  if (typeof input.enabled !== 'boolean') throw new HttpError(400, '请明确启用或撤销平台档案权限', 'invalid_archive_request');
  return withIdentity(pool, user.id, async client => {
    const { rows } = await client.query('SELECT app_private.save_project_archive_grant($1,$2) AS result', [id, input.enabled]);
    return rows[0].result;
  });
}

const notFound = () => new HttpError(404, '档案不存在或无权查看', 'archive_not_found');

async function readApprovedFile(uploadDir, row) {
  const ext = path.extname(row.storage_key || '');
  const failure = () => new HttpError(409, '已发布文件暂不可用，请联系管理员核对档案', 'archive_file_unavailable');
  const usualKey = `project-archive/${row.id}${ext}`;
  const originalKey = row.file_variant === 'ordinary' && row.storage_key === `project-archive/${row.id}-original${ext}`;
  const ordinaryFormat = ['.pdf', '.png', '.jpg'].includes(ext);
  if (ext === '.ofd' ? !originalKey : (!ordinaryFormat || (row.storage_key !== usualKey && !originalKey))) throw failure();
  let file;
  try {
    file = await open(path.join(uploadDir, row.storage_key), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_ARCHIVE_BYTES) throw failure();
    const buffer = await file.readFile();
    if (buffer.length !== stat.size || createHash('sha256').update(buffer).digest('hex') !== row.file_sha256) throw failure();
    if (ext === '.ofd') {
      if (!buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw failure();
      return { buffer, ext, type: 'application/ofd' };
    }
    let detected;
    try { detected = libraryFileType(buffer, row.storage_key); }
    catch (error) { if (error instanceof HttpError) throw failure(); throw error; }
    return { buffer, ext, type: detected.type };
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes(error.code)) throw failure();
    throw error;
  } finally {
    await file?.close();
  }
}

function archiveDownloadName(row, ext) {
  const title = row.title.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/gu, '_');
  const suffix = path.extname(title).toLowerCase();
  const sameType = suffix === ext || (ext === '.jpg' && suffix === '.jpeg');
  if (row.file_variant === 'ordinary' && sameType) return title;
  const stem = sameType ? title.slice(0, -suffix.length) : title;
  const safeStem = Array.from(stem).slice(0, 120).join('');
  return `${safeStem}${row.file_variant === 'redacted' ? '_脱敏版' : ''}${ext}`;
}

export async function loadProjectArchiveFile(pool, user, uploadDir, inputId, input) {
  requestObject(input, ['inline']);
  if (input.inline !== undefined && input.inline !== '1') throw new HttpError(400, '档案预览请求格式不正确', 'invalid_archive_request');
  const id = archiveId(inputId), inline = input.inline === '1';
  const row = await withIdentity(pool, user.id, async client => (await client.query(`SELECT
    i.id,i.project_id,i.title,i.status,i.file_variant,i.storage_key,i.file_sha256
    FROM app_private.project_archive_items i JOIN app_private.project_archive_projects() p ON p.id=i.project_id
    WHERE i.duplicate_of IS NULL AND (i.id=$1 OR EXISTS(${duplicateMatch} AND duplicate.id=$1))`, [id])).rows[0]);
  if (!row) throw notFound();
  if (row.status !== 'available') throw new HttpError(409, unavailable[row.status], row.status);
  if (inline && row.storage_key?.endsWith('.ofd')) {
    throw new HttpError(415, 'OFD 原件请下载后查看', 'archive_download_only');
  }
  if (archiveFileJobs >= 2) throw new HttpError(429, '正在读取其他档案，请稍后再试', 'archive_busy');
  archiveFileJobs++;
  try {
    const approved = await readApprovedFile(uploadDir, row);
    const delivered = await withIdentity(pool, user.id, async client => (await client.query(
      'SELECT app_private.record_project_archive_access($1,$2,$3,$4,$5,$6) AS allowed',
      [row.id, row.project_id, row.file_sha256, row.file_variant, row.title, inline ? 'preview' : 'download'])).rows[0].allowed);
    if (!delivered) throw notFound();
    const name = archiveDownloadName(row, approved.ext);
    return { buffer: approved.buffer, type: approved.type, name, inline };
  } finally {
    archiveFileJobs--;
  }
}
