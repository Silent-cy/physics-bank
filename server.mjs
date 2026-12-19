#!/usr/bin/env node
/*
  物理题库 · 本机主机服务
  零依赖，只用 Node 内置模块。Node 18+ 即可（照搬自 teacher-hub，端口错开）。

  作用：
    1. 托管 public/ 静态页面（电脑 + 手机同一套）
    2. /api/state 读写明文 data/state.json
    3. /api/upload 接收图片（base64），原图存 data/images/，缩略图存 data/thumbs/
    4. SSE 把变更实时推给所有设备；外部（agent / 手动）改 state.json 也会自动广播

  启动：
    双击 start.bat，或 node server.mjs
  环境变量：
    WB_PORT   端口，默认 8788
    WB_HOST   绑定地址，默认 0.0.0.0（局域网可访问）
    WB_TOKEN  可选访问口令，设置后所有 /api 请求需带 ?token= 或 X-WB-Token
    WB_AUTH   可选访问密码 "user:pass"（也读 data/.auth）；只对非本机请求生效，用于挂公网/隧道时挡人
*/
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { exec, execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sha256, levelOf, imagePairs, textPairs, textOfQuestion,
  normText, textNeighbors, TEXT_MIN_LEN,
  collectImages, quickImageDupes, forgetSha
} from './lib/dedupe.mjs';
import {
  validate as batchValidate, applyChanges as batchApply, undoChanges as batchUndo,
  writeLog as batchWriteLog, readLog as batchReadLog, appendAudit as batchAudit,
  appliedResult as batchApplied, isTrashed as isTrashedFn, listActive as listActiveFn,
  listTrashed as listTrashedFn, anchorIds as anchorIdsFn, UNDO_MS as BATCH_UNDO_MS,
  newId as batchNewId,
} from './lib/batch.mjs';
import { nextQid as nextQidLib } from './lib/qid.mjs';
import { revConflict } from './lib/rev.mjs';
import { runAndSave as healthRunAndSave } from './lib/health.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'state.json');
const SEED_FILE = path.join(DATA_DIR, 'seed.json');
const IMG_DIR = path.join(DATA_DIR, 'images');
const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
const CLIP_DIR = path.join(DATA_DIR, 'clip');       // 「复制全文」临时裁剪图，固定文件名覆盖，不进 state.json
const PORT = Number(process.env.WB_PORT || 8788);
const HOST = process.env.WB_HOST || '0.0.0.0';
const TOKEN = process.env.WB_TOKEN || '';
/* 访问密码（可选）：格式 "user:pass"。优先环境变量 WB_AUTH，其次读 data/.auth 文件。
   只对「非本机」请求生效 —— 127.0.0.1 打开不弹框；局域网 IP、Cloudflare 隧道一律要登录。
   没设就完全不加限制（保持原来的本机用法）。 */
const AUTH = (() => {
  if (process.env.WB_AUTH && process.env.WB_AUTH.trim()) return process.env.WB_AUTH.trim();
  try { return fs.readFileSync(path.join(DATA_DIR, '.auth'), 'utf8').trim(); } catch { return ''; }
})();
function authRequired(req) {
  if (!AUTH) return false;
  if (req.headers['cf-connecting-ip']) return true;
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return !(host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1');
}
function basicOk(req) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  let raw = '';
  try { raw = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
  const a = Buffer.from(raw), b = Buffer.from(AUTH);
  return a.length === b.length && a.equals(b);
}

/* ---------------- 自动备份：打开题库时判断一次 ----------------
   规则（2026-11-14 定）：距上次备份 ≥ N 天 **且** 题库内容有改动 → 备份一份；否则什么都不做。
   判断逻辑只写在 agent/backup.mjs 里（--check），服务端不复制一份，免得两边判断不一致。
   10 分钟内只判一次：反复刷新页面不会反复起进程。
   备份进程独立启动并 unref，不阻塞页面、不拖慢接口。 */
const BACKUP_SCRIPT = path.join(ROOT, 'agent', 'backup.mjs');
const BACKUP_DAYS = Number(process.env.WB_BACKUP_DAYS || 3);
const BACKUP_CHECK_GAP = 10 * 60 * 1000;
let backupCheckAt = 0;
let backupInfo = {
  checkedAt: 0, due: false, why: '还没有检查过', lastAtLocal: null,
  daysSince: null, changed: null, running: false, startedAt: 0, intervalDays: BACKUP_DAYS
};

/* 手动备份：页面上点「备份」时调用。无条件备一份（不看天数、不看有没有改动），
   跑到结束才返回，好让页面能给出准确结果；备份期间服务照常响应其它请求。 */
const BACKUP_DIR = path.resolve(process.env.WB_BACKUP_DIR || 'F:/题库备份');
function newestBackup() {
  let best = null;
  for (const slot of ['slot-1', 'slot-2']) {
    const f = path.join(BACKUP_DIR, slot, '_manifest.json');
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!best || String(m.createdAt) > String(best.manifest.createdAt)) best = { slot, manifest: m };
    } catch { /* 这个槽位还没有或坏了，跳过 */ }
  }
  return best;
}
function runBackupNow() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BACKUP_SCRIPT], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已经退出 */ } }, 180000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.slice(-1200), err: err.slice(-600), latest: newestBackup() });
    });
  });
}

