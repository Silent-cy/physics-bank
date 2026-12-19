#!/usr/bin/env node
/*
  高中物理知识点树 · 层级改造迁移（3 层：册 → 章 → 考点；不做「节」）
  2026-11-25

  ★ 只读预览：node agent/migrate-tree.mjs
  ★ 落库：    node agent/migrate-tree.mjs --apply

  设计：
    - 一次 PUT /api/state 写入（一次备份、rev +1、一次广播），不逐题写
    - 完全幂等：字段已存在就不覆盖 —— 用户后续手动归纳的 parent、手动改的章名都不会被冲掉
    - 可扩展：新增章/考点/其它教材目录时，重跑本脚本只补缺失字段，不动已有值

  做四件事：
    1. 三处章名改名（保留「必修X 第Y章」前缀，只换后半段）；c18 并入 c22（id 不复用）
    2. chapters 词条加 book(b1/b2/b3/x1/x2/x3) / code(如 B1-2) / order
    3. topics 词条加 parent(chapter id) / order；6 处存疑考点 parent 留空，交用户在页面手动归纳
    4. 题目加 primaryTopic：仅「恰好 1 个 topic」的题自动填；多 topic / 无 topic 留空
*/
import http from 'node:http';

const APPLY = process.argv.includes('--apply');
const PORT = Number(process.env.WB_PORT || 8788);
const HOST = '127.0.0.1';

/* ---------- 章 → 册 / code（人教版章号）---------- */
const BOOKS = {
  b1: { label: '必修一', prefix: 'B1', start: 1 },
  b2: { label: '必修二', prefix: 'B2', start: 5 },
  b3: { label: '必修三', prefix: 'B3', start: 9 },
  x1: { label: '选必一', prefix: 'X1', start: 1 },
  x2: { label: '选必二', prefix: 'X2', start: 1 },
  x3: { label: '选必三', prefix: 'X3', start: 1 },
};
const CN_NUM = {
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10,
  '十一': 11, '十二': 12, '十三': 13, '十四': 14, '十五': 15,
};
const BOOK_OF_NAME = { '必修一': 'b1', '必修二': 'b2', '必修三': 'b3', '选必一': 'x1', '选必二': 'x2', '选必三': 'x3' };

/* ---------- 三处改名（保留前缀，只换后半段）---------- */
const RENAMES = {
  c19: { from: '磁场', to: '安培力与洛伦兹力' },
  c27: { from: '原子结构', to: '原子结构和波粒二象性' },
};
const MERGE_AWAY = new Set(['c18']);   // 并入 c22，id 不复用

/* ---------- 52 考点 → 章映射；6 处存疑留空 ---------- */
const TOPIC_PARENT = {
  t01: 'c02', t02: 'c05', t03: 'c05', t04: 'c06', t05: 'c04',
  t06: 'c03', t07: 'c07', t08: 'c08', t09: 'c08', t10: 'c08',
  t11: 'c08', t12: 'c14', t13: 'c14', t14: 'c14', t15: 'c15',
  t16: 'c16', t17: 'c09', t20: 'c11',
  t21: 'c19', t22: 'c19', t23: 'c20', t24: 'c21', t25: 'c17',
  t26: 'c17', t28: 'c26', t29: 'c27', t30: 'c27', t31: 'c28',
  xmw94l7zm8d15: 'c05', xmw97pvgjef08: 'c08', xmwenx91m69k: 'c04',
  xmwenxmyaxt3: 'c01', t35: 'c05', t36: 'c05', t37: 'c05', t38: 'c05',
  t39: 'c05', t40: 'c05', t41: 'c06', t42: 'c04', t43: 'c04',
  t44: 'c01', t45: 'c04', t46: 'c02', xmwhtov299685: 'c07',
  xmwhy7cph2153: 'c06',
};
/* 存疑：本轮不归纳，parent 留空，交页面手动归纳 */
const UNSURE = new Set(['t18', 't19', 't27', 't32', 't33', 't34']);

/* ---------- HTTP 工具 ---------- */
function req(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    // ★ 必须显式转 UTF-8 Buffer：http.request.write(string) 默认按 latin1 编码，
    //   中文会变成 U+FFFD 损坏（曾因此在迁移中把「成/止」等字写坏 10 道题）
    const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const r = http.request({ host: HOST, port: PORT, path, method,
      headers: data ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length } : {} },
      res => {
        // ★ 必须 Buffer.concat 后一次性 toString：分块中文跨包边界时逐块 toString 会产生 U+FFFD
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let j; try { j = JSON.parse(text); } catch { j = text; }
          resolve({ status: res.statusCode, body: j });
        });
      });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

/* 从章名解析册与章序号，返回 { book, code, order } 或 null */
function parseChapter(name) {
  const m = /^(必修[一二三]|选必[一二三])\s+第([一二三四五六七八九十]+)章\s+(.+)$/.exec(String(name || ''));
  if (!m) return null;
  const book = BOOK_OF_NAME[m[1]];
  const chNo = CN_NUM[m[2]];
  if (!book || !chNo) return null;
  const b = BOOKS[book];
  return { book, code: `${b.prefix}-${chNo}`, order: chNo - b.start + 1 };
}

