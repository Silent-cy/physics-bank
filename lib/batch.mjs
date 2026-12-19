/*
  物理题库 · 批量操作 / 回收站 / 事务（零依赖，只用 node 内置模块）

  server.mjs 的 /api/batch/* 与 agent/wb.mjs 的 batch/trash 命令共用这一份。

  ★ 设计铁律（改动前先读）：
    1. 一道题「在不在回收站」只看 deletedAt 字段，不新增 status 枚举值。
       题始终留在 questions[] 里 —— 这样 imageRefs() 继续保护它的图，
       软删不碰图片，只有 purge（彻底删除）才允许删图。
    2. 所有「正常读路径」必须走 listActive(st) 排除软删题；
       只有回收站视图用 listTrashed(st)。漏改一处就会出现「回收站里的题还在统计/导出里」。
    3. validate 是纯校验：任一不合法就整批抛错，调用方不得部分写入。
       applyChanges 是纯函数：不改入参，返回新 state。
    4. 一次 apply 只由调用方调一次 writeState()：一份备份、rev +1、一次广播。
       本模块不碰 writeState，也不直接写 state.json。
    5. batchId 幂等：同一个 id 已 apply 过就返回上次结果，不重复应用。
       改动前值写 data/batch-log/<batchId>.json（不进 state.json）；
       审计追加 data/audit.jsonl；24h 内可 undo；单批 ≤ 500 题。
*/

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const STATUS_ENUM = ['inbox', 'active', 'archived'];
export const MAX_BATCH = 500;
export const UNDO_MS = 24 * 60 * 60 * 1000;
export const OPS = new Set([
  'addTag', 'removeTag', 'setStatus', 'appendNote',
  'setSource', 'clearScore', 'trash',
]);

/* ---------------- 回收站基础 ---------------- */
export function isTrashed(q) {
  return !!(q && q.deletedAt);
}
export function listActive(st) {
  return ((st && st.questions) || []).filter((q) => !isTrashed(q));
}
export function listTrashed(st) {
  return ((st && st.questions) || []).filter(isTrashed);
}
export function anchorIds(st) {
  const out = new Set();
  const anchors = (st && st.rubric && st.rubric.anchors) || {};
  for (const axis of ['quality', 'difficulty']) {
    for (const a of (anchors[axis] || [])) {
      if (a && a.qid) out.add(a.qid);
    }
  }
  return out;
}

/* ---------------- 校验（纯函数，抛错即整批放弃） ---------------- */
/*
  spec = {
    batchId?: string,        // 省略则生成
    op: 合法 OPS 之一,
    ids: string[],           // 1..500，必须都存在于 st.questions
    payload: { ... },        // 依 op 而定
    _rev?: number,           // 调用方在 apply 前比对；本函数不负责
    actor?: string,
  }
  返回 { batchId, op, ids, changes, skip } —— changes 每项 { id, op, payload, before }
  skip = [{ id, reason }]（目前预留：例如 addTag 已有时不产生 change，但计入 skip 供 UI 显示）
*/
export function validate(spec, st) {
  if (!spec || typeof spec !== 'object') throw new Error('spec 必须是对象');
  if (!OPS.has(spec.op)) throw new Error(`未知操作 ${String(spec.op)}；允许：${[...OPS].join(', ')}`);
  const ids = spec.ids;
  if (!Array.isArray(ids) || !ids.length) throw new Error('ids 必须是非空数组（空选不允许）');
  if (ids.length > MAX_BATCH) throw new Error(`单批最多 ${MAX_BATCH} 题，当前 ${ids.length} 题`);
  const idSet = new Set(ids);
  if (idSet.size !== ids.length) throw new Error('ids 有重复项');
  const byId = new Map(((st && st.questions) || []).map((q) => [q.id, q]));
  for (const id of ids) {
    if (typeof id !== 'string' || !/^q_\d{8}_\d{3}$/.test(id)) throw new Error(`非法题号 ${String(id)}`);
    if (!byId.has(id)) throw new Error(`题号不存在 ${id}`);
  }
  const p = spec.payload && typeof spec.payload === 'object' ? spec.payload : {};

  // 锚点题禁止软删（其它操作允许，但改分有 rate 的护栏，这里不重复限制）
  if (spec.op === 'trash') {
    const anchors = anchorIds(st);
    const hit = ids.filter((id) => anchors.has(id));
    if (hit.length) throw new Error(`锚点题禁止移入回收站：${hit.join(', ')}`);
  }

  // 各 op 的 payload 约束
  if (spec.op === 'setStatus') {
    if (!STATUS_ENUM.includes(p.status)) throw new Error(`status 只能是 ${STATUS_ENUM.join(' / ')}，收到 ${String(p.status)}`);
  }
  if (spec.op === 'addTag' || spec.op === 'removeTag') {
    if (typeof p.group !== 'string' || !p.group) throw new Error('标签操作需要 payload.group');
    if (typeof p.tagId !== 'string' || !p.tagId) throw new Error('标签操作需要 payload.tagId');
    const grp = (st.taxonomy || {})[p.group];
    if (!grp) throw new Error(`标签组不存在 ${p.group}`);
    if (!(grp.terms || []).some((t) => (t.id || t.name) === p.tagId)) {
      throw new Error(`标签 ${p.tagId} 不在组 ${p.group} 里`);
    }
  }
  if (spec.op === 'appendNote') {
    if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('appendNote 需要非空 payload.text');
  }
  if (spec.op === 'setSource') {
    if (typeof p.source !== 'string') throw new Error('setSource 需要 payload.source 字符串（空串=清除）');
  }

  const changes = [];
  const skip = [];
  for (const id of ids) {
    const q = byId.get(id);
    const before = snapshot(q, spec.op);
    const c = { id, op: spec.op, payload: { ...p }, before };

    if (spec.op === 'addTag') {
      const arr = ((q.tags || {})[p.group] || []).slice();
      if (arr.includes(p.tagId)) { skip.push({ id, reason: '已有该标签' }); continue; }
    }
    if (spec.op === 'removeTag') {
      const arr = ((q.tags || {})[p.group] || []).slice();
      if (!arr.includes(p.tagId)) { skip.push({ id, reason: '没有该标签' }); continue; }
    }
    if (spec.op === 'trash' && isTrashed(q)) { skip.push({ id, reason: '已在回收站' }); continue; }
    changes.push(c);
  }
  if (!changes.length) throw new Error('没有任何题需要改动（全部跳过）');

  return {
    batchId: typeof spec.batchId === 'string' && spec.batchId ? spec.batchId : newId(),
    op: spec.op,
    ids,
    changes,
    skip,
    actor: String(spec.actor || 'unknown'),
  };
}