function backupCheck(force = false) {
  return new Promise((resolve) => {
    const now = Date.now();
    if (!force && now - backupCheckAt < BACKUP_CHECK_GAP) return resolve(backupInfo);
    backupCheckAt = now;
    const startedAt = backupInfo.startedAt || 0;
    execFile(
      process.execPath,
      [BACKUP_SCRIPT, '--check', '--json', '--days', String(BACKUP_DAYS)],
      { cwd: ROOT, timeout: 20000, windowsHide: true },
      (err, stdout) => {
        let d = null;
        try { d = JSON.parse(String(stdout || '').trim().split(/\r?\n/).pop() || '{}'); } catch { /* 解析失败按失败处理 */ }
        if (!d || !d.dest) {
          backupInfo = { ...backupInfo, checkedAt: now, due: false, why: '备份检查失败' + (err ? '：' + err.message : '') };
          return resolve(backupInfo);
        }
        backupInfo = { ...d, checkedAt: now, startedAt };
        if (d.due) {
          try {
            const child = spawn(process.execPath, [BACKUP_SCRIPT], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
            backupInfo.startedAt = now;
            backupInfo.why = d.why + ' → 已开始备份';
            console.log(`[备份] ${backupInfo.why}`);
          } catch (e) {
            backupInfo.why = '启动备份进程失败：' + e.message;
          }
        }
        resolve(backupInfo);
      }
    );
  });
}

// 控制台窗口标题（中文由 Node 设置，避免写进 .bat 里被 cmd 解析串字节）
try { process.title = '物理题库 —— 这个窗口别关'; } catch { /* 忽略 */ }

// 用系统默认浏览器打开本机页面；打不开也不算错（手动输地址即可）
function openBrowser(url = `http://127.0.0.1:${PORT}`) {
  if (process.env.WB_NO_OPEN) return;
  try {
    exec('start "" "' + url + '"', { windowsHide: true }, () => {});
  } catch { /* 忽略 */ }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon'
};

let rev = 1;
let lastPutAt = 0;
const sseClients = new Set();
const reqCtx = new AsyncLocalStorage();   // 每个请求的上下文（记录发起方 clientId，SSE 广播时用于回声识别）

function nowISO() { return new Date().toISOString(); }
function pad2(n) { return String(n).padStart(2, '0'); }

/* 题号 = q_<建题日期>_<当天第几题>，例：q_20261108_007
   序号按当天已有题号的最大值 +1，三位补零（超过 999 自然变长，不会截断）。
   同时在 settings.idSeq 里记一份已发到几号：即使当天的题被删掉，号也不回收复用
   —— 老提示词里出现过的题号永远不会指向另一道题。 */
function dayStamp(d = new Date()) {
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
}
/* 题号发放：纯函数已抽到 lib/qid.mjs（供测试独立 import），这里薄封装保持调用点不变 */
function nextQid(st) {
  return nextQidLib(st, dayStamp());
}

function broadcast(reason) {
  const cid = (reqCtx.getStore() && reqCtx.getStore().clientId) || '';
  const payload = `event: change\ndata: ${JSON.stringify({ rev, reason, at: nowISO(), cid })}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

async function ensureData() {
  await fsp.mkdir(IMG_DIR, { recursive: true });
  await fsp.mkdir(THUMB_DIR, { recursive: true });
  await fsp.mkdir(CLIP_DIR, { recursive: true });
  try { await fsp.access(DATA_FILE); }
  catch {
    let seed;
    // 默认模板：优先 data/seed.json，其次仓库根 seed.json（公开仓库自带，克隆后即可初始化）
    for (const f of [SEED_FILE, path.join(ROOT, 'seed.json')]) {
      try { seed = JSON.parse(await fsp.readFile(f, 'utf8')); break; } catch { /* try next */ }
    }
    if (!seed) {
      seed = {
        version: 1, appName: '物理题库', updatedAt: nowISO(),
        scoring: {}, taxonomy: {}, questions: [], settings: {}
      };
    }
    seed.updatedAt = nowISO();
    await atomicWrite(DATA_FILE, JSON.stringify(seed, null, 2));
    console.log('  已从 seed.json 初始化 data/state.json');
  }
}

/* ---- 状态内存缓存（P0 性能，2026-12-17）----
   原来每次 GET /api/state、每次 PATCH 都要从磁盘读+parse 2.7MB 的 state.json。
   现在首次请求时读一次放内存；writeState 写盘后同步更新内存；agent/wb.mjs 这类
   外部进程直接改 state.json 时用「mtime+size 文件指纹」比对自动重载，不会读到旧数据。 */
let stateCache = null;
let stateCacheSig = '';
let stateJsonCache = null;      // GET /api/state 响应体缓存（含 rev），写盘/rev 变化时失效
let stateJsonRev = null;
async function stateFileSig() {
  const s = await fsp.stat(DATA_FILE);
  return s.mtimeMs + ':' + s.size;
}
async function ensureStateCache() {
  const sig = await stateFileSig();
  if (!stateCache || sig !== stateCacheSig) {
    stateCache = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
    stateCacheSig = sig;
    stateJsonCache = null;
  }
  return stateCache;
}
async function readStateRaw() {
  await ensureStateCache();
  // 调用方会就地改返回的对象（再交给 writeState），给副本避免改坏缓存
  return structuredClone(stateCache);
}
async function readState() {
  const s = await readStateRaw();
  s.rev = rev;
  return s;
}
/* GET /api/state 专用：把「state + rev」序列化结果缓存下来，反复 GET 不重复 stringify */
async function readStateJson() {
  await ensureStateCache();
  if (!stateJsonCache || stateJsonRev !== rev) {
    stateJsonCache = JSON.stringify({ ...stateCache, rev });
    stateJsonRev = rev;
  }
  return stateJsonCache;
}
function atomicWrite(file, text) {
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  return fsp.writeFile(tmp, text, 'utf8').then(() => fsp.rename(tmp, file));
}

/* ---------------- 图片副本清理 ----------------
   只接受形如 "<题号>/<文件名>" 的相对路径，且必须落在本项目
   data/images 或 data/thumbs 内；删除前再确认新 state 里已无引用。 */
function imageRefs(st) {
  const refs = new Set();
  for (const q of ((st && st.questions) || [])) {
    for (const im of (q.images || [])) {
      if (im && im.file) refs.add(String(im.file));
      if (im && im.thumb) refs.add(String(im.thumb));
    }
  }
  return refs;
}
function safeRel(r) {
  if (typeof r !== 'string' || !r) return null;
  const s = r.replace(/\\/g, '/');
  if (s.includes('..') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(s)) return null;
  return s;
}
async function deleteImageFiles(list, st) {
  const refs = imageRefs(st);
  const out = { deleted: 0, skipped: 0, failed: [] };
  for (const raw of (Array.isArray(list) ? list : [])) {
    const rel = safeRel(raw);
    if (!rel) { out.failed.push('非法路径: ' + String(raw)); continue; }
    if (refs.has(rel)) { out.skipped++; continue; }   // 仍被某道题引用 → 绝不删
    for (const base of [IMG_DIR, THUMB_DIR]) {
      const f = path.join(base, rel);
      if (!path.resolve(f).startsWith(path.resolve(base) + path.sep)) continue;
      try {
        await fsp.unlink(f);
        out.deleted++;
        forgetSha(rel);
      } catch (e) {
        if (e.code !== 'ENOENT') out.failed.push(rel + ': ' + e.message);
      }
    }
  }
  return out;
}
async function scanOrphanImages() {
  const st = await readStateRaw();
  const refs = imageRefs(st);
  const out = [];
  for (const [kind, base] of [['images', IMG_DIR], ['thumbs', THUMB_DIR]]) {
    let dirs = [];
    try { dirs = await fsp.readdir(base, { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let files = [];
      try { files = await fsp.readdir(path.join(base, d.name)); } catch { continue; }
      for (const f of files) {
        const rel = d.name + '/' + f;
        if (refs.has(rel)) continue;
        const stat = await fsp.stat(path.join(base, rel)).catch(() => ({ size: 0 }));
        out.push({ kind, rel, bytes: stat.size });
      }
    }
  }
  return out;
}

async function writeState(st, reason) {
  st.updatedAt = nowISO();
  await atomicWrite(DATA_FILE, JSON.stringify(st, null, 2));
  // 写盘成功后同步内存缓存：省掉下一次请求的读盘+parse；记录新文件指纹避免误判外部修改
  stateCache = st;
  stateJsonCache = null;
  try { stateCacheSig = await stateFileSig(); } catch { stateCacheSig = ''; }
  rev += 1;
  lastPutAt = Date.now();
  broadcast(reason);
}

/* 题干的文字指纹变了就顺手跟全库比一次。
   这是「同一道题、换了一张截图」唯一的发现时机 ——
   上传时只有图没有字，比不出来；转录一写进来才比得出来。 */
function changedTextDupes(oldSt, newSt) {
  const before = new Map(((oldSt && oldSt.questions) || []).map((q) => [q.id, normText(textOfQuestion(q))]));
  const label = new Map(((newSt && newSt.questions) || []).map((q) => [q.id, q.title || q.source || '']));
  const out = [];
  for (const q of ((newSt && newSt.questions) || [])) {
    const now = normText(textOfQuestion(q));
    if (now.length < TEXT_MIN_LEN) continue;
    if (before.get(q.id) === now) continue;      // 题干没变，不重复打扰
    for (const p of textNeighbors(newSt, q.id)) {
      const lv = levelOf(p);
      out.push({ ...p, level: lv.key, label: lv.text, la: label.get(p.a) || '', lb: label.get(p.b) || '' });
    }
  }
  return out.slice(0, 8);
}

/* 预览用：把「改后」压成一句人话，避免把整道题塞给前端 */
function describeAfter(op, change, st) {
  const p = change.payload || {};
  const q = ((st && st.questions) || []).find((x) => x.id === change.id) || {};
  switch (op) {
    case 'addTag': {
      const tags = ((q.tags || {})[p.group] || []).slice();
      if (!tags.includes(p.tagId)) tags.push(p.tagId);
      return `${p.group}: ${JSON.stringify(tags)}`;
    }
    case 'removeTag': {
      const tags = ((q.tags || {})[p.group] || []).filter((t) => t !== p.tagId);
      return `${p.group}: ${JSON.stringify(tags)}`;
    }
    case 'setStatus': return `status=${p.status}`;
    case 'appendNote': return `note += ${String(p.text).slice(0, 40)}${String(p.text).length > 40 ? '…' : ''}`;
    case 'setSource': return p.source ? `source=${p.source}` : 'source 清除';
    case 'clearScore': return 'quality/difficulty/ratedWith 清除（qualityDims 保留）';
    case 'trash': return `移入回收站（${p.reason || '无理由'}）`;
    default: return '(未知)';
  }
}

function send(res, code, obj, extraHeaders) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  const h = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  }, extraHeaders || {});
  res.writeHead(code, h);
  res.end(body);
}
function authorized(req, url) {
  if (!TOKEN) return true;
  return (req.headers['x-wb-token'] || url.searchParams.get('token')) === TOKEN;
}
function readBody(req, limitBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function parseDataImage(str) {
  const m = String(str || '').match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
  if (!m) return null;
  let ext = m[1].toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';
  if (!['jpg', 'png', 'webp', 'gif'].includes(ext)) return null;
  return { ext, buf: Buffer.from(m[2], 'base64') };
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function serveImageDir(req, res, p, base, prefix) {
  let rel = '';
  try { rel = decodeURIComponent(p.slice(prefix.length)); } catch { rel = ''; }
  if (!rel || rel.includes('..') || rel.includes('\\') || rel[0] === '/') {
    res.writeHead(400); res.end('bad path'); return;
  }
  const file = path.join(base, rel);
  if (!path.resolve(file).startsWith(path.resolve(base) + path.sep)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('404'); return; }
    // 题面图会被"重裁覆盖"（文件名不变、内容变），不能长缓存；改为每次带 If-Modified-Since 校验，
    // 没变就 304，变了就发新图。前端 <img> 另外带 ?v=bytes 做一次性失效。
    const lastMod = st.mtime.toUTCString();
    const since = req.headers['if-modified-since'];
    if (since && Date.parse(since) >= Math.floor(st.mtimeMs / 1000) * 1000) {
      res.writeHead(304, { 'Cache-Control': 'no-cache', 'Last-Modified': lastMod }); res.end(); return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Last-Modified': lastMod,
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function lanAddresses() {
  const out = [];
  for (const name of Object.keys(os.networkInterfaces())) {
    for (const ni of os.networkInterfaces()[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      out.push({ iface: name, address: ni.address });
    }
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  if (authRequired(req) && !basicOk(req)) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="physics-bank", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8'
    });
    res.end('需要访问密码（浏览器会弹登录框）');
    return;
  }
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;
  // 记录发起方（前端每个标签页一个 CLIENT_ID，请求头 X-WB-Client 或 SSE ?cid= 带入）：
  // 写盘广播时原样带回，前端据此忽略自己这次改动触发的 SSE 回声
  reqCtx.enterWith({ clientId: String(req.headers['x-wb-client'] || url.searchParams.get('cid') || '') });

  if (p.startsWith('/api/')) {
    if (!authorized(req, url)) { send(res, 401, { error: '需要访问口令' }); return; }

    if (p === '/api/info' && req.method === 'GET') {
      send(res, 200, { ok: true, port: PORT, rev, dataFile: DATA_FILE, lan: lanAddresses(), hasToken: !!TOKEN, node: process.version });
      return;
    }

    // 手动备份（页面「备份」按钮）：无条件备一份，覆盖更老的那份。
    if (p === '/api/backup/run' && req.method === 'POST') {
      try {
        if (fs.existsSync(path.join(BACKUP_DIR, '.backup.lock'))) {
          send(res, 409, { error: '已经有一个备份在进行，等它跑完再点' });
          return;
        }
        const r = await runBackupNow();
        backupCheckAt = 0;   // 下次页面判断重新算一遍
        if (r.code !== 0 || !r.latest) {
          const tail = String(r.out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
          send(res, 500, {
            ok: false,
            code: r.code,
            error: r.code === 2 ? '被护栏拦下：题数或题图比上次少了 10% 以上（' + tail + '）'
              : r.code === 3 ? '已有备份在跑，本次跳过'
                : '备份失败' + (tail ? '：' + tail : '（退出码 ' + r.code + '）')
          });
          return;
        }
        const m = r.latest.manifest;
        backupInfo = {
          ...backupInfo, checkedAt: Date.now(), due: false,
          lastAt: m.createdAt, lastAtLocal: m.createdAtLocal, daysSince: 0, changed: false,
          why: '手动备份完成', startedAt: Date.now(), questions: m.questions
        };
        console.log(`[备份] 手动备份完成 → ${r.latest.slot}（${m.questions} 题 / ${(m.totalBytes / 1048576).toFixed(2)} MB）`);
        send(res, 200, { ok: true, slot: r.latest.slot, manifest: m });
      } catch (e) { send(res, 500, { error: '备份失败：' + e.message }); }
      return;
    }

    // 打开题库时前端会调一次：判断「距上次备份 ≥N 天 且 有改动」，该备就顺手备一份。
    // ?force=1 跳过 10 分钟节流（想在页面上手动触发一次时用）。
    if (p === '/api/backup/status' && req.method === 'GET') {
      try {
        const force = url.searchParams.get('force') === '1';
        send(res, 200, { ok: true, ...(await backupCheck(force)) });
      } catch (e) { send(res, 500, { error: '备份检查失败：' + e.message }); }
      return;
    }

    // 页面「停止服务」按钮：先把响应发回去，再优雅退出（数据在退出前已落盘）
    if (p === '/api/shutdown' && req.method === 'POST') {
      send(res, 200, { ok: true, message: '服务即将停止' });
      setTimeout(() => process.exit(0), 150);
      return;
    }

    if (p === '/api/state' && req.method === 'GET') {
      try { send(res, 200, await readStateJson()); }
      catch (e) { send(res, 500, { error: '读取失败：' + e.message }); }
      return;
    }

    if (p === '/api/state' && (req.method === 'PUT' || req.method === 'POST')) {
      try {
        const body = JSON.parse(await readBody(req));
        if (revConflict(body._rev, rev)) {
          send(res, 409, { error: '另一台设备已修改过，请刷新后再改', rev, state: await readState() });
          return;
        }
        const deletes = Array.isArray(body._deleteFiles) ? body._deleteFiles : [];
        delete body._rev;
        delete body.rev;
        delete body._deleteFiles;      // 内部指令，不能写进 state.json
        const st = await readStateRaw();
        const merged = Object.assign({}, st, body);
        await writeState(merged, 'api');   // 先原子落盘
        // 再删文件：此时 merged 已经是「不再引用这些图」的最新状态
        const cleaned = deletes.length ? await deleteImageFiles(deletes, merged) : { deleted: 0, skipped: 0, failed: [] };
        let textDupes = [];
        try { textDupes = changedTextDupes(st, merged); } catch { textDupes = []; }
        send(res, 200, { ok: true, rev, textDupes, ...cleaned });
      } catch (e) { send(res, 400, { error: '写入失败：' + e.message }); }
      return;
    }

    /* ---- 类目组配置轻量保存（P0）：只传一个组的一个字段，不再整库 PUT 1.7MB ----
       契约：{ _rev, gk, matchMode }；matchMode = 'and' | 'or' | null（null=清除固定，跟随全局） */
    if (p === '/api/taxonomy' && req.method === 'PATCH') {
      try {
        const body = JSON.parse(await readBody(req));
        if (revConflict(body._rev, rev)) {
          send(res, 409, { error: '另一台设备已修改过，请刷新后再改', rev, state: await readState() });
          return;
        }
        const gk = String(body.gk || '');
        const mode = body.matchMode;
        if (!gk) { send(res, 400, { error: '缺少类目组 gk' }); return; }
        if (!(mode === null || mode === 'and' || mode === 'or')) { send(res, 400, { error: 'matchMode 只能是 and / or / null' }); return; }
        // 浅拷贝（只复制 taxonomy 和这一个组对象）：省掉整库 structuredClone(~80ms)，又不会改坏缓存
        const base = await ensureStateCache();
        if (!base.taxonomy || !base.taxonomy[gk]) { send(res, 404, { error: '找不到类目组：' + gk }); return; }
        const grp = { ...base.taxonomy[gk] };
        if (mode === null) delete grp.matchMode;
        else grp.matchMode = mode;
        const st = { ...base, taxonomy: { ...base.taxonomy, [gk]: grp } };
        await writeState(st, 'taxonomy:' + gk);
        send(res, 200, { ok: true, rev });
      } catch (e) { send(res, 400, { error: '类目保存失败：' + e.message }); }
      return;
    }

    /* ---- 单题增量保存（手机 / 弱网用）：请求体只有一道题（几 KB），不走整库 PUT ----
       契约：{ _rev, id, question }；服务端校验 rev → 只替换 questions[] 里对应那一题 →
       走同一套 writeState（一次备份 / rev+1 / 广播）+ 文字查重。其余字段一律不碰。 */
    if (p.startsWith('/api/question/') && req.method === 'PATCH') {
      try {
        const qid = decodeURIComponent(p.slice('/api/question/'.length));
        const body = JSON.parse(await readBody(req));
        if (revConflict(body._rev, rev)) {
          send(res, 409, { error: '另一台设备已修改过，请刷新后再改', rev, state: await readState() });
          return;
        }
        const q = body.question;
        if (!q || typeof q !== 'object' || q.id !== qid) { send(res, 400, { error: '题号不匹配' }); return; }
        // 浅拷贝：只复制 questions 数组并替换这一题，其它题共享只读引用；省掉整库深拷贝(~80ms)
        const base = await ensureStateCache();
        const idx = (base.questions || []).findIndex((x) => x.id === qid);
        if (idx < 0) { send(res, 404, { error: '找不到这道题' }); return; }
        const oldState = base;   // 查重需要「完整旧 state」；base.questions 未被改动，可直接当旧表
        const questions = base.questions.slice();
        questions[idx] = q;
        const st = { ...base, questions };
        await writeState(st, 'patch:' + qid);
        let textDupes = [];
        try { textDupes = changedTextDupes(oldState, st); } catch { textDupes = []; }
        send(res, 200, { ok: true, rev, textDupes });
      } catch (e) { send(res, 400, { error: '单题保存失败：' + e.message }); }
      return;
    }

    /* ============ 批量操作 / 回收站（v2026-11-25）============
       与 agent/wb.mjs 共用 lib/batch.mjs 的校验 / 应用 / 日志 / 撤销。
       ★ apply 只调一次 writeState()：一份备份、rev +1、一次广播。 */
    if (p.startsWith('/api/batch/') && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const stNow = await readStateRaw();

        // preview：只读，返回影响 N / 跳过分组 / 3 条 before→after
        if (p === '/api/batch/preview') {
          const plan = batchValidate(body, stNow);
          const sample = plan.changes.slice(0, 3).map((c) => ({
            id: c.id,
            before: c.before,
            after: describeAfter(plan.op, c, stNow),
          }));
          const skipGroups = {};
          for (const s of plan.skip) skipGroups[s.reason] = (skipGroups[s.reason] || 0) + 1;
          send(res, 200, {
            ok: true, batchId: plan.batchId, op: plan.op,
            affected: plan.changes.length, skipped: plan.skip.length, skipGroups,
            sample, rev,
          });
          return;
        }

        // apply：校验 → 幂等 → 一次写盘 → 日志 → 审计
        if (p === '/api/batch/apply') {
          if (revConflict(body._rev, rev)) {
            send(res, 409, { error: '另一台设备已修改过，请刷新后再改', rev });
            return;
          }
          const prior = await batchApplied(String(body.batchId || ''), DATA_DIR);
          if (prior) {
            send(res, 200, { ok: true, idempotent: true, batchId: body.batchId, rev: prior.rev, undoable: prior.undoable });
            return;
          }
          const plan = batchValidate(body, stNow);
          const { state: next } = batchApply(stNow, plan);
          await writeState(next, 'batch:' + plan.op);          // ★ 唯一一次写盘
          await batchWriteLog(plan, { appliedRev: rev, selectedRev: body._rev || rev, purge: false }, DATA_DIR);
          await batchAudit({ batchId: plan.batchId, op: plan.op, ids: plan.ids, count: plan.changes.length, actor: plan.actor, result: 'applied' }, DATA_DIR);
          if (globalThis.__wbHealthSchedule) setTimeout(() => globalThis.__wbHealthSchedule('批量后'), 0);  // 非阻塞
          send(res, 200, {
            ok: true, batchId: plan.batchId, rev,
            affected: plan.changes.length, skipped: plan.skip.length,
            undoUntil: new Date(Date.now() + BATCH_UNDO_MS).toISOString(),
          });
          return;
        }

        // undo：24h 内、未被 purge、未撤销过；先比对日志里的 rev，防覆盖别人的改动
        if (p === '/api/batch/undo') {
          const batchId = String(body.batchId || '');
          const log = await batchReadLog(batchId, DATA_DIR);
          if (!log) { send(res, 404, { error: '找不到该批次日志' }); return; }
          const prior = await batchApplied(batchId, DATA_DIR);
          if (!prior || !prior.undoable) { send(res, 400, { error: '该批次已超过 24h 或已撤销 / 已彻底删除' }); return; }
          if (log.appliedRev !== rev) {
            send(res, 409, { error: '此后有其他改动，撤销会覆盖别人数据；请手动处理', rev, appliedRev: log.appliedRev });
            return;
          }
          const { state: next, restored } = batchUndo(stNow, log);
          await writeState(next, 'batch:undo:' + log.op);       // ★ 唯一一次写盘
          log.undone = true;
          await batchWriteLog({ ...log, batchId }, { appliedRev: rev, undone: true }, DATA_DIR);
          await batchAudit({ batchId, op: 'undo:' + log.op, ids: log.ids, count: restored.length, actor: String(body.actor || 'unknown'), result: 'undone', undoOf: batchId }, DATA_DIR);
          send(res, 200, { ok: true, batchId, rev, restored: restored.length });
          return;
        }

        send(res, 404, { error: '未知 batch 接口' });
      } catch (e) {
        send(res, 400, { error: e.message });
      }
      return;
    }

    /* 回收站：默认所有列表读路径都不含软删题，这里单独提供视图。 */
    if (p === '/api/trash' && req.method === 'GET') {
      try {
        const st = await readStateRaw();
        const rows = listTrashedFn(st).map((q) => ({
          id: q.id, title: q.title || '', deletedAt: q.deletedAt,
          deletedBy: q.deletedBy || '', deletedReason: q.deletedReason || '',
          tags: q.tags || {}, quality: q.quality, difficulty: q.difficulty,
          images: (q.images || []).length,
        })).sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
        const retention = Number((st.settings || {}).trashRetentionDays || 30);
        const oldest = rows.length ? rows[rows.length - 1].deletedAt : null;
        const expired = oldest ? rows.filter((r) => Date.now() - Date.parse(r.deletedAt) > retention * 86400000).length : 0;
        send(res, 200, { ok: true, rows, count: rows.length, retentionDays: retention, expiredHint: expired });
      } catch (e) { send(res, 500, { error: e.message }); }
      return;
    }

    if (p === '/api/trash/restore' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        if (revConflict(body._rev, rev)) { send(res, 409, { error: '数据已变，请刷新', rev }); return; }
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (!ids.length) { send(res, 400, { error: '没有要恢复的题' }); return; }
        const st = await readStateRaw();
        const byId = new Map(st.questions.map((q) => [q.id, q]));
        const changes = [];
        for (const id of ids) {
          const q = byId.get(id);
          if (!q || !q.deletedAt) continue;
          // before 留空 → batchUndo 会 delete deletedAt/By/Reason（恢复 = 清除软删标记，不是还原成"有标记"）
          changes.push({ id, op: 'trash', payload: {}, before: { id } });
        }
        if (!changes.length) { send(res, 400, { error: '这些题都不在回收站' }); return; }
        const plan = { batchId: String(body.batchId || '') || batchNewId(), op: 'trash', ids, changes, skip: [], actor: String(body.actor || 'ui') };
        const { state: next, restored } = batchUndo(st, plan);
        await writeState(next, 'trash:restore');
        await batchWriteLog(plan, { appliedRev: rev, restore: true }, DATA_DIR);
        await batchAudit({ batchId: plan.batchId, op: 'trash:restore', ids, count: restored.length, actor: plan.actor, result: 'restored' }, DATA_DIR);
        send(res, 200, { ok: true, restored: restored.length, rev });
      } catch (e) { send(res, 400, { error: e.message }); }
      return;
    }

    if (p === '/api/trash/purge' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (!ids.length) { send(res, 400, { error: '没有要删除的题' }); return; }
        if (body.confirm !== ids.length) {
          send(res, 200, { ok: true, dryRun: true, count: ids.length, needConfirm: ids.length, hint: '需输入与题数相同的数字确认' });
          return;
        }
        if (revConflict(body._rev, rev)) { send(res, 409, { error: '数据已变，请刷新', rev }); return; }
        const st = await readStateRaw();
        const byId = new Map(st.questions.map((q) => [q.id, q]));
        const targets = ids.filter((id) => byId.has(id) && byId.get(id).deletedAt);
        if (!targets.length) { send(res, 400, { error: '这些题都不在回收站' }); return; }
        const imgs = [];
        for (const id of targets) {
          for (const im of (byId.get(id).images || [])) {
            if (im && im.file) imgs.push(im.file);
            if (im && im.thumb) imgs.push(im.thumb);
          }
        }
        // 先写 state（题真的移除），再删文件 —— 与 /api/state 的契约一致
        const next = JSON.parse(JSON.stringify(st));
        next.questions = next.questions.filter((q) => !targets.includes(q.id));
        await writeState(next, 'trash:purge');
        const cleaned = imgs.length ? await deleteImageFiles(imgs, next) : { deleted: 0, skipped: 0, failed: [] };
        await batchAudit({ batchId: String(body.batchId || '') || batchNewId(), op: 'trash:purge', ids: targets, count: targets.length, actor: String(body.actor || 'ui'), result: 'purged', imagesDeleted: cleaned.deleted }, DATA_DIR);
        send(res, 200, { ok: true, purged: targets.length, rev, ...cleaned, undoable: false });
      } catch (e) { send(res, 400, { error: e.message }); }
      return;
    }

    // 只读：列出 data/images、data/thumbs 里没有被任何题目引用的历史孤儿文件
    if (p === '/api/orphans' && req.method === 'GET') {
      try { send(res, 200, { ok: true, orphans: await scanOrphanImages() }); }
      catch (e) { send(res, 500, { error: e.message }); }
      return;
    }
    // 显式清理孤儿（需 confirm=true，避免误触）
    if (p === '/api/orphans/purge' && req.method === 'POST') {
      try {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch { body = {}; }
        const list = await scanOrphanImages();
        if (body.confirm !== true) { send(res, 200, { ok: true, dryRun: true, count: list.length, orphans: list }); return; }
        const st = await readStateRaw();
        const cleaned = await deleteImageFiles(list.map((o) => o.rel), st);
        send(res, 200, { ok: true, count: list.length, ...cleaned });
      } catch (e) { send(res, 400, { error: e.message }); }
      return;
    }

    if (p === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ rev })}\n\n`);
      sseClients.add(res);
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { } }, 25000);
      req.on('close', () => { clearInterval(ka); sseClients.delete(res); });
      return;
    }

    // 「复制全文」的示意图：前端按 rect 裁好的 PNG 存成一份固定名副本。
    // Word 粘贴 CF_HTML 时需要一个它能取到的绝对地址，data: URI 在 Word 里常变红叉。
    // 文件名按「题号 + 图 id」固定 => 反复复制只覆盖同一个文件，不会堆积；不写 state.json。
    if (p === '/api/clip-image' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
        const img = parseDataImage(body.data);
        if (!img || img.ext !== 'png') { send(res, 400, { error: '只接受 PNG 裁剪图' }); return; }
        if (img.buf.length > 6 * 1024 * 1024) { send(res, 413, { error: '裁剪图超过 6MB' }); return; }
        const qid = String(body.qid || 'q').replace(/[^A-Za-z0-9_-]/g, '');
        const nm = String(body.name || 'dg1').replace(/[^A-Za-z0-9_-]/g, '');
        const base = 'clip_' + qid + '_' + nm + '.png';
        await fsp.mkdir(CLIP_DIR, { recursive: true });
        const file = path.join(CLIP_DIR, base);
        await fsp.writeFile(file, img.buf);
        send(res, 200, {
          ok: true,
          url: '/clip/' + base,
          absUrl: 'http://127.0.0.1:' + PORT + '/clip/' + base,
          file,
          bytes: img.buf.length
        });
      } catch (e) { send(res, 400, { error: '裁剪图保存失败：' + e.message }); }
      return;
    }

    // 上传一张图片。questionId 为空 => 新建一道待整理题；否则追加到该题。
    // 前端「多图合并为一题」的做法：第一张不带 id，之后每张带第一张返回的 id。
    if (p === '/api/upload' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 32 * 1024 * 1024));
        const img = parseDataImage(body.data);
        if (!img) { send(res, 400, { error: '只接受 jpg/png/webp/gif 图片' }); return; }
        if (img.buf.length > 20 * 1024 * 1024) { send(res, 413, { error: '原图超过 20MB' }); return; }
        const thumb = body.thumb ? parseDataImage(body.thumb) : null;

        const st = await readStateRaw();
        st.questions = Array.isArray(st.questions) ? st.questions : [];
        let q = null;
        if (body.questionId) {
          q = st.questions.find((x) => x.id === body.questionId);
          if (!q) { send(res, 404, { error: '找不到题目：' + body.questionId }); return; }
        } else {
          q = {
            id: nextQid(st),
            title: '',
            images: [],
            tags: {},
            difficulty: null,
            quality: null,
            source: '',
            note: '',
            status: 'inbox',
            custom: {},
            createdAt: nowISO(),
            updatedAt: nowISO()
          };
          st.questions.unshift(q);
        }

        const d = new Date();
        const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
        const name = stamp + '-' + crypto.randomBytes(2).toString('hex') + '.' + img.ext;
        const safeQ = String(q.id).replace(/[\\/:*?"<>|\r\n\t]/g, '');
        const rel = safeQ + '/' + name;
        const dir = path.join(IMG_DIR, safeQ);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(path.join(IMG_DIR, rel), img.buf);

        let thumbRel = '';
        if (thumb) {
          const tdir = path.join(THUMB_DIR, safeQ);
          await fsp.mkdir(tdir, { recursive: true });
          thumbRel = safeQ + '/' + name.replace(/\.[^.]+$/, '.jpg');
          await fsp.writeFile(path.join(THUMB_DIR, thumbRel), thumb.buf);
        }

        const entry = {
          file: rel,
          thumb: thumbRel,
          role: ['both', 'stem', 'answer', 'other'].includes(body.role) ? body.role : 'both',
          addedAt: nowISO(),
          bytes: img.buf.length,
          sha: sha256(img.buf)                              // 字节级指纹：只用于「完全同一张图」
        };
        // 答案截图归属哪一页解析（custom.analyses[].id）。题图不记；
        // 前端切页只显示本页的图，删页时本页的图一起进删除队列。
        if (entry.role === 'answer' && typeof body.page === 'string' && /^p\d{1,6}$/.test(body.page)) {
          entry.page = body.page;
        }
        q.images = Array.isArray(q.images) ? q.images : [];
        q.images.push(entry);
        q.updatedAt = nowISO();

        // 存入前先比对新图 sha：只抓「把同一张图又传了一次」，不做外观相似度判断。
        // 题干文字的查重要等转录写进来，由 PUT /api/state 的 changedTextDupes 负责。
        const before = await collectImages(st, [IMG_DIR]);
        const dupes = quickImageDupes(before.items, { qid: q.id, sha: entry.sha });

        await writeState(st, 'upload');
        send(res, 200, {
          ok: true, rev, questionId: q.id, image: entry,
          dupes: dupes.slice(0, 8).map((p) => {
            const other = st.questions.find((x) => x.id === p.b);
            const lv = levelOf(p);
            return {
              id: p.b, level: lv.key, label: lv.text, score: p.score,
              source: (other && other.source) || '', title: (other && other.title) || ''
            };
          })
        });
      } catch (e) { send(res, 400, { error: '上传失败：' + e.message }); }
      return;
    }

    /* ---------------- 查重：文字为主，图片只判字节完全相同 ---------------- */

    // 全库扫描。近似图片判重已停用（白底黑字题图误报太多），
    // 现在 = 题干 3-gram 文字相似 + sha256 完全同图。noText 是不参与文字比对的题。
    if (p === '/api/dupes/scan' && req.method === 'GET') {
      try {
        const st = await readStateRaw();
        const { items } = await collectImages(st, [IMG_DIR]);
        const imgPairs = imagePairs(items);
        const txtPairs = textPairs(st);
        const pairs = imgPairs.concat(txtPairs);
        const label = new Map(st.questions.map((q) => [q.id, q.title || q.source || '']));
        const noText = (st.questions || [])
          .filter((q) => normText(textOfQuestion(q)).length < TEXT_MIN_LEN)
          .map((q) => q.id);
        send(res, 200, {
          ok: true,
          total: (st.questions || []).length,
          images: items.length,
          withText: (st.questions || []).length - noText.length,
          noText,
          imagePairs: imgPairs.length,
          textPairs: txtPairs.length,
          pairs: pairs.slice(0, 300).map((x) => {
            const lv = levelOf(x);
            return { ...x, level: lv.key, label: lv.text, la: label.get(x.a) || '', lb: label.get(x.b) || '' };
          }),
          pairCount: pairs.length
        });
      } catch (e) { send(res, 500, { error: '扫描失败：' + e.message }); }
      return;
    }

    // 兼容旧页面：感知指纹已停用，旧的 /api/dupes/hash 请求直接成功返回、不再写盘。
    if (p === '/api/dupes/hash' && req.method === 'POST') {
      send(res, 200, { ok: true, written: 0, deprecated: true, rev });
      return;
    }

    // 复制一道题为「副本」：新题号、复制图片文件、标签 / 转录 / 解析 / 分数全继承，
    // 只把 custom.duplicatedFrom 指回原题。题干要大改时用它 —— 副本是一道独立的新题，
    // 评分 / 标签 / 复制全文 / AI 提示词都天然按「这一道题」走，不需要版本维度。
    if (p === '/api/duplicate' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const st = await readStateRaw();
        st.questions = Array.isArray(st.questions) ? st.questions : [];
        const src = st.questions.find((x) => x.id === body.id);
        if (!src) { send(res, 404, { error: '找不到题目：' + body.id }); return; }

        const nid = nextQid(st);
        const copy = JSON.parse(JSON.stringify(src));
        copy.id = nid;
        copy.status = 'inbox';
        copy.createdAt = nowISO();
        copy.updatedAt = nowISO();
        copy.custom = copy.custom || {};
        delete copy.custom.notAnchor;                  // 锚点标记不继承：副本是新题
        copy.custom.duplicatedFrom = { id: src.id, at: nowISO() };

        // 图片：连磁盘文件一起复制，并把「<原题号>/」前缀换成「<新题号>/」
        let copiedFiles = 0;
        for (const im of (copy.images || [])) {
          const rel = safeRel(im && im.file);
          if (!rel) { im.file = ''; im.thumb = ''; continue; }
          const name = rel.split('/').pop();
          const newRel = nid + '/' + name;
          try {
            await fsp.mkdir(path.join(IMG_DIR, nid), { recursive: true });
            await fsp.copyFile(path.join(IMG_DIR, rel), path.join(IMG_DIR, newRel));
            im.file = newRel;
            copiedFiles += 1;
          } catch (e) {
            im.file = ''; im.thumb = '';
            continue;
          }
          if (im.thumb) {
            const trel = safeRel(im.thumb);
            const tname = trel ? trel.split('/').pop() : '';
            if (tname) {
              const tnew = nid + '/' + tname;
              try {
                await fsp.mkdir(path.join(THUMB_DIR, nid), { recursive: true });
                await fsp.copyFile(path.join(THUMB_DIR, trel), path.join(THUMB_DIR, tnew));
                im.thumb = tnew;
                copiedFiles += 1;
              } catch (e) { im.thumb = ''; }
            } else { im.thumb = ''; }
          }
          im.addedAt = nowISO();
        }
        copy.images = (copy.images || []).filter((im) => im && im.file);

        st.questions.unshift(copy);
        await writeState(st, 'duplicate');
        send(res, 200, { ok: true, rev, questionId: nid, from: src.id, files: copiedFiles });
      } catch (e) { send(res, 400, { error: '复制失败：' + e.message }); }
      return;
    }

    send(res, 404, { error: 'no such api' });
    return;
  }

  if (p.startsWith('/images/')) { serveImageDir(req, res, p, IMG_DIR, '/images/'); return; }
  if (p.startsWith('/thumbs/')) { serveImageDir(req, res, p, THUMB_DIR, '/thumbs/'); return; }
  if (p.startsWith('/clip/')) {
    // 只放行本项目生成的固定名 PNG，避免变成任意文件读取
    if (!/^clip_[A-Za-z0-9_-]+\.png$/.test(p.slice('/clip/'.length))) { res.writeHead(400); res.end('bad clip'); return; }
    serveImageDir(req, res, p, CLIP_DIR, '/clip/'); return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  serveStatic(req, res, url);
});