const st = (await req('/api/state')).body;
if (!st || !st.questions) { console.error('读 state 失败（服务没在跑？）'); process.exit(1); }

const chapters = st.taxonomy.chapters.terms;
const topics = st.taxonomy.topics.terms;
const questions = st.questions;
const log = { rename: [], mergeAway: [], chapterMeta: 0, topicParent: 0, primary: 0, skipped: [] };

/* 1. 改名 + 删 c18 */
for (const c of chapters) {
  if (RENAMES[c.id]) {
    const r = RENAMES[c.id];
    if (String(c.name).endsWith(r.from)) {
      c.name = String(c.name).replace(new RegExp(r.from + '$'), r.to);
      log.rename.push(`${c.id} → ${c.name}`);
    } else log.skipped.push(`${c.id} 章名已是 ${c.name}`);
  }
}
const before = chapters.length;
st.taxonomy.chapters.terms = chapters.filter(c => !MERGE_AWAY.has(c.id));
log.mergeAway = chapters.filter(c => MERGE_AWAY.has(c.id)).map(c => c.id);

/* 2. chapters 元数据（只补缺失） */
for (const c of st.taxonomy.chapters.terms) {
  if (c.book && c.code && c.order != null) { log.skipped.push(`${c.id} 元数据已存在`); continue; }
  const meta = parseChapter(c.name);
  if (!meta) { log.skipped.push(`${c.id} 名称无法解析，跳过元数据（可手动补）`); continue; }
  if (!c.book) c.book = meta.book;
  if (!c.code) c.code = meta.code;
  if (c.order == null) c.order = meta.order;
  log.chapterMeta++;
}

/* 3. topics parent / order（只补缺失；存疑留空并记录） */
const byParent = {};
for (const t of topics) {
  if (t.parent) { log.skipped.push(`${t.id} parent 已存在`); continue; }
  if (UNSURE.has(t.id)) { log.skipped.push(`${t.id} 存疑，parent 留空`); continue; }
  const p = TOPIC_PARENT[t.id];
  if (!p) { log.skipped.push(`${t.id} 无映射，parent 留空`); continue; }
  t.parent = p;
  log.topicParent++;
}
for (const t of topics) {
  if (!t.parent) continue;
  if (t.order != null) continue;
  byParent[t.parent] = (byParent[t.parent] || 0) + 1;
  t.order = byParent[t.parent];
}

/* 4. primaryTopic：恰好 1 个 topic 的题才填；已填不覆盖 */
for (const q of questions) {
  if (q.primaryTopic) { log.skipped.push(`${q.id} primaryTopic 已存在`); continue; }
  const ts = (q.tags || {}).topics || [];
  if (ts.length === 1) { q.primaryTopic = ts[0]; log.primary++; }
}

/* ---------- 报告 ---------- */
console.log(`\n【知识点树迁移 ${APPLY ? '· 落库' : '· 预览（未写）'}】`);
console.log(`改名: ${log.rename.length}  ${log.rename.join(' ; ')}`);
console.log(`并入删除: ${log.mergeAway.join(',') || '(无)'}  → ${before - log.mergeAway.length} 章`);
console.log(`章元数据补齐: ${log.chapterMeta}`);
console.log(`考点 parent 补齐: ${log.topicParent} | 存疑留空: ${UNSURE.size} (${[...UNSURE].join(',')})`);
console.log(`primaryTopic 自动填: ${log.primary} 题`);
console.log(`跳过（已存在/存疑/无映射）: ${log.skipped.length}`);
const emptyParent = topics.filter(t => !t.parent).length;
const noPrimary = questions.filter(q => !q.primaryTopic).length;
console.log(`\n迁移后: parent 为空的考点 ${emptyParent} | 无 primaryTopic 的题 ${noPrimary}`);
const bookCount = {};
for (const c of st.taxonomy.chapters.terms) bookCount[c.book || '(未分册)'] = (bookCount[c.book || '(未分册)'] || 0) + 1;
console.log(`册分布: ${JSON.stringify(bookCount)}`);

if (!APPLY) { console.log('\n（预览模式，未写库；加 --apply 才落盘）'); process.exit(0); }

/* 幂等：没有任何实际改动就不写（rev 不变、不产生多余备份） */
const actualChanges = log.rename.length + log.mergeAway.length + log.chapterMeta + log.topicParent + log.primary;
if (!actualChanges) {
  console.log('\n（已是最新状态，无改动，不写库；rev 不变）');
  process.exit(0);
}

/* 一次 PUT 写入 */
const res = await req('/api/state', 'PUT', Object.assign({}, st, { _rev: st.rev }));
if (res.status !== 200) {
  console.error(`写入失败 HTTP ${res.status}:`, JSON.stringify(res.body).slice(0, 300));
  process.exit(1);
}
console.log(`\n✅ 已一次写入：rev ${st.rev} → ${res.body.rev}（一次备份 / 一次广播）`);
