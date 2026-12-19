#!/usr/bin/env node
/*
  物理题库 · AI / 命令行数据通道
  直接读写 ../data/state.json 这个明文文件；服务在跑时页面 1~2 秒内自动刷新。
  每次写入前自动备份到 data/backups/，默认保留最近 100 份（旧值 20 会让每次写入都删文件，批量评分时频繁触发删除确认；
  每份约 1.2 MB，100 份约 120 MB）。
  写答案解析前：读 docs/给AI的接手指引.md §8（硬约束）+ 顶层 analysisFormat.file（当前格式标准，版本以数据登记为准）；
  ★ 尾注流程（2026-11-16 改，方案 B）：写完一批 → 问用户确认实际模型 → 用 stamp-final 统一盖章。
    analysis 命令不代写尾注（只提醒缺尾注）；stamp-final 按批次把确认的模型写进各题最后一页，
    并同步台账该批 model，供 lint 校验。
  ★ 2026-11-15 起解析改为多页：custom.analyses[]（每项 { id, text, updatedAt, basedOn }），
    custom.activeAnalysis 记当前页 id；旧字段 custom.analysis 已删除，不要再用。
    analysis --page N 写第 N 页（1-based，不够就补空白页），--page new 追加一页；
    不传 --page 写当前活动页。答案截图用 images[].page 记归属页。
   ★ 2026-12-05 起 analysis 落盘前自动跑流程校验（agent/analysis-check.mjs，
     纯函数、不改库）：R1 结论集合 vs 正文判定、R2 读数是否代回、R3 电路是否走线，
     打印 [流程校验]。默认只告警；--strict 有 FAIL 即拒写；--no-check 跳过。
     规则与【校验】行写法见 docs/答案解析格式标准-v0.1.4.md §5.6.1；
     批量巡检用 agent/analysis-qa.mjs lint --ids "…" --flow（--flow 放末尾）。

  用法（在 physics-bank/ 目录下）：
    node agent/wb.mjs stats
    node agent/wb.mjs list --tag "topics=动能定理,methods=多物体动能定理" --min-quality 4 --min-difficulty 3.5
    node agent/wb.mjs show q_20261108_007
    node agent/wb.mjs rate q_20261108_007 --difficulty 3.5 --quality 4.2
    node agent/wb.mjs set-rubric --version v0.5 --file docs/评分标准-修订/评分标准-v0.5.md --anchor-set A1
    node agent/wb.mjs anchor list
    node agent/wb.mjs anchor set q_20261108_007 --axis quality --level 4
    node agent/wb.mjs anchor clear --axis quality --level 4
    node agent/wb.mjs pending --batch 20
    node agent/wb.mjs pending --batch 20 --index 1 --out data/_pending-1.json
    node agent/wb.mjs recalibrate --file data/_pending-1.json            # 只预览 diff
    node agent/wb.mjs recalibrate --file data/_pending-1.json --apply    # 一次写入
    node agent/wb.mjs transcript q_20261108_007 --file D:/tmp/transcript.json
    node agent/wb.mjs dupes                       # 全库按题干文字查重
    node agent/wb.mjs dupes q_20261108_007        # 只查这一题和谁像
    node agent/wb.mjs analysis q_20261108_007 --page 2 --file D:/tmp/analysis.txt
    node agent/wb.mjs analysis q_20261108_007 --page new --file D:/tmp/analysis.txt   # 追加一页
    node agent/wb.mjs stamp-final D01 --model "Hy4 flash"    # 批末确认模型后统一盖尾注
    node agent/wb.mjs note q_20261108_007 --text "好在多物体不必拆内力" 
    node agent/wb.mjs note q_20261108_007 --append "补充：设问能暴露典型错误" 
    node agent/wb.mjs note q_20261108_007 --file D:/tmp/note.md
    node agent/wb.mjs source q_20261108_007 --text "2024 全国甲卷 第 25 题"
    node agent/wb.mjs title q_20261108_007 --text "传送带 · 多物体动能定理"
    node agent/wb.mjs tag q_20261108_007 --group topics --name 动能定理
    node agent/wb.mjs tag q_20261108_007 --group topics --name 动能定理 --remove
    node agent/wb.mjs add-term --group methods --name 全过程动能定理
    node agent/wb.mjs rename-term --group methods --name 单段运动 --to 单段运动（动能定理）
    node agent/wb.mjs add-group --key year --label 年份
    node agent/wb.mjs export --out D:/Desktop/题库导出.csv
    node agent/wb.mjs raw
*/
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { textPairs, textNeighbors, textOfQuestion, normText, TEXT_MIN_LEN }
  from '../lib/dedupe.mjs';
import {
  validate as batchValidate, applyChanges as batchApply, undoChanges as batchUndo,
  writeLog as batchWriteLog, readLog as batchReadLog, appendAudit as batchAudit,
  appliedResult as batchApplied, listActive as listActiveFn, listTrashed as listTrashedFn,
  newId as batchNewId, UNDO_MS as BATCH_UNDO_MS,
  isTrashed,
} from '../lib/batch.mjs';
import { checkState as healthCheck, groupIssues as healthGroup } from '../lib/health.mjs';
import { normScore } from '../lib/score.mjs';
import { writeAnalysisPage } from '../lib/analysis-page.mjs';
import { checkAnalysis, formatIssue } from './analysis-check.mjs';
import { backupPlan } from '../lib/backup-plan.mjs';
import { normalizeTranscript } from '../lib/transcript.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = path.join(ROOT, 'data');
const STATE = path.join(DATA, 'state.json');
const BACKUP = path.join(DATA, 'backups');
// 本地 state 快照保留份数（每份约 1.2 MB，100 份约 120 MB）
const SNAP_KEEP = 100;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = (argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--')) ? argv[++i] : true;
      if (opt[k] === undefined) opt[k] = v;
      else opt[k] = [].concat(opt[k], v);
    } else pos.push(a);
  }
  return { pos, opt };
}
const one = (v) => Array.isArray(v) ? v[v.length - 1] : v;
const now = () => new Date().toISOString();

async function read() { return JSON.parse(await fsp.readFile(STATE, 'utf8')); }
async function write(st) {
  await fsp.mkdir(BACKUP, { recursive: true });
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const hex = crypto.randomBytes(2).toString('hex');
  // 裁剪计划抽成纯函数（供测试独立验证「一次写入只多 1 份备份」）
  const existing = (await fsp.readdir(BACKUP)).filter((f) => f.startsWith('state-'));
  const plan = backupPlan(stamp, hex, existing, SNAP_KEEP);
  await fsp.copyFile(STATE, path.join(BACKUP, plan.name));
  for (const f of plan.wouldRemove) await fsp.rm(path.join(BACKUP, f)).catch(() => {});
  st.updatedAt = now();
  const tmp = STATE + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(st, null, 2), 'utf8');
  await fsp.rename(tmp, STATE);
}
function findQ(st, id) {
  const q = (st.questions || []).find((x) => x.id === id || x.title === id);
  if (!q) throw new Error(`找不到题目：${id}（用 list 看题号）`);
  return q;
}
/* 查重（文字层）。CLI 直接写 state.json，不走 /api/state，
   所以这里必须自己比一次，否则 AI 用 transcript 写入转录时永远看不到重复提醒。 */
