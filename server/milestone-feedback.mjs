import { milestoneCompletionSource } from './completion-sources.mjs';
import { getProfile, reportWeekStart, withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';
import { withManagementRead } from './management-read.mjs';

const projectId = 'hf';
const feedbackFields = `milestone_id::text AS milestone_id,week_start::text AS week,line,
  author_id,author_name,revision,progress,blocker,saved_at`;
const invalid = message => { throw new HttpError(400, message, 'invalid_milestone_feedback'); };
const forbidden = () => { throw new HttpError(403, '当前账号没有该项目专业的节点反馈权限', 'milestone_feedback_forbidden'); };

function input(body, save) {
  const fields = ['project_id', 'week', 'line'];
  if (save) fields.push('milestone_id', 'revision', 'progress', 'blocker');
  else fields.push('view');
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key)))
    invalid('节点反馈请求格式不正确');
  const { week, line } = body;
  if (body.project_id !== undefined && body.project_id !== projectId) invalid('节点反馈限弘坊项目使用');
  if (typeof week !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(week) || reportWeekStart(week) !== week)
    invalid('请选择有效的报告周（周一）');
  if (typeof line !== 'string' || line.length > 100 || line.trim() !== line || /[\u0000-\u001f\u007f]/.test(line) || (save && !line))
    invalid('请选择有效的填报专业');
  if (!save) {
    if (body.view !== undefined && body.view !== 'management') invalid('请选择有效的节点查看方式');
    return { week, line, management: body.view === 'management' };
  }
  const { milestone_id: id, revision, progress, blocker } = body;
  const validId = typeof id === 'string' || typeof id === 'number' && Number.isSafeInteger(id);
  if (!validId || !/^[1-9]\d{0,18}$/.test(String(id)) || BigInt(id) > 9223372036854775807n)
    invalid('节点标识无效');
  if (!Number.isInteger(revision) || revision < 0 || revision >= 2147483647) invalid('请刷新节点反馈的版本');
  for (const value of [progress, blocker]) {
    if (typeof value !== 'string' || value.length > 12000 || value.includes('\u0000')) invalid('进展与卡点须为有效文本，每项最多12000字');
  }
  return { week, line, id: String(id), revision, progress, blocker };
}

async function readScope(client, line, week) {
  const { allowed, can_write, ...window } = (await client.query(`WITH filing AS (
    SELECT COALESCE(max((submitted_at AT TIME ZONE 'Asia/Shanghai')::date),
      greatest($2::date,least($2::date+6,(now() AT TIME ZONE 'Asia/Shanghai')::date))) AS day
    FROM public.reports
    WHERE project_id='hf' AND ($1='' OR line=$1) AND submitted_at IS NOT NULL
      AND COALESCE(scope_week,app_private.weekly_collaboration_existing_report_week(period,submitted_at))=$2::date
  )
  SELECT
    app_private.baseline_plan_enabled('hf') AND app_private.hongfang_feedback_read($1,$2::date) AS allowed,
    app_private.hongfang_feedback_write($1,$2::date) AS can_write,
    day::text AS start, ((day+interval '1 month')::date-1)::text AS end
  FROM filing`, [line, week])).rows[0];
  if (!allowed) forbidden();
  return { can_write, window };
}

