#!/usr/bin/env node
/*
  知识点树四层改造：册 → 章 → 节 → 考点（2026-11-28）

  做三件事：
    1. 新建 taxonomy.sections 组：125 个节（从 topics 移出，id 不变，带 parent=章/order/code）
    2. topics 组只留 52 个主题考点；parent 从章 id 改为节 id（按语义草案）
    3. 题目标签 tags.topics 一字不动（只引用主题考点，节级考点原本 0 题）

  ★ 幂等：sections 组已存在则跳过；考点 parent 已是节 id 则不覆盖（保留用户手动归纳）
  ★ 一次 PUT /api/state（一次备份、rev +1、一次广播）
  ★ UTF-8 Buffer 收发（latin1 / 分块 toString 会写坏中文，见数据结构文档 §9.2）

  预览：node agent/migrate-sections4.mjs
  落库：node agent/migrate-sections4.mjs --apply
*/
import http from 'node:http';

const APPLY = process.argv.includes('--apply');
const PORT = Number(process.env.WB_PORT || 8788);
const HOST = '127.0.0.1';

/* 52 主题考点 → 教材节（语义草案，已获用户确认） */
const TOPIC_TO_SECTION = {
  t01: 's02-02', t46: 's02-01', t44: 's01-01', xmwenxmyaxt3: 's01-03', t34: 's04-04',
  t32: 's02-01',   // 力学实验与数据处理 → 必修一第2章实验节
  t06: 's03-05', t05: 's04-03', xmwenx91m69k: 's04-03', t43: 's04-03', t45: 's04-03', t42: 's04-06',
  xmw94l7zm8d15: 's05-01', t35: 's05-01', t36: 's05-04', t37: 's05-04', t38: 's05-04',
  t02: 's05-02', t39: 's05-02', t40: 's05-02', t03: 's05-04',
  t04: 's06-01', t41: 's06-04', xmwhy7cph2153: 's06-02',
  t07: 's07-02', xmwhtov299685: 's07-04',
  t08: 's08-01', t09: 's08-03', t10: 's08-04', t11: 's08-04', xmw97pvgjef08: 's08-02',
  t17: 's09-03', t18: 's10-04', t19: 's10-05',
  t20: 's11-01', t33: 's11-05',
  t12: 's14-02', t13: 's14-03', t14: 's14-05',
  t15: 's15-01', t16: 's16-01',
  t25: 's17-01', t26: 's17-03',
  t21: 's19-01', t22: 's19-03',
  t23: 's20-01', t24: 's21-01',
  t27: 's24-01', t28: 's26-02',
  t29: 's27-02', t30: 's27-04', t31: 's28-01',
};

function req(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const r = http.request({ host: HOST, port: PORT, path, method,
      headers: data ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length } : {} },
      res => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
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

const st = (await req('/api/state')).body;
if (!st || !st.questions) { console.error('读 state 失败'); process.exit(1); }
const tax = st.taxonomy = st.taxonomy || {};
const allTopics = tax.topics.terms;
const sections = allTopics.filter((t) => t.kind === 'section');
const themes = allTopics.filter((t) => !t.kind);
const log = { sectionsAdded: 0, reparent: 0, skipped: 0 };

/* 1. 新建 sections 组（幂等：已存在跳过） */
if (!tax.sections) {
  tax.sections = {
    label: '教材节',
    hint: '人教版 2019 版各章下的节；册 → 章 → 节 → 考点四层中的第三层',
    terms: sections.map((s) => ({
      id: s.id, name: s.name, parent: s.parent, order: s.order,
      code: `${s.id.slice(1, 3)}-${s.id.slice(4)}`,   // s02-03 → 02-03
      kind: 'section',
    })).sort((a, b) => a.id.localeCompare(b.id)),
  };
  log.sectionsAdded = tax.sections.terms.length;
} else log.skipped++;

/* 2. topics 组只留主题考点；parent 改为节 id */
const secIds = new Set(sections.map((s) => s.id));
tax.topics.terms = themes.map((t) => {
  const sid = TOPIC_TO_SECTION[t.id];
  if (sid && secIds.has(sid) && t.parent !== sid) {
    t.parent = sid;
    t.order = 90;   // 排在节后（主题考点编号统一 90）
    log.reparent++;
  } else log.skipped++;
  return t;
});

/* 3. 断言：题目标签引用的 id 都还在 topics 组 */
const topicIds = new Set(tax.topics.terms.map((t) => t.id));
const referenced = new Set(st.questions.flatMap((q) => (q.tags || {}).topics || []));
const lost = [...referenced].filter((id) => !topicIds.has(id));
if (lost.length) { console.error('❌ 题目标签引用丢失:', lost.join(',')); process.exit(1); }

console.log(`\n【四层结构迁移 ${APPLY ? '· 落库' : '· 预览'}】`);
console.log(`新建 sections 组: ${log.sectionsAdded} 节`);
console.log(`主题考点 parent 改为节: ${log.reparent} / ${themes.length}`);
console.log(`跳过（已存在）: ${log.skipped}`);
console.log(`topics 组: ${allTopics.length} → ${tax.topics.terms.length}（主题考点）`);
console.log(`题目标签引用校验: ${referenced.size} 个 id 全部仍在 topics 组 ✓`);
console.log(`四层节点: 册6 / 章${tax.chapters.terms.length} / 节${(tax.sections.terms || []).length} / 考点${tax.topics.terms.length}`);

if (!APPLY) { console.log('\n（预览，未写库）'); process.exit(0); }
const actual = log.sectionsAdded + log.reparent;
if (!actual) { console.log('\n（无改动，不写库）'); process.exit(0); }
const res = await req('/api/state', 'PUT', Object.assign({}, st, { _rev: st.rev }));
if (res.status !== 200) { console.error(`写入失败 ${res.status}`, JSON.stringify(res.body).slice(0, 300)); process.exit(1); }
console.log(`\n✅ 一次写入：rev ${st.rev} → ${res.body.rev}`);