function dupeHits(st, qid) {
  return qid ? textNeighbors(st, qid) : textPairs(st);
}
function printDupes(st, qid) {
  const hits = dupeHits(st, qid);
  if (!hits.length) return hits;
  console.log('\n⚠ 查重提示（题干文字相似）：');
  for (const p of hits.slice(0, 10)) {
    const lvl = p.score >= 0.92 ? '几乎一致' : '有点像';
    console.log(`   ${p.a} ↔ ${p.b}   相似度 ${(p.score * 100).toFixed(1)}%  ${lvl}`);
  }
  console.log('   请确认是不是同一道题录了两遍；程序不会自动删题。');
  return hits;
}
function termId(st, gk, name) {  const g = (st.taxonomy || {})[gk];
  if (!g) throw new Error(`没有这个类目组：${gk}（现有：${Object.keys(st.taxonomy || {}).join(', ')}）`);
  const t = (g.terms || []).find((x) => x.name === name || x.id === name);
  if (!t) throw new Error(`「${g.label || gk}」里没有「${name}」，先 add-term 加一个`);
  return t.id;
}
// normScore 已移到 lib/score.mjs（供测试独立 import），这里从那里引入

function tagLine(st, q) {
  return Object.keys(st.taxonomy || {}).map((gk) => {
    const names = ((q.tags || {})[gk] || []).map((id) => {
      const t = ((st.taxonomy[gk].terms) || []).find((x) => x.id === id);
      return t ? t.name : id;
    });
    return `${st.taxonomy[gk].label || gk}: ${names.join('、') || '—'}`;
  }).join(' | ');
}
function csvCell(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }

/* ---------------- 评分档案 / 锚点 / 待重评 ---------------- */
const AXES = (st) => Object.keys(st.scoring || {});
function rubricOf(st) {
  if (!st.rubric || typeof st.rubric !== 'object') {
    st.rubric = { version: 'v0', file: '', anchorSet: 'A0', anchors: {} };
  }
  const r = st.rubric;
  r.version = r.version || 'v0';
  r.anchorSet = r.anchorSet || 'A0';
  r.anchors = (r.anchors && typeof r.anchors === 'object') ? r.anchors : {};
  for (const k of AXES(st)) r.anchors[k] = (r.anchors[k] && typeof r.anchors[k] === 'object') ? r.anchors[k] : {};
  return r;
}
/* 所有被锁为锚点的题号（任何轴、任何刻度） */
function anchorQidSet(st) {
  const r = rubricOf(st), out = new Set();
  for (const axis of Object.values(r.anchors)) {
    for (const a of Object.values(axis || {})) if (a && a.qid) out.add(a.qid);
  }
  return out;
}
function ratedAxes(st, q) { return AXES(st).filter((k) => typeof q[k] === 'number'); }
/* 版本号只差补丁位（如 v0.5 与 v0.5.1）视为同一档：补丁级更新只改措辞/补充规范，
   不改变判据，因此不触发待重评。解析失败按「不同」处理，宁可多提示一次也不漏掉真变化。 */
function sameMinorVersion(a, b) {
  const minor = (v) => {
    const m = String(v == null ? '' : v).match(/^v?(\d+)\.(\d+)/);
    return m ? m[1] + '.' + m[2] : null;
  };
  const x = minor(a), y = minor(b);
  return x !== null && x === y;
}
/* 已评、且评分档案与当前 rubric 不一致 => 待重评。未评（全 null）不算，锚点题不算。
   版本比较只看主次号（major.minor），补丁位差异不算不一致；锚点集不同仍算。 */
function staleReason(st, q) {
  if (!ratedAxes(st, q).length) return null;
  if (anchorQidSet(st).has(q.id)) return null;
  const rw = (q.custom || {}).ratedWith;
  const r = rubricOf(st);
  if (!rw) return '没有评分档案（旧数据）';
  if (!sameMinorVersion(rw.version, r.version)) return `按 ${rw.version} 评的，当前 ${r.version}`;
  if (String(rw.anchorSet || '') !== String(r.anchorSet || '')) return `按锚点集 ${rw.anchorSet || '—'} 评的，当前 ${r.anchorSet}`;
  return null;
}
/* 锚点列表（v0.6.3 起）：每轴是一个数组，不限数量、不限整数分，可带 scope（章节 / 题型 / 考点）。
   旧版是 { "1": {qid,…}, … } 的 5 槽对象，读时统一归一成数组，方便平滑升级。 */