/* 改动前值快照：只记本次 op 会碰的字段，供 undo 精确还原 */
function snapshot(q, op) {
  const snap = { id: q.id };
  if (op === 'addTag' || op === 'removeTag') snap.tags = JSON.parse(JSON.stringify(q.tags || {}));
  if (op === 'setStatus') snap.status = q.status;
  if (op === 'appendNote') snap.note = typeof q.note === 'string' ? q.note : '';
  if (op === 'setSource') snap.source = typeof q.source === 'string' ? q.source : '';
  if (op === 'clearScore') {
    snap.quality = q.quality;
    snap.difficulty = q.difficulty;
    snap.ratedWith = q.custom && q.custom.ratedWith ? JSON.parse(JSON.stringify(q.custom.ratedWith)) : undefined;
  }
  if (op === 'trash') {
    snap.deletedAt = q.deletedAt;
    snap.deletedBy = q.deletedBy;
    snap.deletedReason = q.deletedReason;
  }
  return snap;
}

export function newId() {
  return 'b' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}
export function nowISO() {
  return new Date().toISOString();
}

/* ---------------- 应用（纯函数，不改入参） ---------------- */
/*
  返回 { state, applied:[id...] }。调用方拿 state 去 writeState 一次。
  ⚠ clearScore 只删 quality / difficulty / custom.ratedWith，
    保留 custom.qualityDims（验收 3）、transcript、analyses、note、tags。
*/
export function applyChanges(st, plan, at = nowISO()) {
  const next = JSON.parse(JSON.stringify(st));
  const byId = new Map(next.questions.map((q) => [q.id, q]));
  const applied = [];
  for (const c of plan.changes) {
    const q = byId.get(c.id);
    if (!q) throw new Error(`应用时题号消失 ${c.id}`);
    const p = c.payload;
    switch (plan.op) {
      case 'addTag': {
        q.tags = q.tags || {};
        q.tags[p.group] = (q.tags[p.group] || []).slice();
        if (!q.tags[p.group].includes(p.tagId)) q.tags[p.group].push(p.tagId);
        break;
      }
      case 'removeTag': {
        if (q.tags && Array.isArray(q.tags[p.group])) {
          q.tags[p.group] = q.tags[p.group].filter((t) => t !== p.tagId);
        }
        break;
      }
      case 'setStatus':
        q.status = p.status;
        break;
      case 'appendNote': {
        const old = typeof q.note === 'string' ? q.note : '';
        q.note = old ? `${old}\n${p.text}` : String(p.text);
        break;
      }
      case 'setSource':
        q.source = String(p.source);
        break;
      case 'clearScore':
        delete q.quality;
        delete q.difficulty;
        if (q.custom && q.custom.ratedWith) delete q.custom.ratedWith;
        break;
      case 'trash':
        q.deletedAt = at;
        q.deletedBy = plan.actor;
        q.deletedReason = String(p.reason || '');
        break;
      default:
        throw new Error(`无法应用的操作 ${plan.op}`);
    }
    q.updatedAt = at;
    applied.push(c.id);
  }
  next.updatedAt = at;
  if (plan.op === 'trash' && !next.settings) next.settings = {};
  return { state: next, applied };
}

