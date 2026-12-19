/* A 组：检查器测试（node --test，零依赖）
   5 坏样本各命中指定 code；正常夹具 0 误报；health 自身不写盘。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkState, groupIssues, imageSize } from '../lib/health.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');

function loadCase(name) {
  const root = path.join(FIX, name);
  const st = JSON.parse(fs.readFileSync(path.join(root, 'data', 'state.json'), 'utf8'));
  return { root, st };
}

/* ---------- A 组：5 坏样本 ---------- */
const BAD_CASES = [
  ['bad-missing-image', 'IMAGE_MISSING', false],
  ['bad-orphan-dir', 'ORPHAN', false],
  ['bad-sha', 'SHA_MISMATCH', true],
  ['bad-difficulty', 'BAD_DIFFICULTY', false],
  ['bad-dims', 'DIMS_SUM_OFF', false],
];

for (const [name, expectCode, deep] of BAD_CASES) {
  test(`坏样本 ${name} 命中 ${expectCode} 且仅一处故障`, () => {
    const { root, st } = loadCase(name);
    const issues = checkState(st, { root, deep });
    const codes = [...new Set(issues.map((i) => i.code))];
    assert.ok(codes.includes(expectCode), `应命中 ${expectCode}，实际 ${codes.join(',')}`);
    assert.equal(codes.length, 1, `只应命中一处故障，实际 ${codes.join(',')}`);
    assert.equal(issues.length, 1, `只应有 1 条 issue，实际 ${issues.length}`);
    assert.ok(['error', 'warn'].includes(issues[0].severity));
  });
}

test('正常夹具 0 误报（浅检+深检）', () => {
  const { root, st } = loadCase('normal');
  assert.equal(checkState(st, { root, deep: false }).length, 0);
  assert.equal(checkState(st, { root, deep: true }).length, 0);
});

test('issue 结构字段完整', () => {
  const { root, st } = loadCase('bad-difficulty');
  const it = checkState(st, { root })[0];
  assert.deepEqual(Object.keys(it).sort(), ['code', 'detail', 'level', 'qid', 'severity'].sort());
  assert.ok(['error', 'warn'].includes(it.severity));
});

test('groupIssues 按 code 分组 + 每类≤10 样例', () => {
  const { root, st } = loadCase('bad-orphan-dir');
  const groups = groupIssues(checkState(st, { root }));
  assert.equal(groups[0][0], 'ORPHAN');
  assert.ok(groups[0][1].samples.length <= 10);
});

test('imageSize 能读 1×1 PNG 尺寸', () => {
  const f = path.join(FIX, 'normal', 'data', 'images', 'q_20260101_001', 'a.png');
  const sz = imageSize(f);
  assert.deepEqual(sz, { w: 1, h: 1 });
});

/* ---------- health 不写盘 ---------- */
test('checkState 不写盘：夹具目录 mtime 与文件列表不变', () => {
  const { root, st } = loadCase('normal');
  const snap = () => {
    const out = [];
    const walk = (d, rel) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name), r = rel + '/' + e.name;
        const s = fs.statSync(p);
        out.push(`${r}|${s.size}|${s.mtimeMs}`);
        if (e.isDirectory()) walk(p, r);
      }
    };
    walk(root, '');
    return out.sort().join('\n');
  };
  const before = snap();
  checkState(st, { root, deep: true });
  assert.equal(snap(), before, 'health 检查改变了夹具文件');
});
