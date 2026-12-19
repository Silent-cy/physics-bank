/*
  物理题库 · 数据健康检查（零依赖，只读，不写盘）

  checkState(st, opts) → issues[]
    opts = { root: 项目根(abs), deep: false, maxPerCode: Infinity }
    issue = { level:'L1'..'L6', code, qid?, detail, severity:'error'|'warn' }

  ★ 铁律：本模块绝不写任何文件、绝不修改 st。只 fs.statSync / readFileSync。
    浅检只用 statSync（全库 <3s）；--deep 才算 sha 与读图片尺寸。

  code 表见 docs/数据结构与扩展点.md §10。
*/
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ID_RE = /^q_\d{8}_\d{3}$/;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/* 版本主次号：v0.6.3 → v0.6（patch 不影响兼容） */
function majorMinor(v) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? `v${m[1]}.${m[2]}` : '';
}

function inStep(v, step, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return false;
  if (!step) return true;
  const k = Math.round(n / step);
  return Math.abs(k * step - n) < 1e-6;
}

/* 读 PNG / JPEG 宽高（只读文件头，不解码） */
export function imageSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(32);
    const n = fs.readSync(fd, head, 0, 32, 0);
    if (n >= 24 && head.subarray(1, 4).toString() === 'PNG') {
      return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
    }
    if (n >= 4 && head[0] === 0xff && head[1] === 0xd8) {
      // JPEG: 扫 marker 找 SOF0/SOF2
      const buf = fs.readFileSync(file);
      for (let i = 2; i < buf.length - 9;) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01) { i += 2; continue; }
        if (marker === 0xd9 || marker === 0xda) break;
        const len = buf.readUInt16BE(i + 2);
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* 读不到尺寸就跳过，不算 issue */ }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  return null;
}

/**
 * 纯检查：不写盘、不改 st。
 */
