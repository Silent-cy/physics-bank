#!/usr/bin/env node
/*
  一次性迁移：单份 custom.analysis -> 多页 custom.analyses[]（方案 B，2026-11-15）

  改版前：q.custom.analysis = { text, updatedAt, basedOn }
  改版后：q.custom.analyses = [ { id:'p1', text, updatedAt, basedOn }, ... ]
          q.custom.activeAnalysis = 'p1'          // 当前页 id；没有页时不写
          images[role=answer].page = 'p1'         // 答案截图归属页
  旧字段 custom.analysis 删除。没有解析的题 analyses=[]（解析栏显示空态 + 「＋ 新增页」）。

  用法：
    node agent/migrate-analyses.mjs --dry     # 只看计划
    node agent/migrate-analyses.mjs           # 执行（先备份、后原子写、再逐题校验）

  幂等：已经有 custom.analyses 的题直接跳过，重复跑安全。
*/
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = path.join(ROOT, 'data');
const STATE = path.join(DATA, 'state.json');
const DRY = process.argv.includes('--dry');

const readJSON = async (p) => JSON.parse(await fsp.readFile(p, 'utf8'));
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

function migrateQuestion(q) {
  const c = q.custom || (q.custom = {});
  if (Array.isArray(c.analyses)) return { changed: false, reason: 'already' };

  const old = c.analysis || null;
  const pages = [];
  if (old && typeof old.text === 'string' && old.text.trim()) {
    const page = { id: 'p1', text: old.text };
    if (old.updatedAt) page.updatedAt = old.updatedAt;
    if (old.basedOn) page.basedOn = old.basedOn;
    pages.push(page);
  }

  // 答案截图归属第一页（改版前库里若有 answer 图，都算第 1 页的）
  let imgs = 0;
  if (pages.length) {
    for (const im of (q.images || [])) {
      if (im && im.role === 'answer') { im.page = 'p1'; imgs++; }
    }
  }

  c.analyses = pages;
  if (pages.length) c.activeAnalysis = 'p1';
  else delete c.activeAnalysis;          // 无页时不留旧值
  delete c.analysis;
  return { changed: true, reason: pages.length ? 'with-analysis' : 'empty', imgs, textLen: pages[0] ? pages[0].text.length : 0 };
}

async function main() {
  const before = await readJSON(STATE);
  const qs = Array.isArray(before.questions) ? before.questions : [];
  const snapshot = new Map(qs.map((q) => [q.id, String((((q.custom || {}).analysis) || {}).text || '')]));

  let n = 0, empty = 0, imgs = 0, skipped = 0;
  for (const q of qs) {
    const r = migrateQuestion(q);
    if (!r.changed) { skipped++; continue; }
    n++;
    if (r.reason === 'empty') empty++;
    imgs += r.imgs || 0;
  }

  console.log(`计划：${qs.length} 题，需迁移 ${n} 题（有解析 ${n - empty} / 空解析 ${empty}），已是新格式 ${skipped} 题`);
  console.log(`答案截图加归属：${imgs} 张`);
  if (DRY) {
    console.log('\n--dry：未写盘。样例：');
    const s = qs.find((q) => (q.custom.analyses || []).length);
    console.log(JSON.stringify({ id: s.id, analyses: s.custom.analyses.map((p) => ({ id: p.id, len: p.text.length, basedOn: p.basedOn })), active: s.custom.activeAnalysis }, null, 1).slice(0, 500));
    return;
  }

  // 先备份再原子写
  const bak = path.join(DATA, 'backups', `state-${stamp()}-before-analyses-array.json`);
  await fsp.mkdir(path.dirname(bak), { recursive: true });
  await fsp.writeFile(bak, JSON.stringify(before, null, 2), 'utf8');
  console.log(`\n已备份原 state -> ${path.relative(ROOT, bak)}`);

  const tmp = STATE + '.tmp-' + process.pid;
  await fsp.writeFile(tmp, JSON.stringify(before, null, 2), 'utf8');
  await fsp.rename(tmp, STATE);

  // 逐题校验：文字一字不差、旧字段清干净
  const after = await readJSON(STATE);
  const errs = [];
  if (after.questions.length !== qs.length) errs.push(`题数 ${qs.length} -> ${after.questions.length}`);
  for (const q of after.questions) {
    const orig = snapshot.get(q.id) || '';
    const pages = (q.custom && q.custom.analyses) || [];
    const now = (pages[0] && pages[0].text) || '';
    if (orig !== now) errs.push(`${q.id} 解析文字不一致（${orig.length} -> ${now.length}）`);
    if (q.custom && Object.prototype.hasOwnProperty.call(q.custom, 'analysis')) errs.push(`${q.id} 旧字段未删除`);
    if (!Array.isArray(q.custom && q.custom.analyses)) errs.push(`${q.id} 缺 analyses[]`);
    if (pages.length && q.custom.activeAnalysis !== 'p1') errs.push(`${q.id} 当前页不对`);
  }
  const left = JSON.stringify(after).match(/"analysis"\s*:/g) || [];
  console.log(`校验：${after.questions.length} 题，问题 ${errs.length} 条，全文残留 "analysis": ${left.length} 处（顶层 analysisFormat 不算）`);
  if (errs.length) { console.error(errs.slice(0, 10).join('\n')); process.exitCode = 1; }
  else console.log('✅ 迁移完成，解析文字逐题一致');
}

main().catch((e) => { console.error('迁移失败：', e); process.exitCode = 1; });
