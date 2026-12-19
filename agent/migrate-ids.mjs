#!/usr/bin/env node
/*
  一次性迁移：把随机十六进制题号 q_20261108_93b9a5 改成
  日期 + 当天导入序号 q_20261108_007

  规则：
    · 按原题号里的日期分组（同一天一批），组内按 createdAt 升序排 001、002…
    · 题号即图片文件夹名 → 必须把 data/images、data/thumbs 下的目录一起改名
    · 崩了也不怕：先复制新目录、校验通过后才删旧目录；state.json 先备份

  用法：
    node agent/migrate-ids.mjs --dry     只打印计划，不动任何文件
    node agent/migrate-ids.mjs           真跑（会自动备份）

  跑之前先把服务停掉（页面「停止服务」或 stop.bat），否则正在跑的进程
  可能把旧 state 写回去。
*/
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const STATE = path.join(DATA, 'state.json');
const IMG = path.join(DATA, 'images');
const THUMB = path.join(DATA, 'thumbs');
const BACKUP = path.join(DATA, 'backups');
const DRY = process.argv.includes('--dry');
const OLD_RE = /^q_(\d{8})_[0-9a-f]{6}$/;

const pad3 = (n) => String(n).padStart(3, '0');
const stamp = () => {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function localDayFrom(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const qs = Array.isArray(state.questions) ? state.questions : [];

/* 1. 分组 + 排序 */
const groups = new Map();
for (const q of qs) {
  const m = OLD_RE.exec(String(q.id || ''));
  const day = m ? m[1] : localDayFrom(q.createdAt) || '00000000';
  if (!groups.has(day)) groups.set(day, []);
  groups.get(day).push(q);
}
const plan = [];   // {from, to, q}
for (const day of Array.from(groups.keys()).sort()) {
  const list = groups.get(day).sort((a, b) =>
    String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
  list.forEach((q, i) => plan.push({ from: q.id, to: `q_${day}_${pad3(i + 1)}`, q }));
}

const changes = plan.filter((p) => p.from !== p.to);
console.log(`共 ${qs.length} 题，需要改号 ${changes.length} 题`);
for (const day of Array.from(groups.keys()).sort()) {
  const list = plan.filter((p) => p.to.startsWith('q_' + day + '_'));
  console.log(`  ${day}: ${list.length} 题 -> ${list[0].to} … ${list[list.length - 1].to}`);
}

/* 2. 撞名检查：新号不能与任何已有号重复 */
const existed = new Set(qs.map((q) => q.id));
const seen = new Set();
for (const p of plan) {
  if (seen.has(p.to)) throw new Error('内部错误：新题号重复 ' + p.to);
  seen.add(p.to);
  if (existed.has(p.to) && p.from !== p.to) throw new Error('新题号撞上已有题号：' + p.to);
}

if (DRY) {
  console.log('\n--dry 预览（未改任何文件）：');
  for (const p of changes.slice(0, 12)) console.log(`  ${p.from} -> ${p.to}   ${p.q.createdAt || ''}`);
  if (changes.length > 12) console.log(`  … 另外 ${changes.length - 12} 条`);
  process.exit(0);
}

if (!changes.length) {
  console.log('没有需要改的题号。');
  process.exit(0);
}

/* 3. 备份 state.json */
await fsp.mkdir(BACKUP, { recursive: true });
const bk = path.join(BACKUP, `state-${stamp()}-idmigrate.json`);
await fsp.copyFile(STATE, bk);
console.log('\n已备份 state.json ->', path.relative(ROOT, bk));

/* 4. 复制图片目录（先复制，校验后再删旧的） */
let copied = 0, missing = [];
for (const p of changes) {
  for (const base of [IMG, THUMB]) {
    const from = path.join(base, p.from);
    const to = path.join(base, p.to);
    if (!fs.existsSync(from)) continue;
    if (fs.existsSync(to)) throw new Error('目标目录已存在，拒绝覆盖：' + to);
    await fsp.cp(from, to, { recursive: true });
    copied += 1;
  }
  for (const [base, kind] of [[IMG, 'images'], [THUMB, 'thumbs']]) {
    const dir = path.join(base, p.from);
    if (!fs.existsSync(dir)) missing.push(`${kind}/${p.from}`);
  }
}
console.log(`已复制图片目录 ${copied} 个`);
if (missing.length) console.log('⚠ 这些题在磁盘上没有对应目录（可能早就删了）：\n  ' + missing.join('\n  '));

/* 5. 改 state 里的引用 */
const map = new Map(changes.map((p) => [p.from, p.to]));
const remapStr = (s) => {
  const str = String(s);
  if (map.has(str)) return map.get(str);
  for (const [from, to] of map) {
    if (str.startsWith(from + '/')) return to + str.slice(from.length);
  }
  return str;
};
const walk = (node) => {
  if (!node || typeof node !== 'object') return;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === 'string') node[k] = remapStr(v);
    else if (v && typeof v === 'object') walk(v);
  }
};
for (const p of changes) {
  const q = p.q;
  if (q.images) walk(q.images);
  if (q.custom) walk(q.custom);
  if (q.id !== p.to) q.id = p.to;
}
state.updatedAt = new Date().toISOString();
state.settings = state.settings || {};
state.settings.idSeq = state.settings.idSeq || {};
for (const p of plan) {
  const day = p.to.slice(2, 10);
  const n = Number(p.to.slice(11));
  state.settings.idSeq[day] = Math.max(Number(state.settings.idSeq[day] || 0), n);
}

const tmp = STATE + '.' + Math.random().toString(16).slice(2) + '.tmp';
await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
await fsp.rename(tmp, STATE);
console.log('state.json 已更新');

/* 6. 对照表（老提示词里的号还能查回来） */
const mapFile = path.join(DATA, `id-map-${stamp()}.json`);
await fsp.writeFile(mapFile, JSON.stringify({
  at: new Date().toISOString(),
  note: '旧题号 -> 新题号。只用于查历史记录，程序不读这个文件。',
  map: Object.fromEntries(plan.map((p) => [p.from, p.to]))
}, null, 2), 'utf8');
console.log('对照表 ->', path.relative(ROOT, mapFile));

/* 7. 校验 */
const check = JSON.parse(await fsp.readFile(STATE, 'utf8'));
const ids = new Set();
const problems = [];
for (const q of check.questions) {
  if (ids.has(q.id)) problems.push('题号重复：' + q.id);
  ids.add(q.id);
  for (const im of q.images || []) {
    if (im.file && !fs.existsSync(path.join(IMG, im.file))) problems.push(`缺图：${q.id} ${im.file}`);
    if (im.thumb && !fs.existsSync(path.join(THUMB, im.thumb))) problems.push(`缺缩略图：${q.id} ${im.thumb}`);
  }
}
const oldLeftAtCheck = fs.readdirSync(IMG).filter((d) => OLD_RE.test(d));
console.log(`\n校验：${check.questions.length} 题，${ids.size} 个唯一题号，问题 ${problems.length} 条`);
if (problems.length) {
  console.log(problems.slice(0, 20).join('\n'));
  console.log('⚠ 校验没过，旧目录先保留，方便回滚。');
  process.exit(1);
}

/* 8. 删旧目录 */
let removed = 0;
for (const p of changes) {
  for (const base of [IMG, THUMB]) {
    const dir = path.join(base, p.from);
    if (fs.existsSync(dir)) { await fsp.rm(dir, { recursive: true, force: true }); removed += 1; }
  }
}
console.log(`已删除旧目录 ${removed} 个`);

/* 9. 孤儿目录（没有任何题引用）：挪进备份区，不直接删 */
const refs = new Set();
for (const q of check.questions) {
  for (const im of q.images || []) {
    if (im.file) refs.add(im.file.split('/')[0]);
    if (im.thumb) refs.add(im.thumb.split('/')[0]);
  }
}
const orphans = [];
for (const base of [IMG, THUMB]) {
  for (const d of fs.readdirSync(base)) {
    const full = path.join(base, d);
    if (!fs.statSync(full).isDirectory()) continue;
    if (!refs.has(d)) orphans.push({ base, dir: d });
  }
}
if (orphans.length) {
  const dst = path.join(BACKUP, `orphan-images-${stamp()}`);
  for (const o of orphans) {
    const to = path.join(dst, path.basename(o.base), o.dir);
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.cp(path.join(o.base, o.dir), to, { recursive: true });
    await fsp.rm(path.join(o.base, o.dir), { recursive: true, force: true });
  }
  console.log(`孤儿目录 ${orphans.length} 个已挪到 ${path.relative(ROOT, dst)}（没删，确认没用再手动清）`);
}

/* 10. 同步 data/_rate_plan.json 里的 qid */
const rp = path.join(DATA, '_rate_plan.json');
if (fs.existsSync(rp)) {
  const plan2 = JSON.parse(fs.readFileSync(rp, 'utf8'));
  let n = 0;
  for (const it of plan2.items || []) {
    if (!it.qid) continue;
    const hit = plan.find((p) => p.from === it.qid);
    if (hit) { it.qid = hit.to; n += 1; }
  }
  await fsp.writeFile(rp, JSON.stringify(plan2, null, 2), 'utf8');
  console.log(`_rate_plan.json 里同步了 ${n} 个 qid`);
}

const oldLeft = fs.readdirSync(IMG).filter((d) => OLD_RE.test(d));
console.log(`\n完成。还剩旧格式目录 ${oldLeft.length} 个（应为 0）。`);