export function checkState(st, opts = {}) {
  const root = opts.root || process.cwd();
  const deep = !!opts.deep;
  const imgDir = path.join(root, 'data', 'images');
  const thumbDir = path.join(root, 'data', 'thumbs');
  const issues = [];
  const add = (level, code, detail, severity = 'error', qid) => {
    issues.push(qid ? { level, code, qid, detail, severity } : { level, code, detail, severity });
  };
  const exists = (dir, rel) => {
    try { return fs.statSync(path.join(dir, String(rel || ''))).isFile(); } catch { return false; }
  };

  const questions = Array.isArray(st && st.questions) ? st.questions : [];
  const scoring = (st && st.scoring) || {};
  const rubric = (st && st.rubric) || {};
  const dCfg = scoring.difficulty || {};
  const qCfg = scoring.quality || {};
  const dimsDef = (qCfg.dims || []);
  const rubricMM = majorMinor(rubric.version);

  /* ---------- L1 结构 ---------- */
  const seen = new Map();
  for (const q of questions) {
    const qid = q && q.id;
    if (!qid) { add('L1', 'MISSING_FIELD', '题缺 id', 'error', '(未知)'); continue; }
    if (!q.tags || typeof q.tags !== 'object' || Array.isArray(q.tags)) add('L1', 'MISSING_FIELD', 'tags 不是对象', 'error', qid);
    if (!Array.isArray(q.images)) add('L1', 'MISSING_FIELD', 'images 不是数组', 'error', qid);
    if (!ID_RE.test(String(qid))) add('L1', 'BAD_ID_FORMAT', `id=${qid} 不匹配 q_YYYYMMDD_NNN`, 'error', qid);

    if (q.difficulty != null && !inStep(q.difficulty, Number(dCfg.step || 0.5), Number(dCfg.min ?? 1), Number(dCfg.max ?? 5))) {
      add('L1', 'BAD_DIFFICULTY', `difficulty=${q.difficulty}（应 ${dCfg.min ?? 1}–${dCfg.max ?? 5}，步长 ${dCfg.step || 0.5}）`, 'error', qid);
    }
    if (q.quality != null && !inStep(q.quality, Number(qCfg.step || 0.1), Number(qCfg.min ?? 0), Number(qCfg.max ?? 5))) {
      add('L1', 'BAD_QUALITY', `quality=${q.quality}（应 ${qCfg.min ?? 0}–${qCfg.max ?? 5}，步长 ${qCfg.step || 0.1}）`, 'error', qid);
    }

    /* ---------- L2 引用 + 深检 sha ---------- */
    for (const im of (q.images || [])) {
      if (!im || typeof im !== 'object') continue;
      if (!im.file) add('L2', 'IMAGE_MISSING', 'images[] 项缺 file', 'error', qid);
      else if (!exists(imgDir, im.file)) add('L2', 'IMAGE_MISSING', `原图不存在 ${im.file}`, 'error', qid);
      if (im.thumb && !exists(thumbDir, im.thumb)) add('L2', 'THUMB_MISSING', `缩略图不存在 ${im.thumb}`, 'error', qid);
      if (deep && im.sha && im.file) {
        try {
          const buf = fs.readFileSync(path.join(imgDir, im.file));
          const got = sha256(buf);
          if (got !== im.sha) add('L2', 'SHA_MISMATCH', `${im.file} 实际 ${got.slice(0, 12)} / 记录 ${String(im.sha).slice(0, 12)}`, 'error', qid);
        } catch { /* 文件缺失已由 IMAGE_MISSING 报，不重复 */ }
      }
    }

    /* ---------- L4 语义 ---------- */
    const custom = q.custom || {};
    if (custom.ratedWith && custom.ratedWith.version && rubricMM) {
      const vmm = majorMinor(custom.ratedWith.version);
      if (vmm && vmm !== rubricMM) add('L4', 'VERSION_MISMATCH', `ratedWith=${custom.ratedWith.version} / rubric=${rubric.version}`, 'error', qid);
    }
    const tr = custom.transcript;
    for (const pg of (custom.analyses || [])) {
      if (!pg || !pg.basedOn) continue;
      const bv = Number(pg.basedOn.version), tv = Number(tr && tr.version);
      if (Number.isFinite(bv) && Number.isFinite(tv) && bv !== tv) {
        add('L4', 'BASE_VERSION_STALE', `页 ${pg.id || '?'} basedOn=v${bv} / transcript=v${tv}`, 'error', qid);
      }
    }
    if (q.quality != null && custom.qualityDims && Array.isArray(custom.qualityDims.d) && dimsDef.length) {
      const d = custom.qualityDims.d;
      if (d.length === dimsDef.length) {
        const sum = d.reduce((a, x, i) => a + Number(x || 0) * Number(dimsDef[i].max || 0), 0) + Number(custom.qualityDims.adj || 0);
        // 与现有 check-dims 对齐用 0.06（方案写的 0.05 会把 17 道 diff=0.05 的题误报）
        if (Math.abs(sum - Number(q.quality)) > 0.06) {
          add('L4', 'DIMS_SUM_OFF', `Σ(dims×max)+adj=${sum.toFixed(3)} / quality=${q.quality}`, 'error', qid);
        }
      }
    }

    /* ---------- L5 内容 ---------- */
    if (tr && Array.isArray(tr.blocks)) {
      for (const b of tr.blocks) {
        if (b && b.type !== 'options' && typeof b.text === 'string' && !b.text.trim()) {
          add('L5', 'EMPTY_BLOCK', `${b.type || 'text'} 块文本为空`, 'warn', qid);
        }
      }
    }
    if (deep && tr && Array.isArray(tr.diagrams)) {
      for (const dg of tr.diagrams) {
        if (!dg || !dg.rect) continue;
        const im = (q.images || [])[Number(dg.image) || 0];
        if (!im || !im.file) continue;
        let size = imageSize(path.join(imgDir, im.file));
        if (!size && im.thumb) size = imageSize(path.join(thumbDir, im.thumb));
        if (!size) continue;
        const r = dg.rect;
        if (Number(r.x) < 0 || Number(r.y) < 0 || Number(r.x) + Number(r.w) > size.w + 1 || Number(r.y) + Number(r.h) > size.h + 1) {
          add('L5', 'RECT_OUT_OF_BOUNDS', `rect(${r.x},${r.y},${r.w},${r.h}) 超出 ${size.w}×${size.h}`, 'error', qid);
        }
      }
    }

    seen.set(String(qid), (seen.get(String(qid)) || 0) + 1);
  }

  /* ---------- L3 唯一 ---------- */
  for (const [id, n] of seen) if (n > 1) add('L3', 'DUP_ID', `题号 ${id} 出现 ${n} 次`, 'error', id);
  const idSeq = (st.settings || {}).idSeq || {};
  const maxByDay = new Map();
  for (const q of questions) {
    const m = /^q_(\d{8})_(\d{3})$/.exec(String(q.id || ''));
    if (m) maxByDay.set(m[1], Math.max(maxByDay.get(m[1]) || 0, Number(m[2])));
  }
  for (const [day, max] of maxByDay) {
    if (Number(idSeq[day] || 0) < max) add('L3', 'IDSEQ_LOW', `${day}: idSeq=${idSeq[day] || 0} < 最大号 ${max}`, 'error');
  }
  const shaOwners = new Map();
  for (const q of questions) for (const im of (q.images || [])) {
    if (!im || !im.sha) continue;
    if (!shaOwners.has(im.sha)) shaOwners.set(im.sha, new Set());
    shaOwners.get(im.sha).add(q.id);
  }
  for (const [sha, owners] of shaOwners) {
    if (owners.size > 1) add('L3', 'DUP_SHA', `sha ${sha.slice(0, 12)} 被 ${owners.size} 题共用：${[...owners].join(',')}`, 'warn');
  }

  /* ---------- L6 目录（只报不删） ---------- */
  const referencedDirs = new Set(questions.map((q) => String(q.id || '')));
  const referencedFiles = new Set();
  for (const q of questions) for (const im of (q.images || [])) {
    if (!im) continue;
    if (im.file) referencedFiles.add('images/' + im.file);
    if (im.thumb) referencedFiles.add('thumbs/' + im.thumb);
  }
  for (const [dirName, relBase] of [['images', 'images'], ['thumbs', 'thumbs']]) {
    const dir = path.join(root, 'data', dirName);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!referencedDirs.has(e.name)) add('L6', 'ORPHAN', `data/${relBase}/${e.name}/ 无题引用`, 'warn');
      } else if (e.isFile()) {
        if (!referencedFiles.has(`${relBase}/${e.name}`)) add('L6', 'ORPHAN', `data/${relBase}/${e.name} 无题引用`, 'warn');
      }
    }
  }

  return issues;
}