function anchorsOf(st, axis) {
  const r = rubricOf(st);
  const raw = (r.anchors || {})[axis];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([, a]) => a && a.qid)
      .map(([lv, a]) => ({ qid: a.qid, score: a.score, note: a.note || '', scope: a.scope || '', fromLevel: Number(lv) }));
  }
  return [];
}
/* 把某轴的锚点写回数组形态（顺手把旧的 5 槽对象就地升级） */
function setAnchors(st, axis, list) {
  const r = rubricOf(st);
  r.anchors = r.anchors || {};
  r.anchors[axis] = list;
}
function isAnchorLocked(st, qid, axis) {
  return anchorsOf(st, axis).some((a) => a.qid === qid);
}
function stampRated(st, q, extra) {
  const r = rubricOf(st);
  q.custom = q.custom || {};
  q.custom.ratedWith = Object.assign({
    version: r.version, anchorSet: r.anchorSet, at: now()
  }, extra || {});
}
function parsePositiveInt(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

const { pos, opt } = parseArgs(process.argv.slice(2));
const cmd = pos[0] || 'stats';

try {
  const st = await read();
  st.questions = st.questions || [];
  st.taxonomy = st.taxonomy || {};
  st.scoring = st.scoring || {};
  let changed = false;

  if (cmd === 'stats') {
    const qs = st.questions;
    const rated = qs.filter((q) => typeof q.quality === 'number');
    const avg = rated.length ? (rated.reduce((s, q) => s + q.quality, 0) / rated.length).toFixed(2) : '—';
    console.log(`题目总数     ${qs.length}`);
    console.log(`待整理       ${qs.filter((q) => q.status === 'inbox').length}`);
    console.log(`已归档       ${qs.filter((q) => q.status === 'archived').length}`);
    console.log(`已评质量     ${rated.length}（平均 ${avg}）`);
    console.log(`图片总数     ${qs.reduce((s, q) => s + (q.images || []).length, 0)}`);
    const rb = rubricOf(st);
    const stale = qs.filter((q) => staleReason(st, q));
    const anchors = anchorQidSet(st);
    console.log(`评分标准     ${rb.version}（锚点集 ${rb.anchorSet}）`);
    console.log(`待重评       ${stale.length}${stale.length ? `（按 20 题/批 -> ${Math.ceil(stale.length / 20)} 批，用 pending 看明细）` : ''}`);
    console.log(`锚点题       ${anchors.size} 道`);
    for (const k of AXES(st)) console.log(`  锚点 ${(st.scoring[k].label || k).padEnd(6)} ${Object.keys(rb.anchors[k] || {}).length}/5`);
    for (const [k, g] of Object.entries(st.taxonomy)) console.log(`${(g.label || k).padEnd(10)} ${(g.terms || []).length} 个词条`);
    for (const [k, c] of Object.entries(st.scoring)) console.log(`评分轴 ${c.label}(${k}) ${c.min}–${c.max}，分度 ${c.step}，${c.higher}`);
  }

  else if (cmd === 'list') {
    let arr = st.questions.slice();
    const tagSpec = one(opt.tag);
    if (tagSpec) for (const pair of String(tagSpec).split(',')) {
      const [gk, name] = pair.split('=').map((s) => s.trim());
      const id = termId(st, gk, name);
      arr = arr.filter((q) => ((q.tags || {})[gk] || []).includes(id));
    }
    for (const [k, c] of Object.entries(st.scoring)) {
      const lo = one(opt['min-' + k]), hi = one(opt['max-' + k]);
      if (lo !== undefined) arr = arr.filter((q) => typeof q[k] === 'number' && q[k] >= Number(lo));
      if (hi !== undefined) arr = arr.filter((q) => typeof q[k] === 'number' && q[k] <= Number(hi));
    }
    if (one(opt.q)) {
      const kw = String(one(opt.q)).toLowerCase();
      arr = arr.filter((q) => [q.id, q.title, q.source, q.note, tagLine(st, q)].join(' ').toLowerCase().includes(kw));
    }
    const limit = Number(one(opt.limit) || 40);
    console.log(`命中 ${arr.length} 题，显示前 ${Math.min(limit, arr.length)} 题：\n`);
    for (const q of arr.slice(0, limit)) {
      console.log(`${q.id}  ★${q.difficulty ?? '未评'}  质${q.quality ?? '未评'}  ${(q.title || q.source || '未命名').slice(0, 32)}`);
      console.log(`    ${tagLine(st, q)}`);
    }
  }

  else if (cmd === 'show') {
    const q = findQ(st, pos[1]);
    console.log(JSON.stringify(q, null, 2));
    const pages = (q.custom && Array.isArray(q.custom.analyses)) ? q.custom.analyses : [];
    console.log(`\n解析页：${pages.length} 页 | 当前 ${(q.custom || {}).activeAnalysis || '无'}`);
    pages.forEach((pg, i) => console.log(`  第 ${i + 1} 页 [${pg.id}] ${String(pg.text || '').length} 字 | ${String(pg.text || '').slice(0, 60).replace(/\n/g, ' ')}`));
    console.log('\n' + tagLine(st, q));
    for (const im of q.images || []) console.log('原图: ' + path.join(DATA, 'images', im.file));
  }

  else if (cmd === 'rate') {
    const q = findQ(st, pos[1]);
    let touched = 0;
    for (const [k, c] of Object.entries(st.scoring)) {
      const v = one(opt[k]);
      if (v === undefined) continue;
      if (isAnchorLocked(st, q.id, k) && opt['allow-anchor'] !== true) {
        throw new Error(`${q.id} 的${c.label}是锚点刻度，锁定后不能直接改（尺子不能自己动）；确需改先 anchor clear 或加 --allow-anchor`);
      }
      q[k] = normScore(st, k, v); touched++;
      console.log(`${c.label} -> ${q[k]}`);
    }
    const dimsRaw = one(opt.dims);
    const adjRaw = one(opt.adj);
    if (!touched && dimsRaw === undefined && adjRaw === undefined) {
      throw new Error('至少给一个分数或七维，例：--difficulty 3.5 --quality 4.2 --dims 0.8,0.9,0.7,0.6,0.4,0.8,0.5');
    }

    /* 七维达成度留痕（v0.6.2 起）：
       --dims 0.8,0.9,0.7,0.6,0.4,0.8,0.5   （①→⑦ 顺序，7 个 0–1）
       --adj 0.1                             （§1.5 微调，可省）
       写入 q.custom.qualityDims = { rubric, at, d[7], adj }。 */
    if (dimsRaw !== undefined || adjRaw !== undefined) {
      const defs = (st.scoring.quality && st.scoring.quality.dims) || [];
      if (!defs.length) throw new Error('state.scoring.quality.dims 未定义，无法记录七维');
      let arr = null;
      if (typeof dimsRaw === 'string' && dimsRaw.trim()) {
        const parts = String(dimsRaw).trim().split(/[,\s]+/).filter(Boolean);
        if (parts.every((p) => /^\d*\.?\d+$/.test(p))) {
          arr = parts.map(Number);
        } else {
          const obj = {};
          for (const p of parts) {
            const m = /^(?:d)?(\d+)\s*[=:]\s*(\d*\.?\d+)$/i.exec(p);
            if (!m) throw new Error('--dims 格式错误：用「0.8,0.9,…」或「d1=0.8,d2=0.9,…」；顺序为 ①→⑦');
            obj[Number(m[1])] = Number(m[2]);
          }
          arr = defs.map((_, i) => obj[i + 1]);
        }
      } else {
        const old = (q.custom && q.custom.qualityDims && q.custom.qualityDims.d) || null;
        if (!old) throw new Error('只给 --adj 时必须先有该题的七维数据，或同时给 --dims');
        arr = old.slice();
      }
      if (arr.length !== defs.length) {
        throw new Error(`--dims 需要 ${defs.length} 个值（①→⑦），收到 ${arr.length} 个`);
      }
      if (arr.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) {
        throw new Error('每个达成度必须是 0–1 的数字（可用 0.8 / 0.85 这种）');
      }
      const adj = adjRaw === undefined ? 0 : Number(adjRaw);
      if (!Number.isFinite(adj) || Math.abs(adj) > 0.3) throw new Error('--adj 应是 -0.3 ~ +0.3 的数字');
      q.custom = q.custom || {};
      const rounded = arr.map((v) => Math.round(v * 100) / 100);
      q.custom.qualityDims = {
        rubric: rubricOf(st).version,
        at: now(),
        d: rounded,
        adj: Math.round(adj * 100) / 100
      };
      touched++;
      const sum = defs.reduce((a, d, i) => a + d.max * rounded[i], 0) + q.custom.qualityDims.adj;
      if (typeof q.quality === 'number') {
        const diff = Math.abs(sum - q.quality);
        if (diff > 0.06) {
          console.warn(`⚠ 七维对账不一致：Σ(达成度×满分) + 微调 = ${sum.toFixed(2)}，质量分 = ${q.quality}（差 ${diff.toFixed(2)} > 0.06）`);
        } else {
          console.log(`七维对账：Σ ${sum.toFixed(2)} + 微调 ${q.custom.qualityDims.adj} ≈ 质量分 ${q.quality} ✓`);
        }
      } else {
        console.log(`七维已记录：Σ ${sum.toFixed(2)}（本题尚未打分）`);
      }
    }

    stampRated(st, q);
    q.updatedAt = now(); changed = true;
    console.log(`已记为 ${rubricOf(st).version} / 锚点集 ${rubricOf(st).anchorSet} 下的评分`);
  }

  /* 升级评分标准版本 / 换锚点集：只改 rubric 元信息，不动任何题目的分数；
     改完所有已评题的评分档案就对不上，自动进入待重评队列。 */
  else if (cmd === 'set-rubric') {
    const r = rubricOf(st);
    const version = one(opt.version), file = one(opt.file), anchorSet = one(opt['anchor-set']), note = one(opt.note);
    if (version === undefined && anchorSet === undefined && file === undefined && note === undefined) {
      throw new Error('至少给一项：--version v0.5 / --file <标准文件> / --anchor-set A1 / --note "…"');
    }
    const before = { version: r.version, anchorSet: r.anchorSet, file: r.file || '' };
    if (typeof version === 'string' && version.trim()) r.version = version.trim();
    if (typeof file === 'string' && file.trim()) r.file = file.trim().replace(/\\/g, '/');
    if (typeof anchorSet === 'string' && anchorSet.trim()) r.anchorSet = anchorSet.trim();
    if (typeof note === 'string') r.note = note;
    else if (r.anchorSet !== before.anchorSet) {
      const total = AXES(st).reduce((a, k) => a + anchorsOf(st, k).length, 0);
      r.note = `锚点集 ${r.anchorSet}：以已锁定的 ${total} 个锚点题为参照落档；未设锚点的章节 / 题型仍按判据文字描述粗评。`;
    }
    r.updatedAt = now();
    changed = true;
    const stale = st.questions.filter((q) => staleReason(st, q));
    console.log('评分标准：' + r.version + '  锚点集：' + r.anchorSet);
    if (r.file) console.log('标准文件：' + r.file);
    console.log(`变更：${before.version}/${before.anchorSet} -> ${r.version}/${r.anchorSet}`);
    console.log(`已评题目中待重评：${stale.length} 题（用 pending 切批，用 recalibrate 批量写回）`);
  }

  /* 锚点题维护：锚点题定义刻度，锁定后不参与重评、也不允许直接 rate。 */
  else if (cmd === 'anchor') {
    const r = rubricOf(st);
    const sub = pos[1] || 'list';
    const axis = one(opt.axis);
    const level = one(opt.level);

    if (sub === 'list') {
      console.log(`评分标准 ${r.version} / 锚点集 ${r.anchorSet}${r.note ? '  — ' + r.note : ''}`);
      for (const k of AXES(st)) {
        const cfg = st.scoring[k];
        const list = anchorsOf(st, k);
        console.log(`\n【${cfg.label}】${list.length} 个锚点${list.length ? '' : '（未设）'}`);
        if (!list.length) continue;
        const sorted = list.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
        for (const a of sorted) {
          const sc = a.score != null ? `${a.score}${cfg.unit || ''}` : '未记分';
          const scope = a.scope ? ` [${a.scope}]` : '';
          const note = a.note ? `  ${a.note}` : '';
          const lev = a.fromLevel ? `（原 ${a.fromLevel} 刻度槽）` : '';
          console.log(`  ${a.qid}  ${String(sc).padEnd(6)}${scope}${lev}${note}`);
        }
      }
      console.log('\n提示：锚点不限数量、不要求整数分；可按章节 / 题型用 --scope 区分。设完跑 set-rubric --anchor-set A1 让已评题进入待重评。');
      changed = false;
    }
    else if (sub === 'set') {
      const q = findQ(st, pos[2]);
      if (!AXES(st).includes(String(axis))) throw new Error(`--axis 必须是：${AXES(st).join(' / ')}`);
      if (one(opt.level) !== undefined) {
        throw new Error('--level（1–5 刻度槽）在 v0.6.3 已取消：锚点不再绑刻度，改用 --score 3.4（可任意小数）+ --scope "计算题/牛顿运动定律"');
      }
      const cur = q[axis];
      if (typeof cur !== 'number') throw new Error(`${q.id} 还没有${st.scoring[axis].label}分，先用 rate 打分再设为锚点`);
      const scoreRaw = one(opt.score);
      const score = scoreRaw === undefined ? cur : Number(scoreRaw);
      if (!Number.isFinite(score)) throw new Error('--score 必须是数字（不要求整数，例如 3.4 / 2.5）');
      const lo = st.scoring[axis].min ?? 0, hi = st.scoring[axis].max ?? 5;
      if (score < lo || score > hi) throw new Error(`--score 必须落在 ${lo}–${hi}`);
      const note = String(one(opt.note) || '');
      const scope = String(one(opt.scope) || '');
      const list = anchorsOf(st, axis).filter((a) => a.qid !== q.id);   // 重复 set 即更新，不会重复添加
      list.push({ qid: q.id, score, note, scope, at: now() });
      setAnchors(st, axis, list);
      changed = true;
      const scopeTxt = scope ? ` · ${scope}` : '';
      console.log(`已把 ${q.id} 加为【${st.scoring[axis].label}】锚点（${score}${st.scoring[axis].unit || ''}${scopeTxt}）`);
      console.log(`该轴现有 ${list.length} 个锚点（不限数量，也不要求整数分）。`);
      if (Math.abs(score - cur) > 0.001) {
        console.log(`⚠ 锚点分 ${score} 与题目实际分 ${cur} 不一致：参照时按 ${score} 理解，建议把题目分也改成 ${score}。`);
      }
      console.log('这一步不改变 anchorSet；全部设完后跑 set-rubric --anchor-set A1 触发全库待重评。');
    }
    else if (sub === 'clear') {
      if (!AXES(st).includes(String(axis))) throw new Error(`--axis 必须是：${AXES(st).join(' / ')}`);
      const qid = one(opt.qid) || pos[2];
      const list = anchorsOf(st, axis);
      if (qid) {
        const next = list.filter((a) => a.qid !== qid);
        if (next.length === list.length) throw new Error(`${qid} 不是【${st.scoring[axis].label}】的锚点`);
        setAnchors(st, axis, next);
        console.log(`已移除 ${qid} 的【${st.scoring[axis].label}】锚点（剩 ${next.length} 个）`);
      } else {
        setAnchors(st, axis, []);
        console.log(`已清空【${st.scoring[axis].label}】的全部锚点（原 ${list.length} 个）`);
      }
      changed = true;
    }
    else throw new Error('用法：anchor list [--axis quality] | anchor set <题号> --axis quality [--score 3.4] [--note "…"] [--scope "计算题/牛顿运动定律"] | anchor clear --axis quality [--qid <题号>]');
  }

  /* 列出待重评题目并切批。默认只打印，不写盘。 */
  else if (cmd === 'pending') {
    const batchSize = parsePositiveInt(one(opt.batch), 20);
    const axisFilter = one(opt.axis) ? String(one(opt.axis)) : null;
    if (axisFilter && !AXES(st).includes(axisFilter)) throw new Error(`--axis 必须是：${AXES(st).join(' / ')}`);

    const stale = [];
    const unrated = [];
    for (const q of st.questions) {
      const reason = staleReason(st, q);
      if (reason) {
        if (axisFilter && typeof q[axisFilter] !== 'number') continue;
        stale.push({ q, reason });
      } else if (!ratedAxes(st, q).length) unrated.push(q);
    }
    const batches = [];
    for (let i = 0; i < stale.length; i += batchSize) batches.push(stale.slice(i, i + batchSize));

    const r = rubricOf(st);
    console.log(`评分标准 ${r.version} / 锚点集 ${r.anchorSet}`);
    console.log(`待重评 ${stale.length} 题，按 ${batchSize} 题/批 -> ${batches.length} 批；另有未评 ${unrated.length} 题（走正常评分，不进重评队列）`);
    if (anchorQidSet(st).size) console.log(`锚点题 ${anchorQidSet(st).size} 道已排除（锚点题不参与重评）`);

    const idxOpt = one(opt.index);
    if (idxOpt !== undefined) {
      const n = Number(idxOpt);
      if (!Number.isInteger(n) || n < 1 || n > batches.length) throw new Error(`--index 必须在 1–${Math.max(1, batches.length)}`);
      const items = batches[n - 1].map(({ q, reason }) => {
        const row = {
          id: q.id,
          title: q.title || '',
          source: q.source || '',
          images: (q.images || []).map((im) => im.file),
          old: Object.fromEntries(AXES(st).map((k) => [k, q[k] ?? null])),
          ratedWith: (q.custom || {}).ratedWith || null,
          reason
        };
        // 留好待填字段：把新分写在这里（null 表示这一轴不动）
        for (const k of AXES(st)) row[k] = null;
        row.note = '';
        return row;
      });
      const out = { rubric: r.version, anchorSet: r.anchorSet, batch: n, batchSize, totalBatches: batches.length, totalPending: stale.length, items };
      const json = JSON.stringify(out, null, 2);
      if (typeof one(opt.out) === 'string') {
        const f = String(one(opt.out));
        await fsp.mkdir(path.dirname(path.resolve(f)), { recursive: true });
        await fsp.writeFile(f, json + '\n', 'utf8');
        console.log(`第 ${n}/${batches.length} 批（${items.length} 题）已写出 -> ${f}`);
      } else {
        console.log(json);
      }
    } else {
      batches.forEach((b, i) => {
        console.log(`\n第 ${i + 1}/${batches.length} 批（${b.length} 题）`);
        for (const { q, reason } of b) {
          const sc = AXES(st).map((k) => `${st.scoring[k].label} ${q[k] ?? '未评'}`).join(' / ');
          console.log(`  ${q.id}  ${sc}  — ${reason}`);
        }
      });
      if (stale.length) console.log(`\n取某批清单：node agent/wb.mjs pending --batch ${batchSize} --index 1 --out data/_pending-1.json`);
    }
    changed = false;
  }

  /* 把「题号 -> 新分数」清单批量写回。默认只预览 diff；加 --apply 才落盘（一次写入、只 1 份备份）。 */
  else if (cmd === 'recalibrate') {
    const file = one(opt.file);
    if (typeof file !== 'string') throw new Error('需要 --file <清单 JSON 路径>');
    let data;
    try { data = JSON.parse(await fsp.readFile(file, 'utf8')); }
    catch (e) { throw new Error('清单读不出来：' + e.message); }
    if (!data || !Array.isArray(data.items) || !data.items.length) throw new Error('清单必须有非空 items 数组');
    const r = rubricOf(st);
    // 版本护栏：清单是按哪版切的批，就必须在哪版下应用，防止拿旧批清单写到新标准上
    if (String(data.rubric || '') !== String(r.version)) {
      throw new Error(`清单是给 ${data.rubric || '(未标)'} 的，当前标准是 ${r.version}；请重新 pending 切批`);
    }
    if (String(data.anchorSet || '') !== String(r.anchorSet || '')) {
      throw new Error(`清单是给锚点集 ${data.anchorSet || '(未标)'} 的，当前是 ${r.anchorSet}；请重新 pending 切批`);
    }

    const plan = [];
    const problems = [];
    const seen = new Set();
    for (const it of data.items) {
      if (!it || typeof it.id !== 'string') { problems.push('清单里有条目缺 id'); continue; }
      if (seen.has(it.id)) { problems.push(`${it.id} 在清单里重复`); continue; }
      seen.add(it.id);
      let q;
      try { q = findQ(st, it.id); } catch (e) { problems.push(e.message); continue; }
      if (isAnchorLocked(st, q.id, 'quality') || isAnchorLocked(st, q.id, 'difficulty')) {
        problems.push(`${q.id} 是锚点题，不能通过 recalibrate 改分（尺子不能自己动）`); continue;
      }
      const row = { q, changes: [] };
      for (const k of AXES(st)) {
        if (it[k] === undefined || it[k] === null) continue;
        if (isAnchorLocked(st, q.id, k)) { problems.push(`${q.id} 的${st.scoring[k].label}是锚点刻度，不能改`); continue; }
        const nv = normScore(st, k, it[k]);
        const ov = typeof q[k] === 'number' ? q[k] : null;
        if (ov !== nv) row.changes.push({ axis: k, label: st.scoring[k].label, from: ov, to: nv, note: it.note || it[`${k}Note`] || '' });
      }
      if (row.changes.length) plan.push(row);
    }
    if (problems.length) {
      console.log('发现以下问题，本次不做任何写入：');
      for (const p of problems) console.log('  ✗ ' + p);
      process.exitCode = 1;
      changed = false;
    } else if (!plan.length) {
      console.log('清单里的分数与现有一致，无需改动。');
      changed = false;
    } else {
      console.log(`将修改 ${plan.length} 题（共 ${plan.reduce((a, x) => a + x.changes.length, 0)} 个轴值）：`);
      for (const { q, changes } of plan) {
        for (const c of changes) console.log(`  ${q.id}  ${c.label}  ${c.from ?? '未评'} -> ${c.to}${c.note ? '   // ' + c.note : ''}`);
      }
      if (opt.apply !== true) {
        console.log('\n以上是预览，未写入。确认无误后加 --apply 落盘（一次写入、只 1 份备份）。');
        changed = false;
      } else {
        for (const { q, changes } of plan) {
          q.custom = q.custom || {};
          // 留痕：上一次的分数与档案，便于回滚核对
          q.custom.prevScore = Object.assign({}, q.custom.prevScore || {}, {
            quality: q.quality ?? null, difficulty: q.difficulty ?? null,
            ratedWith: q.custom.ratedWith || null, at: now()
          });
          for (const c of changes) q[c.axis] = c.to;
          const noteText = changes.map((c) => c.note).filter(Boolean).join('；');
          if (noteText) q.custom.ratingNote = noteText.slice(0, 200);
          stampRated(st, q);
          q.updatedAt = now();
        }
        changed = true;
        console.log(`\n已写入 ${plan.length} 题（一次落盘），记为 ${r.version} / 锚点集 ${r.anchorSet}`);
      }
    }
  }

  else if (cmd === 'note' || cmd === 'source' || cmd === 'title') {
    const q = findQ(st, pos[1]);
    let text = one(opt.text);
    if (one(opt.file)) text = await fsp.readFile(String(one(opt.file)), 'utf8');
    const append = one(opt.append);
    if (append !== undefined) q.note = (q.note || '') + (q.note ? '\n' : '') + String(append);
    else if (text === undefined) throw new Error('需要 --text / --file / --append 之一');
    else if (cmd === 'note') q.note = String(text);
    else if (cmd === 'source') q.source = String(text);
    else q.title = String(text);
    q.updatedAt = now(); changed = true;
    console.log(`已更新 ${q.id} 的${cmd === 'note' ? '备注' : cmd === 'source' ? '来源' : '标题'}`);
  }

  else if (cmd === 'tag') {
    const q = findQ(st, pos[1]);
    const gk = String(one(opt.group) || ''), name = String(one(opt.name) || '');
    const id = termId(st, gk, name);
    q.tags = q.tags || {};
    const set = new Set(q.tags[gk] || []);
    if (one(opt.remove) !== undefined) set.delete(id); else set.add(id);
    q.tags[gk] = Array.from(set);
    q.updatedAt = now(); changed = true;
    console.log(`${one(opt.remove) !== undefined ? '移除' : '添加'}标签：${st.taxonomy[gk].label} = ${name}`);
  }

  else if (cmd === 'add-term') {
    const gk = String(one(opt.group) || ''), name = String(one(opt.name) || '');
    const g = st.taxonomy[gk];
    if (!g) throw new Error(`没有这个类目组：${gk}`);
    if ((g.terms || []).some((t) => t.name === name)) throw new Error(`「${name}」已存在`);
    g.terms = g.terms || [];
    const id = 'x' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
    g.terms.push({ id, name });
    changed = true;
    console.log(`已在「${g.label}」新增词条：${name} (${id})`);
  }

  else if (cmd === 'rename-term') {
    const gk = String(one(opt.group) || ''), name = String(one(opt.name) || ''), to = String(one(opt.to) || '');
    const t = (st.taxonomy[gk]?.terms || []).find((x) => x.name === name || x.id === name);
    if (!t) throw new Error(`找不到词条：${name}`);
    console.log(`「${t.name}」-> 「${to}」（编号 ${t.id} 不变，老题标签自动跟随）`);
    t.name = to; changed = true;
  }

  else if (cmd === 'add-group') {
    const key = String(one(opt.key) || ''), label = String(one(opt.label) || '');
    if (!/^[a-zA-Z0-9_]+$/.test(key)) throw new Error('key 只能用英文字母数字下划线');
    if (st.taxonomy[key]) throw new Error(`类目组 ${key} 已存在`);
    st.taxonomy[key] = { label, hint: '通过命令行新增', terms: [] };
    changed = true;
    console.log(`已新增类目组 ${label} (${key})，页面筛选栏和侧边栏会自动出现`);
  }

  else if (cmd === 'export') {
    const out = String(one(opt.out) || path.join(ROOT, 'data', '题库导出.csv'));
    const groups = Object.keys(st.taxonomy);
    const axes = Object.keys(st.scoring);
    const head = ['题号', '标题', '来源', ...axes.map((k) => st.scoring[k].label), ...groups.map((k) => st.taxonomy[k].label), '备注', '图片数', '状态', '入库时间'];
    const rows = [head.map(csvCell).join(',')];
    for (const q of st.questions) {
      rows.push([
        q.id, q.title || '', q.source || '',
        ...axes.map((k) => q[k] ?? ''),
        ...groups.map((gk) => ((q.tags || {})[gk] || []).map((id) => {
          const t = (st.taxonomy[gk].terms || []).find((x) => x.id === id); return t ? t.name : id;
        }).join('、')),
        q.note || '', (q.images || []).length, q.status || '', q.createdAt || ''
      ].map(csvCell).join(','));
    }
    await fsp.writeFile(out, '\uFEFF' + rows.join('\r\n'), 'utf8');
    console.log(`已导出 ${st.questions.length} 题 -> ${out}`);
  }

  else if (cmd === 'transcript') {
    const file = one(opt.file);
    if (typeof file !== 'string') throw new Error('需要 --file <转录 JSON 路径>');
    const data = JSON.parse(await fsp.readFile(file, 'utf8'));
    // 转录校验+规范化抽成纯函数（供测试独立 import），行为不变
    normalizeTranscript(data);
    const q = findQ(st, pos[1]);
    q.custom = q.custom || {};
    const prev = q.custom.transcript || {};
    const prevVer = Number(prev.version) || 1;
    // 只比较「文字内容块」：仅调整图组（插入/移动/换图）不算改题干，不升版本
    const textSig = (bs) => JSON.stringify((bs || []).filter((b) => b && b.type !== 'figures'));
    const before = textSig(prev.blocks || []);
    const after = textSig(data.blocks || []);
    data.version = prevVer;
    let bumped = false;
    if (before !== after) {
      // 题干真的改了：老解析若没记基准先补记「基于改之前」，再把题干版本 +1
      // 题干改动：每一页都要补记「基于改之前这一版」，之后逐页判失效
      for (const pg of ((q.custom && q.custom.analyses) || [])) {
        if (pg.text && !pg.basedOn) pg.basedOn = { version: prevVer, at: now() };
      }
      data.version = prevVer + 1;
      bumped = true;
    }
    q.custom.transcript = data;
    q.updatedAt = now();
    changed = true;
    console.log(`已写入 ${q.id} 的转录：${data.blocks.length} 个文字块，${data.diagrams.length} 个示意图${bumped ? `（题干内容变了 -> 版本 v${prevVer} ⇒ v${data.version}，解析可能需重写）` : '（内容未变，版本不变）'}`);
    console.log('--- 全文（复制按钮的内容）---');
    console.log(data.blocks.map((b) => {
      if (b.type === 'options') return (b.items || []).join('\n');
      if (b.type === 'figures') return `[图组：${(b.items || []).map((it) => it.dg).join('、')}]`;
      return b.text;
    }).join('\n'));
    printDupes(st, q.id);   // 题干刚写进来，立刻跟全库比一次
  }

  /* 七维留痕自检（v0.6.2）：维度个数 / 取值 / 与质量分的对账 */
  else if (cmd === 'check-dims') {
    const defs = (st.scoring.quality && st.scoring.quality.dims) || [];
    if (!defs.length) throw new Error('state.scoring.quality.dims 未定义，无法校验七维');
    const rows = [];
    let pass = 0;
    let skippedTrash = 0;
    for (const q of st.questions) {
      const qd = q.custom && q.custom.qualityDims;
      if (!qd) continue;
      if (isTrashed(q)) { skippedTrash++; continue; }   // 回收站题不参与自检
      const errs = [];
      const d = qd.d;
      if (!Array.isArray(d) || d.length !== defs.length) {
        errs.push(`维度个数 ${Array.isArray(d) ? d.length : '非数组'}，应为 ${defs.length}`);
      } else {
        d.forEach((v, i) => {
          if (!(typeof v === 'number') || !Number.isFinite(v) || v < 0 || v > 1) errs.push(`第 ${i + 1} 维达成度 ${v} 不在 0–1`);
        });
      }
      if (Array.isArray(d) && d.length === defs.length && !errs.length) {
        const sum = defs.reduce((a, x, i) => a + x.max * (Number(d[i]) || 0), 0) + (Number(qd.adj) || 0);
        if (typeof q.quality !== 'number') {
          errs.push('有七维但质量分为空');
        } else if (Math.abs(sum - q.quality) > 0.06) {
          errs.push(`Σ(达成度×满分)+微调 = ${sum.toFixed(2)}，质量分 ${q.quality}，差 ${Math.abs(sum - q.quality).toFixed(2)} > 0.06`);
        }
      }
      if (errs.length) rows.push([q.id, errs.join('；')]);
      else pass++;
    }
    const total = pass + rows.length;
    console.log(`七维自检：带维度数据的 ${total} 题 —— PASS ${pass}｜WARN ${rows.length}`
      + (skippedTrash ? `（跳过回收站 ${skippedTrash} 题）` : ''));
    rows.slice(0, 30).forEach(([id, e]) => console.log(`  WARN ${id}  ${e}`));
    if (rows.length > 30) console.log(`  …另有 ${rows.length - 30} 题未列出`);
    if (!total) console.log('（目前没有任何题写入 qualityDims；旧题按 v0.5.1 评，无逐维数据是正常的）');
  }

  else if (cmd === 'dupes') {
    const usable = st.questions.filter((q) => normText(textOfQuestion(q)).length >= TEXT_MIN_LEN);
    const noText = st.questions.filter((q) => normText(textOfQuestion(q)).length < TEXT_MIN_LEN);
    const qid = pos[1] || '';
    if (qid) findQ(st, qid);
    console.log(`文字可比 ${usable.length} / ${st.questions.length} 题`
      + (noText.length ? `（未转录或太短：${noText.map((q) => q.id).join('、')}）` : ''));
    const hits = printDupes(st, qid || null);
    if (!hits.length) console.log(qid ? `${qid} 没有发现题干高度相似的题。` : '没有发现题干高度相似的题对。');
    changed = false;
  }

  else if (cmd === 'analysis') {
    const q = findQ(st, pos[1]);
    let text;
    if (typeof one(opt.text) === 'string') text = String(one(opt.text));
    else if (typeof one(opt.file) === 'string') text = await fsp.readFile(String(one(opt.file)), 'utf8');
    else throw new Error('需要 --text "解析内容" 或 --file <解析文本路径>');
    text = String(text).replace(/\r\n/g, '\n').trim();
    if (!text) throw new Error('解析内容为空');

    // ---- 尾注（2026-11-16 改版：工具不再代写）----
    // 由实际写这批解析的 AI 自己按 §5.1 格式把末行写进文本，工具不补写、不改写、不读台账盖章。
    // 原因：工具拿 generationModel 代盖会在换模型后静默写错（fix1/fix5 两次事故），
    // 且 AI 在写入时本就据实知道自己用的模型，工具无从得知。
    // 这里只做「缺尾注」提醒，不改 text；lint 仍会判缺尾注为 FAIL。
    {
      const lines = text.split('\n');
      let last = lines.length - 1;
      while (last >= 0 && !lines[last].trim()) last--;
      const cur = last >= 0 ? lines[last].trim() : '';
      if (/^【生成信息】本解析由 AI 生成；模型大版本：.+。$/.test(cur)) {
        console.log(`[尾注] 已由作者自填：${cur.match(/模型大版本：(.+)。/)[1]}（工具不校验、不改写）`);
      } else {
        console.log('[尾注] ⚠ 末行缺标准尾注，请由写作的 AI 自己补上「【生成信息】本解析由 AI 生成；模型大版本：X。」（lint 会判 FAIL）');
      }
    }

    // ---- 流程项校验（2026-12-05 新增，见格式标准 §5.2–§5.6 与 agent/analysis-check.mjs）----
    // 默认只告警、不阻断；--strict 时若有 FAIL 拒绝写入；--no-check 跳过（不建议）。
    // 纯函数模块，不写库、不加字段；物理正确性仍靠第二份独立解析 + 差异清单。
    if (!opt['no-check']) {
      const qtype = (q.tags && Array.isArray(q.tags.qtype))
        ? q.tags.qtype.map((id) => {
            const it = (((st.taxonomy || {}).qtype || {}).terms || []).find((x) => x.id === id);
            return it ? it.name : id;
          }).join(',')
        : '';
      const stem = (((q.custom || {}).transcript || {}).blocks || [])
        .filter((b) => b.type === 'text').map((b) => b.text).join(' ').slice(0, 300);
      const { issues } = checkAnalysis(text, { qtype, stem });
      const fails = issues.filter((i) => i.level === 'FAIL');
      if (issues.length) {
        console.log(`[流程校验] ${issues.length} 条（§5.6；默认只告警，--strict 才阻断）：`);
        issues.forEach((i) => console.log('  ' + formatIssue(i)));
      } else {
        console.log('[流程校验] 无告警');
      }
      if (fails.length && opt.strict) {
        throw new Error(`流程校验未通过（${fails.length} 条 FAIL），已拒绝写入；确认无误可加 --no-check（不建议）`);
      }
    }

    q.custom = q.custom || {};
    // 写页纯函数已抽到 lib/analysis-page.mjs（供测试独立 import），行为不变
    const trv = Number(((q.custom.transcript || {}).version)) || 1;
    const result = writeAnalysisPage(q, { pageArg: one(opt.page), text, at: now() });
    const idx = result.idx;
    changed = true;
    console.log(`已写入 ${q.id} 第 ${idx + 1} 页解析（共 ${result.count} 页，${text.length} 字，基准题干 v${trv}）`);
    console.log('--- 预览 ---\n' + text.slice(0, 200) + (text.length > 200 ? '\n…' : ''));
  }

  else if (cmd === 'stamp-final') {
    // 方案 B：写完一批 → 用户确认实际模型 → 统一盖章 + 同步台账批次 model
    // 只改每道题「最后一页」的尾注行，正文一字不动；不覆盖其它页。
    const batchId = String(pos[1] || '').trim().toUpperCase();
    const model = String(one(opt.model) || '').trim();
    if (!batchId) throw new Error('需要批次号，如 stamp-final D01 --model "Hy4 flash"');
    if (!model) throw new Error('需要 --model "实际模型代号"（用户确认后填写）');

    const planFile = path.join(DATA, '_analysis_plan_147.json');
    let plan = null;
    try { plan = JSON.parse(await fsp.readFile(planFile, 'utf8')); }
    catch { throw new Error('读不到 data/_analysis_plan_147.json'); }
    const batch = (plan.batches || []).find((b) => String(b.id).toUpperCase() === batchId);
    if (!batch || !Array.isArray(batch.qids)) throw new Error(`计划里没有批次 ${batchId}`);

    const FOOTER = `【生成信息】本解析由 AI 生成；模型大版本：${model}。`;
    let done = 0, missing = 0;
    for (const id of batch.qids) {
      const q = findQ(st, id);
      if (!q || !Array.isArray(q.custom?.analyses) || !q.custom.analyses.length) {
        console.log(`  ⚠ ${id} 无解析页，跳过`); continue;
      }
      // 找最后一页有正文的页
      let pi = -1;
      for (let i = q.custom.analyses.length - 1; i >= 0; i--) {
        if (q.custom.analyses[i].text?.trim()) { pi = i; break; }
      }
      if (pi < 0) { console.log(`  ⚠ ${id} 各页均为空，跳过`); continue; }
      const pg = q.custom.analyses[pi];
      const lines = pg.text.split('\n');
      let last = lines.length - 1;
      while (last >= 0 && !lines[last].trim()) last--;
      const cur = last >= 0 ? lines[last].trim() : '';
      if (/^【生成信息】本解析由 AI 生成；模型大版本：.+。$/.test(cur)) {
        if (cur !== FOOTER) lines[last] = FOOTER;
      } else {
        if (last >= 0 && lines[last].trim()) lines.length = last + 1;
        lines.push(FOOTER);
        missing++;
      }
      pg.text = lines.join('\n');
      q.custom.activeAnalysis = pg.id;
      q.updatedAt = now();
      done++;
    }
    batch.model = model; // 供 lint 校验（方案 B 的确认真相源）
    plan.modelStampGuard = plan.modelStampGuard || {};
    plan.modelStampGuard.lastStamped = { batch: batchId, model, at: now() };
    await fsp.writeFile(planFile, JSON.stringify(plan, null, 2));
    changed = true;
    console.log(`[盖章] ${batchId} 共 ${done} 题盖章为「${model}」（其中 ${missing} 题原缺尾注已补）；台账 batch.model 已同步`);
    console.log('[盖章] 请接着跑 lint --ids 或 lint --batch 校验全批');
  }

  /* ============ 批量操作 / 回收站（与 server 共用 lib/batch.mjs）============
     CLI 直接读写 state.json（和 rate/anchor 等命令一致），服务在跑时页面会自动刷新。
     注意：本命令只在本机用，不经过 server 的内存 rev；多端同时写请用页面 UI。 */
  else if (cmd === 'batch') {
    // 同时支持 `batch undo <id>` 与 `batch --undo <id>`（后者 id 落在 opt.undo 上）
    const sub = (opt.undo !== undefined ? 'undo' : (pos[1] || 'apply'));
    if (sub === 'undo') {
      const batchId = String(pos[2] || one(opt.undo) || one(opt.id) || '');
      if (!batchId) throw new Error('用法：batch --undo <batchId>');
      const log = await batchReadLog(batchId, DATA);
      if (!log) throw new Error(`找不到批次日志 ${batchId}`);
      const prior = await batchApplied(batchId, DATA);
      if (!prior || !prior.undoable) throw new Error('该批次已超过 24h / 已撤销 / 已被 purge');
      const { state: next, restored } = batchUndo(st, log);
      for (const k of Object.keys(next)) st[k] = next[k];
      log.undone = true;
      await batchWriteLog(log, { appliedRev: undefined, undone: true }, DATA);
      await batchAudit({ batchId, op: 'undo:' + log.op, ids: log.ids, count: restored.length, actor: 'cli', result: 'undone', undoOf: batchId }, DATA);
      changed = true;
      console.log(`已撤销批次 ${batchId}：还原 ${restored.length} 题`);
    } else {
      const file = one(opt.file);
      if (typeof file !== 'string') throw new Error('用法：batch --file spec.json [--apply]');
      let spec;
      try { spec = JSON.parse(await fsp.readFile(file, 'utf8')); }
      catch (e) { throw new Error('spec 读不出来：' + e.message); }
      spec.actor = spec.actor || 'cli';
      const apply = opt.apply === true || opt.apply === 'true' || opt.apply === '';
      const plan = batchValidate(spec, st);
      const sample = plan.changes.slice(0, 3).map((c) => `${c.id}: ${JSON.stringify(c.before)} → ${c.op}`).join('\n    ');
      const skipGroups = {};
      for (const s of plan.skip) skipGroups[s.reason] = (skipGroups[s.reason] || 0) + 1;
      console.log(`批次 ${plan.batchId} · ${plan.op} · 影响 ${plan.changes.length} 题 · 跳过 ${plan.skip.length}`);
      console.log(`    跳过分组：${JSON.stringify(skipGroups)}`);
      if (sample) console.log(`    前 3 条：\n    ${sample}`);
      if (!apply) { console.log('（预览模式，未写入；加 --apply 才落盘）'); }
      else {
        const prior = await batchApplied(plan.batchId, DATA);
        if (prior) throw new Error(`batchId ${plan.batchId} 已应用过（幂等），不重复执行`);
        const { state: next } = batchApply(st, plan);
        for (const k of Object.keys(next)) st[k] = next[k];
        changed = true;
        // 备份 + 落盘由末尾的 write(st) 统一做一次；这里补日志与审计
        await batchWriteLog(plan, { appliedRev: undefined, selectedRev: undefined }, DATA);
        await batchAudit({ batchId: plan.batchId, op: plan.op, ids: plan.ids, count: plan.changes.length, actor: plan.actor, result: 'applied' }, DATA);
        console.log(`已应用 ${plan.changes.length} 题（一次写盘）；24h 内可 batch --undo ${plan.batchId}`);
      }
    }
  }

  else if (cmd === 'trash') {
    const sub = pos[1] || 'list';
    if (sub === 'list') {
      const rows = listTrashedFn(st);
      if (!rows.length) console.log('回收站为空。');
      for (const q of rows) {
        console.log(`${q.id}  ${String(q.deletedAt).slice(0, 19)}  ${q.deletedBy || '?'}  ${q.deletedReason || ''}`);
      }
      console.log(`共 ${rows.length} 题（保留期 ${(st.settings || {}).trashRetentionDays || 30} 天，仅提示不自动清理）`);
    } else if (sub === 'restore') {
      const ids = pos.slice(2);
      if (!ids.length) throw new Error('用法：trash restore <题号...>');
      const byId = new Map(st.questions.map((q) => [q.id, q]));
      const changes = [];
      for (const id of ids) {
        const q = byId.get(id);
        if (!q || !q.deletedAt) { console.log(`跳过 ${id}（不在回收站）`); continue; }
        changes.push({ id, op: 'trash', payload: {}, before: { id } });
      }
      if (!changes.length) throw new Error('没有可恢复的题');
      const plan = { batchId: batchNewId(), op: 'trash', ids, changes, skip: [], actor: 'cli' };
      const { state: next, restored } = batchUndo(st, plan);
      for (const k of Object.keys(next)) st[k] = next[k];
      changed = true;
      await batchWriteLog(plan, { restore: true }, DATA);
      await batchAudit({ batchId: plan.batchId, op: 'trash:restore', ids, count: restored.length, actor: 'cli', result: 'restored' }, DATA);
      console.log(`已恢复 ${restored.length} 题`);
    } else if (sub === 'purge') {
      const ids = pos.slice(2);
      const confirm = Number(one(opt.confirm));
      if (!ids.length) throw new Error('用法：trash purge <题号...> --confirm <题数>');
      if (confirm !== ids.length) throw new Error(`需 --confirm ${ids.length}（当前 ${one(opt.confirm) || '未给'}）`);
      const byId = new Map(st.questions.map((q) => [q.id, q]));
      const targets = ids.filter((id) => byId.has(id) && byId.get(id).deletedAt);
      if (!targets.length) throw new Error('这些题都不在回收站');
      // 收集图片路径（彻底删除才动图）；先算剩余题的引用集，绝不删还被引用的图
      const refs = new Set();
      for (const q of st.questions) {
        if (targets.includes(q.id)) continue;
        for (const im of (q.images || [])) {
          if (im && im.file) refs.add(String(im.file));
          if (im && im.thumb) refs.add(String(im.thumb));
        }
      }
      const imgs = [];
      for (const id of targets) for (const im of (byId.get(id).images || [])) {
        if (im && im.file && !refs.has(String(im.file))) imgs.push(path.join(DATA, 'images', im.file));
        if (im && im.thumb && !refs.has(String(im.thumb))) imgs.push(path.join(DATA, 'thumbs', im.thumb));
      }
      st.questions = st.questions.filter((q) => !targets.includes(q.id));
      changed = true;
      let deletedFiles = 0;
      for (const f of imgs) {
        try { await fsp.unlink(f); deletedFiles++; } catch (e) { if (e.code !== 'ENOENT') console.log(`图删除失败 ${f}: ${e.message}`); }
      }
      await batchAudit({ batchId: batchNewId(), op: 'trash:purge', ids: targets, count: targets.length, actor: 'cli', result: 'purged', imagesDeleted: deletedFiles }, DATA);
      console.log(`已彻底删除 ${targets.length} 题、${deletedFiles} 个图片文件（不可撤销）`);
    } else throw new Error('用法：trash --list | trash restore <题号...> | trash purge <题号...> --confirm <题数>');
  }

  else if (cmd === 'health') {
    // 纯只读：不写 state.json、不写备份、不写 _health.json（那是 server 接入钩子的事）
    const t0 = Date.now();
    const deep = !!(opt.deep === true || opt.deep === 'true');
    const strict = !!(opt.strict === true || opt.strict === 'true');
    const asJson = !!(opt.json === true || opt.json === 'true');
    const issues = healthCheck(st, { root: ROOT, deep });
    const ms = Date.now() - t0;
    const errors = issues.filter((x) => x.severity === 'error').length;
    const warns = issues.length - errors;
    if (asJson) {
      console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), deep, ms, errors, warns, issues }));
    } else {
      const groups = healthGroup(issues);
      console.log(`健康检查（${deep ? '深检' : '浅检'}）：${ms}ms · ${issues.length} 条（error ${errors} / warn ${warns}）`);
      if (!groups.length) console.log('  全部通过。');
      for (const [code, g] of groups) {
        console.log(`\n[${g.severity}] ${code} ×${g.count}`);
        for (const s of g.samples) console.log(`  ${s.qid ? s.qid + ' ' : ''}${s.detail}`);
        if (g.count > g.samples.length) console.log(`  …另有 ${g.count - g.samples.length} 条`);
      }
      console.log(`\n提示：--deep 校验 sha/图片尺寸；--strict 有 error 时退出码 1。`);
    }
    if (strict && errors > 0) process.exitCode = 1;
  }

  else if (cmd === 'raw') {
    console.log(JSON.stringify(st, null, 2));
  }

  else throw new Error(`未知命令：${cmd}（不带参数运行可看用法）`);

  if (changed) { await write(st); console.log('已写入 data/state.json（页面会自动刷新）'); }
} catch (e) {
  console.error('错误：' + e.message);
  process.exitCode = 1;
}
