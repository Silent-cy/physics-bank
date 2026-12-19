/* B 组：8 条核心不变量（node --test，零依赖，只读写临时目录，不碰真实 data/） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { nextQid } from '../lib/qid.mjs';
import { normScore } from '../lib/score.mjs';
import { backupPlan } from '../lib/backup-plan.mjs';
import { revConflict } from '../lib/rev.mjs';
import { normalizeTranscript } from '../lib/transcript.mjs';
import { writeAnalysisPage } from '../lib/analysis-page.mjs';
import { TEXT_WEAK, TEXT_STRONG, TEXT_SHORT_MIN, TEXT_SHORT_WEAK } from '../lib/dedupe.mjs';
import { checkState } from '../lib/health.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-inv-'));

/* 1. 题号发放不回收（删题后仍从水位继续） */
test('不变量1 题号发放不回收', () => {
  const st = { questions: [{ id: 'q_20260101_005' }], settings: { idSeq: { 20260101: 7 } } };
  assert.equal(nextQid(st, '20260101'), 'q_20260101_008');
  assert.equal(st.settings.idSeq['20260101'], 8);
  // 删掉当天所有题，水位仍在 → 继续 009
  st.questions = [];
  assert.equal(nextQid(st, '20260101'), 'q_20260101_009');
  // 大序号自然变长不截断
  st.settings.idSeq['20260102'] = 1000;
  assert.equal(nextQid(st, '20260102'), 'q_20260102_1001');
});

/* 2. rate 拒 4.35 与 0.5★ */
test('不变量2 rate 拒 4.35 与 0.5★', () => {
  const st = { scoring: {
    difficulty: { label: '难度', min: 1, max: 5, step: 0.5 },
    quality: { label: '质量', min: 0, max: 5, step: 0.1 },
  } };
  assert.equal(normScore(st, 'difficulty', 3.5), 3.5);
  assert.equal(normScore(st, 'quality', 3.7), 3.7);
  assert.throws(() => normScore(st, 'difficulty', 4.35), /分度值/);
  assert.throws(() => normScore(st, 'difficulty', 0.5), /必须在 1–5/);
  assert.throws(() => normScore(st, 'quality', 4.35), /分度值/);
});

/* 3. 一次写入只多 1 份备份 */
test('不变量3 一次写入只多 1 份备份', () => {
  const existing = ['state-20260101000000-aaaa.json', 'state-20260102000000-bbbb.json'];
  const p = backupPlan('20260103000000', 'abcd', existing, 100);
  assert.equal(p.added, 1);
  assert.equal(p.name, 'state-20260103000000-abcd.json');
  assert.equal(p.wouldRemove.length, 0);
  assert.equal(p.totalAfter, 3);
  // 达到 keep 上限时仍只加 1，并裁掉最老 1 份
  const many = Array.from({ length: 100 }, (_, i) => `state-2026010${String(i % 10)}${String(i).padStart(2, '0')}-x.json`);
  const p2 = backupPlan('20260103000000', 'abcd', many, 100);
  assert.equal(p2.added, 1);
  assert.equal(p2.wouldRemove.length, 1);
  assert.equal(p2.totalAfter, 100);
});

/* 4. _rev 不符被拒 */
test('不变量4 _rev 不符被拒', () => {
  assert.equal(revConflict(1, 2), true);
  assert.equal(revConflict(2, 2), false);
  assert.equal(revConflict(undefined, 2), false);  // 未给 → 不检查（兼容）
  assert.equal(revConflict(0, 2), false);          // falsy → 不检查（与 server 原行为一致）
  assert.equal(revConflict('1', 1), false);        // 字符串数字
});

/* 5. transcript 结构非法被拒 */
test('不变量5 transcript 结构非法被拒', () => {
  assert.throws(() => normalizeTranscript(null), /blocks/);
  assert.throws(() => normalizeTranscript({}), /blocks/);
  assert.throws(() => normalizeTranscript({ blocks: [{ type: 'bogus' }] }), /未知块类型/);
  assert.throws(() => normalizeTranscript({ blocks: [{ type: 'options' }] }), /items/);
  assert.throws(() => normalizeTranscript({ blocks: [{ type: 'text', text: 123 }] }), /text 字符串/);
  assert.throws(() => normalizeTranscript({ blocks: [], diagrams: [{ rect: { x: 0, y: 0, w: 'a', h: 1 } }] }), /rect/);
  // 合法的不被误拒，且规范化
  const ok = normalizeTranscript({ blocks: [{ type: 'text', text: '题干' }] });
  assert.deepEqual(ok.diagrams, []);
});

/* 6. dupes 阈值 0.72/0.92 */
test('不变量6 dupes 阈值 0.72/0.92', () => {
  assert.equal(TEXT_WEAK, 0.72);
  assert.equal(TEXT_STRONG, 0.92);
  assert.ok(TEXT_SHORT_MIN > 0 && TEXT_SHORT_WEAK >= TEXT_WEAK);
});

/* 7. analysis --page N 不覆盖他页 */
test('不变量7 analysis --page N 不覆盖他页', () => {
  const q = { id: 'q_x', custom: {
    analyses: [
      { id: 'p1', text: '第一页原文', updatedAt: 't0', basedOn: { version: 1 } },
      { id: 'p2', text: '第二页原文', updatedAt: 't0', basedOn: { version: 1 } },
    ],
    activeAnalysis: 'p1',
    transcript: { version: 2 },
  } };
  const r = writeAnalysisPage(q, { pageArg: '2', text: '改写第二页', at: 't1' });
  assert.equal(r.idx, 1);
  assert.equal(q.custom.analyses[0].text, '第一页原文');
  assert.equal(q.custom.analyses[1].text, '改写第二页');
  assert.equal(q.custom.analyses[1].basedOn.version, 2);
  assert.equal(q.custom.activeAnalysis, 'p2');
  // 补页：写第 4 页会补 p3 空白页，p1/p2 不动
  const r2 = writeAnalysisPage(q, { pageArg: '4', text: '第四页', at: 't2' });
  assert.equal(r2.count, 4);
  assert.equal(q.custom.analyses[0].text, '第一页原文');
  assert.equal(q.custom.analyses[2].text, '');
  assert.equal(q.custom.analyses[3].text, '第四页');
});

/* 8. health 不写盘（在临时目录上验证） */
test('不变量8 health 不写盘', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const st = { questions: [], settings: {}, scoring: {}, rubric: {} };
  const f = path.join(dir, 'data', 'state.json');
  fs.writeFileSync(f, JSON.stringify(st));
  const before = fs.readFileSync(f, 'utf8');
  const snap = fs.readdirSync(path.join(dir, 'data')).sort().join(',');
  const issues = checkState(st, { root: dir });
  assert.ok(Array.isArray(issues));
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(dir, 'data')).sort().join(','), snap);
  fs.rmSync(dir, { recursive: true, force: true });
});
