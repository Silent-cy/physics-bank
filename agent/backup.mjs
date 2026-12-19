#!/usr/bin/env node
/*
  物理题库 · 本地自动备份（零依赖，只用 node 内置模块）

  设计目标
    1. 一周三天的节奏跑一次（3 天/次），磁盘上**永远只有 2 份**：写之前先覆盖最老的那份。
    2. 备份「全部内容」：state.json（转录 + 解析 + 标签 + 评分 + 备注全在里面）、
       data/images（题图）、data/thumbs（缩略图）、以及 data 根下几个小 json。
       不备份 data/backups（它本身就是历史快照）、data/_tmp（临时产物）、data/clip（剪贴板临时图）。
    3. 不怕服务在跑：state.json 由服务用「写临时文件 + rename」原子替换，
       任何时候读到的都是完整版本，不需要停服务。
    4. 拷贝顺序固定为「先图片、后 state.json」：上传流程是先写图再写 state，
       反序会备出「state 指向一张还没备份的图」的破包；多几张孤儿图无害，少一张就破图。
    5. 覆盖老备份之前先过护栏：新数据的题数/图片数不能比上一份少 10% 以上，
       否则拒绝覆盖（防止「误删一半题」被一次备份永久固化）。

  用法
    node agent/backup.mjs --dry-run      # 只算给你看，不写任何文件
    node agent/backup.mjs                # 正式备份（自动选最老的槽位覆盖）
    node agent/backup.mjs --if-due       # 只有「超过 3 天 且 题库有改动」才备份（给定时任务用）
    node agent/backup.mjs --check        # 只判断该不该备份，加 --json 输出机器可读结果
    node agent/backup.mjs --verify       # 只检查现有两份备份的完整性
    node agent/backup.mjs --dest E:/bk   # 换备份位置（默认 F:/题库备份）
    node agent/backup.mjs --days 3       # 改间隔天数（默认 3）
    node agent/backup.mjs --force        # 跳过护栏（确认数据是真删了再用）

  「有改动」的判据：当前 state.json 的 SHA-256 与最近一份备份里记录的不同。
  题目标题/标签/评分/转录/解析/备注任何一处改动都会改变这个哈希；
  连图都不需要读，一次比对约 2 ms。

  退出码：0 成功或无需备份 / 1 出错 / 2 护栏拦下（没有覆盖任何东西）/ 3 已有一个备份在跑，本次跳过
*/

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/* ---------------- 配置 ---------------- */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA, 'state.json');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

const DEST = path.resolve(opt('--dest') || process.env.WB_BACKUP_DIR || 'F:/题库备份');
const DRY = flag('--dry-run');
const VERIFY_ONLY = flag('--verify');
const FORCE = flag('--force');
const CHECK_ONLY = flag('--check');
const IF_DUE = flag('--if-due');
const AS_JSON = flag('--json');
const INTERVAL_DAYS = Number(opt('--days') || process.env.WB_BACKUP_DAYS || 3);

const SLOT_COUNT = 2;                       // 只留两份
const SLOTS = Array.from({ length: SLOT_COUNT }, (_, i) => `slot-${i + 1}`);
const DIRS_TO_COPY = ['images', 'thumbs'];  // 先拷这两个，state.json 最后拷
const SMALL_JSON = [                        // data 根下顺手带走的小文件（不存在就跳过）
  'seed.json',
  '_rate_plan.json',
  '_rate_plan_new147.json',
  '_analysis_plan_147.json',
  '_diagram_detect.json'
];
const GUARD_RATIO = 0.9;                    // 新数据不能比上一份少 10% 以上
const INDEX_FILE = path.join(DEST, '_backup_index.json');
const LOG_FILE = path.join(DEST, 'backup.log');
const LOCK_DIR = path.join(DEST, '.backup.lock');
const LOCK_STALE_MS = 30 * 60 * 1000;       // 锁超过 30 分钟视为僵锁（进程被杀留下的）

/* ---------------- 小工具 ---------------- */

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function human(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
function sha256File(f) {
  return new Promise((res, rej) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(f).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej);
  });
}
async function readJson(f, fallback = null) {
  try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return fallback; }
}
async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }

