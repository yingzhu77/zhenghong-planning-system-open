import { withIdentity } from './database.mjs';
import { HttpError } from './errors.mjs';

const resultLimit = 100;
const aliases = [
  ['总建筑面积','总建面'], ['计容建筑面积','计容建面'], ['绿地率','绿化率'],
  ['车位','停车位','停车泊位'], ['容积率'], ['土地面积','用地面积'],
  ['工规证','工程规划许可'], ['地规证','用地规划许可'], ['施工证','施工许可'],
  ['预售证','预售许可'], ['不动产权证','不动产证'], ['竣备','竣工备案']
];
const aliasGroups = new Map(aliases.flatMap(group => group.map(word => [word, group])));
const phrases = new RegExp('(' + [...aliasGroups.keys()].sort((a,b) => b.length-a.length).join('|') + ')', 'gu');
const segmenter = new Intl.Segmenter('zh-CN', { granularity:'word' });
const filler = new Set(['的','了','是','有','吗','呢','请','请问','查','查询','找','搜索','一下','帮','帮我','看看','项目','多少','什么','哪些','有没有']);

function queryGroups(query) {
  const groups = new Map();
  function add(word) {
    if (filler.has(word)) return;
    const group = aliasGroups.get(word) || [word];
    groups.set(group[0], group);
  }
  for (const part of query.normalize('NFKC').toLowerCase().split(phrases)) {
    if (aliasGroups.has(part)) add(part);
    else for (const token of segmenter.segment(part)) if (token.isWordLike) add(token.segment);
  }
  if (!groups.size || groups.size>24) throw new HttpError(400,'请输入项目、指标或档案关键词，可组合多个词查询','invalid_material_search');
  return [...groups.values()];
}

export async function searchProjectMaterials(pool,user,query={}) {
  if (!query || Object.keys(query).some(key => key !== 'q' && key !== 'project_id')
    || typeof query.q !== 'string' || query.q.length>160 || /[\u0000-\u001f\u007f]/u.test(query.q)
    || (query.project_id !== undefined && (typeof query.project_id !== 'string' || query.project_id.length>200
        || /[\u0000-\u001f\u007f]/u.test(query.project_id)))) {
    throw new HttpError(400,'资料搜索参数不正确','invalid_material_search');
  }
  const groups = queryGroups(query.q.trim());
  return withIdentity(pool,user?.id,async client => {
    await client.query("SELECT set_config('app.material_search_trial','on',true)");
    try {
      const {rows} = await client.query(`WITH records AS (
          SELECT r.*, lower(normalize(concat_ws(' ',r.project_name,r.title,r.content,r.scope,r.edition,r.source,r.note,r.keywords),NFKC)) AS body
          FROM app_private.project_material_search_records($1) r
        ), terms AS (SELECT value AS variants FROM jsonb_array_elements($2::jsonb))
        SELECT project_id,project_name,kind,title,content,scope,edition,source,source_page,note,status,
          CASE WHEN can_open_archive THEN archive_id END AS archive_id, can_open_archive
        FROM records WHERE NOT EXISTS (
          SELECT 1 FROM terms WHERE NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(variants) v(word) WHERE strpos(body,word)>0))
        ORDER BY (SELECT count(*) FROM terms WHERE EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(variants) v(word) WHERE strpos(lower(normalize(title,NFKC)),word)>0)) DESC,
          project_name, kind, title, edition, scope, source_page, content, archive_id LIMIT $3`,
        [query.project_id?.trim() || null,JSON.stringify(groups),resultLimit+1]);
      return {items:rows.slice(0,resultLimit),truncated:rows.length>resultLimit};
    } catch (error) {
      if (error.code==='42501') throw new HttpError(403,'账号暂不能使用资料搜索','material_search_forbidden');
      throw error;
    }
  }, {repeatableReadOnly:true});
}