/* ---------------- 撤销（纯函数，按 before 还原） ---------------- */
export function undoChanges(st, log, at = nowISO()) {
  const next = JSON.parse(JSON.stringify(st));
  const byId = new Map(next.questions.map((q) => [q.id, q]));
  const restored = [];
  for (const c of log.changes) {
    const q = byId.get(c.id);
    if (!q) continue;
    const b = c.before || {};
    switch (log.op) {
      case 'addTag':
      case 'removeTag':
        q.tags = JSON.parse(JSON.stringify(b.tags || {}));
        break;
      case 'setStatus':
        q.status = b.status;
        break;
      case 'appendNote':
        q.note = b.note;
        break;
      case 'setSource':
        q.source = b.source;
        break;
      case 'clearScore':
        if (b.quality === undefined) delete q.quality; else q.quality = b.quality;
        if (b.difficulty === undefined) delete q.difficulty; else q.difficulty = b.difficulty;
        q.custom = q.custom || {};
        if (b.ratedWith === undefined) delete q.custom.ratedWith; else q.custom.ratedWith = b.ratedWith;
        break;
      case 'trash':
        if (b.deletedAt === undefined) delete q.deletedAt; else q.deletedAt = b.deletedAt;
        if (b.deletedBy === undefined) delete q.deletedBy; else q.deletedBy = b.deletedBy;
        if (b.deletedReason === undefined) delete q.deletedReason; else q.deletedReason = b.deletedReason;
        break;
      default:
        throw new Error(`无法撤销的操作 ${log.op}`);
    }
    q.updatedAt = at;
    restored.push(c.id);
  }
  next.updatedAt = at;
  return { state: next, restored };
}

/* ---------------- 日志 / 审计（落盘到 state.json 之外） ---------------- */
export function logDir(rootData = 'data') {
  return path.join(rootData, 'batch-log');
}
export function logPath(batchId, rootData = 'data') {
  if (typeof batchId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(batchId)) throw new Error('非法 batchId');
  return path.join(logDir(rootData), batchId + '.json');
}

export async function writeLog(plan, extra, rootData = 'data') {
  const dir = logDir(rootData);
  await fsp.mkdir(dir, { recursive: true });
  const record = {
    batchId: plan.batchId,
    op: plan.op,
    at: nowISO(),
    actor: plan.actor,
    ids: plan.ids,
    changes: plan.changes,
    skip: plan.skip,
    appliedRev: extra.appliedRev !== undefined ? extra.appliedRev : extra.rev,
    selectedRev: extra.selectedRev,
    applied: extra.applied !== undefined ? extra.applied : true,
    ...extra,
  };
  await fsp.writeFile(logPath(plan.batchId, rootData), JSON.stringify(record, null, 2), 'utf8');
  return record;
}
export async function readLog(batchId, rootData = 'data') {
  try {
    return JSON.parse(await fsp.readFile(logPath(batchId, rootData), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
export async function appendAudit(entry, rootData = 'data') {
  const file = path.join(rootData, 'audit.jsonl');
  const line = JSON.stringify({ at: nowISO(), ...entry }) + '\n';
  await fsp.appendFile(file, line, 'utf8');
}

/* 查看某批是否已应用（幂等键）。24h 后的日志仍可作为审计，但不再允许 undo。 */
export async function appliedResult(batchId, rootData = 'data') {
  const log = await readLog(batchId, rootData);
  // applied 显式标记或有 appliedRev 都算已应用（CLI 无内存 rev，靠 applied:true）
  if (!log || (log.applied !== true && log.appliedRev == null)) return null;
  const age = Date.now() - Date.parse(log.at);
  return {
    log,
    rev: log.appliedRev,
    undoable: age <= UNDO_MS && !log.undone && !log.purged,
    ageHours: Math.round((age / 3600000) * 10) / 10,
  };
}