async function nodeStatuses(client, line, week, window, id = null) {
  const nodes = (await client.query(`SELECT id::text AS id,project_id,name,plan_date::text AS plan_date,
    forecast_date::text AS forecast_date,done,key_name,level,is_key,standard,owner_dept,owner_name,source,plan_version,note,line,biz_line
    FROM public.milestones WHERE project_id='hf' AND ($1='' OR biz_line=$1 OR $1='__unassigned__' AND COALESCE(biz_line,'')='')
      AND ($2::bigint IS NULL OR id=$2)
    ORDER BY sort_order,id`, [line, id])).rows;
  if (!nodes.length) return [];
  const approvals = new Map();
  const records = (await client.query(`SELECT * FROM app_private.hongfang_milestone_approvals($1,$2::date)
    WHERE $3::text IS NULL OR milestone_id=$3`, [line, week, id])).rows;
  for (const row of records) {
    if (!approvals.has(row.milestone_id)) approvals.set(row.milestone_id, []);
    approvals.get(row.milestone_id).push(row);
  }
  return nodes.map(node => {
    const source = milestoneCompletionSource(node);
    const entries = approvals.get(node.id) ?? [];
    const completion = entries.find(entry => entry.request_type === 'completion' && entry.source_version === source.source_version);
    const extension = entries.find(entry => entry.request_type === 'extension' && entry.due === source.due
      && entry.title === source.title && entry.what === source.what && entry.source_owner === null);
    const completed = !!completion || (node.done === true && !entries.some(entry => entry.request_type === 'completion'));
    const planDue = node.plan_date || '', effectiveDue = extension?.requested_due || source.due;
    const scheduled = planDue >= window.start && planDue <= window.end;
    const carryover = !completed && !!planDue && planDue < window.start;
    return { milestone_id: node.id, line: node.biz_line || '', plan_due: planDue, effective_due: effectiveDue,
      completed, completion_date: completion?.completion_date || '', extension_approved: !!extension,
      tracking: scheduled || carryover, carryover };
  });
}

export function listMilestoneFeedback(pool, user, body) {
  const { week, line, management } = input(body, false);
  return withManagementRead(pool, user, async (client, profile) => {
    // A PM with an additional management view still uses their own room scope
    // on the reporting form, even when they can read other lines in management.
    if (line && !management && profile?.role === 'pm' && profile.management_viewer)
      await client.query("SELECT set_config('app.management_read','off',true)");
    const scope = await readScope(client, line, week);
    const statuses = await nodeStatuses(client, line, week, scope.window);
    const feedback = async comparison => (await client.query(`SELECT DISTINCT ON (milestone_id,line,author_id) ${feedbackFields}
      FROM app_private.hongfang_milestone_feedback WHERE ($1='' OR line=$1) AND week_start ${comparison} $2::date
      ORDER BY milestone_id,line,author_id,week_start DESC,revision DESC`, [line, week])).rows;
    return { week, line, ...scope, can_write: scope.can_write && !management,
      statuses, rows: await feedback('='), recent: await feedback('<') };
  });
}

export function saveMilestoneFeedback(pool, user, body) {
  const { week, line, id, revision, progress, blocker } = input(body, true);
  return withIdentity(pool, user.id, async client => {
    const scope = await readScope(client, line, week);
    if (!scope.can_write) forbidden();
    const profile = await getProfile(client, user.id);
    const key = [id, week, user.id, line];
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['hf-feedback:' + JSON.stringify(key)]);
    const [node] = await nodeStatuses(client, line, week, scope.window, id);
    if (!node) forbidden();
    const previous = (await client.query(`SELECT ${feedbackFields} FROM app_private.hongfang_milestone_feedback
      WHERE milestone_id=$1 AND week_start=$2 AND author_id=$3 AND line=$4 ORDER BY revision DESC LIMIT 1`, key)).rows[0];
    const current = previous?.revision ?? 0;
    if (previous && previous.progress === progress && previous.blocker === blocker
      && (current === revision || current === revision + 1)) return previous;
    if (current !== revision) throw new HttpError(409, '节点反馈已更新，刷新后请核对本次填写内容', 'revision_conflict');
    if (!node.tracking) invalid('该节点没有进入滚动计划或往期未闭环范围');
    if (!previous && !progress.trim() && !blocker.trim()) invalid('请填写进展或卡点后保存');
    return (await client.query(`INSERT INTO app_private.hongfang_milestone_feedback
      (milestone_id,week_start,author_id,line,author_name,revision,progress,blocker)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${feedbackFields}`,
    [...key, profile.name, current + 1, progress, blocker])).rows[0];
  });
}