await ensureData();

/* ---- 数据健康检查接入（浅检，结果写 data/_health.json，不入 state.json）----
   启动时一次 / 每日一次 / 批量写库后一次。失败只记日志，绝不阻断服务。 */
let healthRunning = false;
async function healthSchedule(reason) {
  if (healthRunning) return null;
  healthRunning = true;
  try {
    const r = await healthRunAndSave(ROOT, { deep: false });
    console.log(`  [health:${reason}] ${r.ms}ms · error ${r.errors} / warn ${r.warns} → data/_health.json`);
    return r;
  } catch (e) {
    console.log(`  [health:${reason}] 失败：${e.message}`);
    return null;
  } finally { healthRunning = false; }
}
healthSchedule('启动');
setInterval(() => healthSchedule('每日'), 24 * 60 * 60 * 1000).unref?.();
globalThis.__wbHealthSchedule = healthSchedule;   // batch 钩子用（避免大改路由结构）

// 开机也判一次：直接用命令行 / 双击启动、没开页面时也能补上该备的那一份
backupCheck().catch(() => { });

let watchTimer = null;
try {
  fs.watch(DATA_DIR, (evt, filename) => {
    if (filename !== 'state.json') return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      if (Date.now() - lastPutAt < 250) return;
      rev += 1;
      broadcast('file');
      console.log(`[${new Date().toLocaleTimeString()}] 检测到 state.json 被外部修改，rev=${rev}`);
    }, 150);
  });
} catch (e) {
  console.warn('文件监听启动失败（不影响使用）:', e.message);
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('');
    console.error(`  题库已经在运行了，不用再开第二个（端口 ${PORT} 被占用）。`);
    console.error(`  正在打开 http://127.0.0.1:${PORT} ...`);
    console.error('');
    console.error(`  浏览器没反应就手动打开上面的地址。`);
    console.error(`  要换端口：set WB_PORT=8789 然后 node server.mjs`);
    console.error('');
    openBrowser();
    setTimeout(() => process.exit(0), 400);
  } else {
    console.error('服务启动失败：', e.message);
    setTimeout(() => process.exit(1), 1200);
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  物理题库 已启动');
  console.log('  ─────────────────────────────────────');
  console.log(`  本机访问    http://127.0.0.1:${PORT}`);
  for (const a of lanAddresses()) console.log(`  局域网访问  http://${a.address}:${PORT}   (${a.iface})`);
  console.log(`  数据文件    ${DATA_FILE}`);
  console.log(`  图片目录    ${IMG_DIR}`);
  if (TOKEN) console.log('  访问口令    已启用（URL 加 ?token=... 或请求头 X-WB-Token）');
  console.log('  ─────────────────────────────────────');
  console.log('  这个窗口别关，关掉服务就停了。按 Ctrl+C 停止。');
  console.log('');

  // 双击 start.bat 启动时自动打开浏览器；不想自动开就设 WB_NO_OPEN=1
  openBrowser();
});