/* 按 code 分组统计，用于 CLI 输出 */
export function groupIssues(issues) {
  const by = new Map();
  for (const it of issues) {
    if (!by.has(it.code)) by.set(it.code, { count: 0, severity: it.severity, samples: [] });
    const g = by.get(it.code);
    g.count++;
    if (g.samples.length < 10) g.samples.push(it);
  }
  return [...by.entries()].sort((a, b) => b[1].count - a[1].count);
}

/* 供接入钩子用：读 state → 浅检 → 写 data/_health.json（不入 state.json）。
   ★ CLI 的 health 命令不调用本函数（CLI 必须纯只读）。 */
export async function runAndSave(root, { deep = false } = {}) {
  const fsp = await import('node:fs/promises');
  const statePath = path.join(root, 'data', 'state.json');
  const st = JSON.parse(await fsp.readFile(statePath, 'utf8'));
  const t0 = Date.now();
  const issues = checkState(st, { root, deep });
  const ms = Date.now() - t0;
  const errors = issues.filter((i) => i.severity === 'error').length;
  const report = {
    at: new Date().toISOString(), deep, ms,
    errors, warns: issues.length - errors,
    byCode: Object.fromEntries(groupIssues(issues).map(([c, g]) => [c, g.count])),
    issues,
  };
  await fsp.writeFile(path.join(root, 'data', '_health.json'), JSON.stringify(report, null, 2), 'utf8');
  return report;
}