/* 统计一个目录下的文件数与字节数（递归） */
async function scanDir(dir) {
  let files = 0, bytes = 0;
  async function walk(d) {
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        const st = await fsp.stat(p).catch(() => null);
        if (st) { files += 1; bytes += st.size; }
      }
    }
  }
  await walk(dir);
  return { files, bytes };
}

async function log(line) {
  const text = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${line}`;
  console.log(text);
  if (DRY) return;
  try {
    await fsp.mkdir(DEST, { recursive: true });
    await fsp.appendFile(LOG_FILE, text + '\n', 'utf8');
  } catch { /* 日志写不进去不影响备份本身 */ }
}

/* ---------------- 读取源数据 ---------------- */

async function readSource() {
  const raw = await fsp.readFile(STATE_FILE, 'utf8');
  let st;
  try { st = JSON.parse(raw); } catch (e) {
    throw new Error(`data/state.json 不是合法 JSON，已中止备份：${e.message}`);
  }
  if (!Array.isArray(st.questions)) throw new Error('data/state.json 里没有 questions 数组，已中止备份');

  let images = 0, thumbs = 0;
  for (const q of st.questions) for (const im of (q.images || [])) {
    if (im && im.file) images += 1;
    if (im && im.thumb) thumbs += 1;
  }
  return { state: st, questions: st.questions.length, images, thumbs, bytes: Buffer.byteLength(raw) };
}

/* ---------------- 槽位与清单 ---------------- */

async function readManifest(slot) {
  const m = await readJson(path.join(DEST, slot, '_manifest.json'));
  return m && typeof m === 'object' ? m : null;
}

async function listSlots() {
  const out = [];
  for (const slot of SLOTS) {
    const dir = path.join(DEST, slot);
    const has = await exists(dir);
    const m = has ? await readManifest(slot) : null;
    out.push({ slot, dir, exists: has, manifest: m });
  }
  return out;
}

/* 选出这次该写哪个槽位：
   有空槽就先填空槽；两个都满就挑 _manifest.createdAt 最早的那个覆盖。 */
function pickTarget(slots) {
  const empty = slots.find((s) => !s.exists || !s.manifest);
  if (empty) return { target: empty, reason: `空槽位（${empty.slot} 还没有备份）` };
  const sorted = [...slots].sort((a, b) => String(a.manifest.createdAt).localeCompare(String(b.manifest.createdAt)));
  return { target: sorted[0], reason: `覆盖最老的一份（${sorted[0].slot}，${sorted[0].manifest.createdAt}）` };
}

/* 护栏：拿「现有最新的一份」当基线，数据不能莫名缩水 */
function guardCheck(src, slots) {
  if (FORCE) return { ok: true, note: '已用 --force 跳过护栏' };
  const prevs = slots.map((s) => s.manifest).filter(Boolean);
  if (!prevs.length) return { ok: true, note: '还没有历史备份，首次不做比较' };
  const base = prevs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  const needQ = Math.floor((base.questions || 0) * GUARD_RATIO);
  const needI = Math.floor((base.images || 0) * GUARD_RATIO);
  const bad = [];
  if (src.questions < needQ) bad.push(`题数 ${src.questions} < 上次 ${base.questions} 的 90%（${needQ}）`);
  if (src.images < needI) bad.push(`题图 ${src.images} < 上次 ${base.images} 的 90%（${needI}）`);
  if (bad.length) return { ok: false, note: bad.join('；'), base };
  return { ok: true, note: `题数 ${src.questions}/${base.questions}、题图 ${src.images}/${base.images}，正常` };
}

/* ---------------- 并发锁 ----------------
   同一时刻只允许一个备份进程。用 mkdir 做原子抢占（目录已存在就抢不到）。
   为什么需要：计划任务撞上手动跑、或同一条命令被重复执行时，两个进程会互相改槽位目录，
   轻则留下 .tmp-/.old- 残留，重则把刚备份好的那份当成"老的"删掉。 */
async function acquireLock() {
  try {
    await fsp.mkdir(LOCK_DIR);
    await fsp.writeFile(path.join(LOCK_DIR, 'owner.txt'),
      `pid=${process.pid}\nat=${new Date().toISOString()}\n`, 'utf8');
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const st = await fsp.stat(LOCK_DIR).catch(() => null);
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      await fsp.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => { });
      try { await fsp.mkdir(LOCK_DIR); return true; } catch { return false; }
    }
    return false;
  }
}
async function releaseLock() {
  await fsp.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => { });
}

/* 清掉上次异常中断留下的 .tmp-* / .old-*。
   只在拿到锁之后调用 —— 此时不可能有别的备份进程在写，所以见到就可以删，
   不需要按时间猜（按时间猜会漏掉刚中断不到一小时的残留）。 */
async function cleanStale() {
  const names = await fsp.readdir(DEST).catch(() => []);
  const killed = [];
  for (const n of names) {
    if (!n.startsWith('.tmp-') && !n.startsWith('.old-')) continue;
    await fsp.rm(path.join(DEST, n), { recursive: true, force: true }).catch(() => { });
    killed.push(n);
  }
  if (killed.length) console.log(`清理上次中断留下的临时目录 ${killed.length} 个：${killed.join(', ')}`);
}

/* ---------------- 该不该备份 ----------------
   两个条件同时满足才备：① 距最近一次备份 ≥ INTERVAL_DAYS 天 ② 题库内容和那份备份不一样。
   只看「天数」会导致没改动也天天复制 16 MB；只看「改动」会导致一天改十次备十次。
   「改动」的判据是 state.json 的 SHA-256 —— 任何题目字段变化都会改变它，不需要读图。 */
async function decide() {
  const out = {
    dest: DEST,
    intervalDays: INTERVAL_DAYS,
    lastAt: null, lastAtLocal: null, daysSince: null,
    lastStamp: null, stampNow: null, changed: null,
    questions: null, due: false, why: '', running: false
  };
  out.running = await exists(LOCK_DIR);
  const slots = await listSlots();
  const prevs = slots.map((s) => s.manifest).filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const cur = await sha256File(STATE_FILE).catch(() => null);
  out.stampNow = cur ? cur.slice(0, 16) : null;
  try { out.questions = JSON.parse(await fsp.readFile(STATE_FILE, 'utf8')).questions.length; } catch { /* 读不到就留空 */ }

  if (out.running) { out.due = false; out.why = '已有一个备份进程在跑，这次不重复来'; return out; }
  if (!prevs.length) { out.due = true; out.why = '还没有任何备份，先备一份'; return out; }

  const last = prevs[0];
  out.lastAt = last.createdAt;
  out.lastAtLocal = last.createdAtLocal || last.createdAt;
  out.lastStamp = last.stateSha256 ? last.stateSha256.slice(0, 16) : null;
  out.daysSince = Math.max(0, (Date.now() - Date.parse(last.createdAt)) / 86400000);
  out.changed = !!(cur && last.stateSha256 && cur !== last.stateSha256);

  if (out.daysSince < INTERVAL_DAYS) {
    out.due = false;
    out.why = `距上次备份 ${out.daysSince.toFixed(1)} 天，没到 ${INTERVAL_DAYS} 天`;
  } else if (!out.changed) {
    out.due = false;
    out.why = `已隔 ${out.daysSince.toFixed(1)} 天，但题库内容与上次备份完全一致，不用重复备`;
  } else {
    out.due = true;
    out.why = `距上次 ${out.daysSince.toFixed(1)} 天，且题库有改动`;
  }
  return out;
}

function printDecision(d) {
  if (AS_JSON) { console.log(JSON.stringify(d)); return; }
  console.log(`备份目录：${d.dest}`);
  console.log(`上次备份：${d.lastAtLocal || '（还没有）'}`);
  if (d.daysSince != null) console.log(`间隔天数：${d.daysSince.toFixed(1)} 天（阈值 ${d.intervalDays} 天）`);
  if (d.changed != null) console.log(`内容变化：${d.changed ? '有（state.json 哈希已变）' : '没有（哈希一致）'}`);
  console.log(`结论：${d.due ? '该备份' : '不备份'} —— ${d.why}`);
}

/* ---------------- 备份主体 ---------------- */

async function doBackup() {
  const t0 = Date.now();
  await fsp.mkdir(DEST, { recursive: true });
  if (!(await acquireLock())) {
    console.log('已有一个备份进程在跑，本次跳过（没有写入任何文件）。');
    return 3;
  }
  try {
  await cleanStale();

  const src = await readSource();
  console.log(`源数据：${src.questions} 题 · ${src.images} 张题图 · ${src.thumbs} 张缩略图 · state.json ${human(src.bytes)}`);

  const slots = await listSlots();
  const { target, reason } = pickTarget(slots);
  console.log(`目标槽位：${target.slot} —— ${reason}`);

  const g = guardCheck(src, slots);
  console.log(`护栏检查：${g.ok ? '通过' : '拦截'} —— ${g.note}`);
  if (!g.ok) {
    await log(`拒绝备份（护栏）：${g.note}。没有覆盖任何东西。确实已删数据就加 --force 再跑。`);
    return 2;
  }

  if (DRY) {
    console.log('（--dry-run：以上为计划，没有写入任何文件）');
    return 0;
  }

  const ts = stamp();
  const tmp = path.join(DEST, `.tmp-${target.slot}-${ts}`);
  const old = path.join(DEST, `.old-${target.slot}-${ts}`);

  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });

  try {
    /* 1) 先拷图片与缩略图（它们一旦落盘就不再变，先拷不会不一致） */
    for (const d of DIRS_TO_COPY) {
      const from = path.join(DATA, d);
      if (!(await exists(from))) continue;
      await fsp.cp(from, path.join(tmp, d), { recursive: true });
    }
    /* 2) 再拷 state.json（此刻它一定是完整的，因为服务是原子替换） */
    await fsp.copyFile(STATE_FILE, path.join(tmp, 'state.json'));
    /* 3) 顺手带走 data 根下的小 json */
    const metaDir = path.join(tmp, 'meta');
    let metaCount = 0;
    for (const name of SMALL_JSON) {
      const f = path.join(DATA, name);
      if (!(await exists(f))) continue;
      await fsp.mkdir(metaDir, { recursive: true });
      await fsp.copyFile(f, path.join(metaDir, name));
      metaCount += 1;
    }

    /* 4) 校验：清单里的数要和实际拷下来的文件对得上 */
    const imgScan = await scanDir(path.join(tmp, 'images'));
    const thScan = await scanDir(path.join(tmp, 'thumbs'));
    const stCopy = path.join(tmp, 'state.json');
    const stParsed = await readJson(stCopy);
    if (!stParsed || !Array.isArray(stParsed.questions)) throw new Error('备份里的 state.json 解析失败');
    if (stParsed.questions.length !== src.questions) {
      throw new Error(`备份题数不一致：源 ${src.questions} / 备份 ${stParsed.questions.length}`);
    }
    if (imgScan.files < src.images) {
      throw new Error(`题图文件数不足：源应有 ${src.images} / 备份里 ${imgScan.files}`);
    }
    const stateSha = await sha256File(stCopy);
    const totalBytes = imgScan.bytes + thScan.bytes + (await fsp.stat(stCopy)).size;

    const manifest = {
      createdAt: new Date().toISOString(),
      createdAtLocal: new Date().toLocaleString('zh-CN', { hour12: false }),
      questions: stParsed.questions.length,
      images: imgScan.files,
      thumbs: thScan.files,
      metaFiles: metaCount,
      stateBytes: (await fsp.stat(stCopy)).size,
      stateSha256: stateSha,
      totalBytes,
      source: DATA,
      node: process.version
    };
    await fsp.writeFile(path.join(tmp, '_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    /* 5) 换入：老槽位先改名，再把临时目录改名成正式槽位，成功后才删老的 */
    const destDir = path.join(DEST, target.slot);
    const hadOld = await exists(destDir);
    if (hadOld) await fsp.rename(destDir, old);
    try {
      await fsp.rename(tmp, destDir);
    } catch (e) {
      if (hadOld) await fsp.rename(old, destDir).catch(() => { });
      throw e;
    }
    if (hadOld) await fsp.rm(old, { recursive: true, force: true }).catch(() => {
      console.warn(`警告：旧备份目录没删掉（${old}），可手动删，不影响这次备份`);
    });

    /* 6) 更新索引 */
    const index = (await readJson(INDEX_FILE, { slots: {} })) || { slots: {} };
    index.slots = index.slots || {};
    index.slots[target.slot] = { createdAt: manifest.createdAt, questions: manifest.questions, totalBytes };
    index.lastRunAt = manifest.createdAt;
    index.dest = DEST;
    await fsp.writeFile(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');

    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    await log(`${target.slot} 备份完成：${src.questions} 题 / ${imgScan.files} 张题图 / ${human(totalBytes)} / 用时 ${secs}s`);
    console.log(`\n备份位置：${destDir}`);
    console.log(`整库大小：${human(totalBytes)}（题图 ${human(imgScan.bytes)} + 缩略图 ${human(thScan.bytes)} + state ${human(manifest.stateBytes)}）`);
    return 0;
  } catch (e) {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => { });
    if (await exists(old)) await fsp.rename(old, path.join(DEST, target.slot)).catch(() => { });
    await log(`备份失败（${target.slot}）：${e.message}`);
    return 1;
  }
  } finally {
    await releaseLock();
  }
}

/* ---------------- 只检查不写 ---------------- */

async function doVerify() {
  console.log(`备份目录：${DEST}`);
  if (!(await exists(DEST))) { console.log('目录不存在，还没备份过。'); return 1; }
  const slots = await listSlots();
  let okCount = 0;
  for (const s of slots) {
    if (!s.exists) { console.log(`- ${s.slot}: 空`); continue; }
    if (!s.manifest) { console.log(`- ${s.slot}: 存在但没有 _manifest.json（不完整）`); continue; }
    const m = s.manifest;
    const img = await scanDir(path.join(s.dir, 'images'));
    const th = await scanDir(path.join(s.dir, 'thumbs'));
    const stOk = !!(await readJson(path.join(s.dir, 'state.json')));
    const good = stOk && img.files === m.images && th.files === m.thumbs;
    if (good) okCount += 1;
    console.log(`- ${s.slot}: ${good ? '✅ 完整' : '❌ 异常'} | ${m.createdAtLocal} | ${m.questions} 题 / ${img.files} 图 / ${th.files} 缩略图 / ${human(m.totalBytes)}`);
    if (!good) console.log(`    清单记的是 ${m.images} 图 / ${m.thumbs} 缩略图，实际 ${img.files} / ${th.files}；state.json ${stOk ? '可解析' : '解析失败'}`);
  }
  console.log(`\n共 ${okCount} 份可用的完整备份（设计上是 2 份，交替覆盖）。`);
  const extra = (await fsp.readdir(DEST)).filter((n) => n.startsWith('.tmp-') || n.startsWith('.old-'));
  if (extra.length) console.log(`⚠ 残留临时目录 ${extra.length} 个：${extra.join(', ')}（可手动删）`);
  return okCount > 0 ? 0 : 1;
}

/* ---------------- 入口 ---------------- */

try {
  if (VERIFY_ONLY) {
    process.exit(await doVerify());
  } else if (CHECK_ONLY) {
    const d = await decide();
    printDecision(d);
    process.exit(0);
  } else {
    if (IF_DUE) {
      const d = await decide();
      if (!d.due) {
        if (AS_JSON) console.log(JSON.stringify(d));
        else console.log(`跳过备份：${d.why}`);
        await log(`跳过备份：${d.why}`);
        process.exit(0);
      }
      if (!AS_JSON) console.log(`触发备份：${d.why}`);
    }
    process.exit(await doBackup());
  }
} catch (e) {
  console.error('备份脚本出错：', e.message);
  process.exit(1);
}
