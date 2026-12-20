/* 物理题库 · 前端逻辑
   说明：标签分组、评分轴都从 data/state.json 读，页面不硬编码「三组」「两条轴」。
   以后加一组类目或第三条评分轴，只改数据即可自动出现在筛选栏、详情侧栏和排序里。 */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const TOKEN = new URLSearchParams(location.search).get('token') || '';
const QS = TOKEN ? '?token=' + encodeURIComponent(TOKEN) : '';
const CLIENT_ID = 'c_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);   // 本标签页标识：忽略自己触发的 SSE 回声

/* ---------------- 试题篮（组卷车） ----------------
   有序的题号数组，存 localStorage，刷新不丢；编号 = 数组下标+1，也是导出 Word 的题号顺序。 */
let cart = [];
try {
  const saved = JSON.parse(localStorage.getItem('wb_cart_v1') || '[]');
  if (Array.isArray(saved)) cart = saved.filter((x) => typeof x === 'string');
} catch { cart = []; }
function saveCart() { try { localStorage.setItem('wb_cart_v1', JSON.stringify(cart)); } catch { } }
function cartHas(id) { return cart.includes(id); }
function qById(id) { return ((S && S.questions) || []).find((x) => x.id === id) || null; }
function pruneCart() {
  if (!S || !Array.isArray(S.questions)) return false;
  const alive = new Set(activeQuestions().map((x) => x.id));
  const before = cart.length;
  cart = cart.filter((id) => alive.has(id));
  if (cart.length !== before) { saveCart(); return true; }
  return false;
}

/* 回收站（软删）：题始终留在 questions[]，只看 deletedAt 判定。
   ★ 所有「正常读路径」必须走 activeQuestions()，别直接遍历 S.questions。 */
const isTrashed = (q) => !!(q && q.deletedAt);
const activeQuestions = () => (S && S.questions ? S.questions.filter((q) => !isTrashed(q)) : []);
const trashedQuestions = () => (S && S.questions ? S.questions.filter(isTrashed) : []);

/* 知识点树辅助 */
const topicById = (id) => (((S && S.taxonomy && S.taxonomy.topics) || {}).terms || []).find((t) => t.id === id) || null;
const chapterById = (id) => (((S && S.taxonomy && S.taxonomy.chapters) || {}).terms || []).find((c) => c.id === id) || null;
const allSections = () => (((S && S.taxonomy && S.taxonomy.sections) || {}).terms || []);
const sectionById = (id) => allSections().find((s) => s.id === id) || null;
const sectionsOfChapter = (cid) => allSections().filter((s) => s.parent === cid).sort((a, b) => (a.order || 0) - (b.order || 0));
const topicsOfSection = (sid) => (((S && S.taxonomy && S.taxonomy.topics) || {}).terms || []).filter((t) => t.parent === sid).sort((a, b) => (a.order || 0) - (b.order || 0));
/* 章下所有考点（经节）：用于兼容旧调用 */
const topicsOfChapter = (cid) => sectionsOfChapter(cid).flatMap((s) => topicsOfSection(s.id));
/* 递归：一个章 id → 其下所有考点 id */
const topicIdsOfChapter = (cid) => new Set(topicsOfChapter(cid).map((t) => t.id));
const BOOK_LABEL = { b1: '必修一', b2: '必修二', b3: '必修三', x1: '选必一', x2: '选必二', x3: '选必三' };
/* 侧栏册级已单独分组显示，章节名里的「必修X / 选必X」前缀冗余 → 只去掉显示，不改数据 */
const shortChapterName = (name) => String(name || '').replace(/^(必修[一二三]|选必[一二三]|选择性必修[一二三])\s*/, '');

/* ---------- 批量选择状态 ---------- */
const selected = new Set();
let batchMode = false;      // 只有点了「批量选择」才显示卡片勾选框
let cartMode = false;       // 只有点了「加入试题」才显示卡片上的「＋ 加入」按钮
let batchDraft = null;      // 最近一次预览的 spec（含 batchId），提交时用
let drawerMode = '';        // 'batch' | 'trash'

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}
function headers() {
  return { 'Content-Type': 'application/json', 'X-WB-Client': CLIENT_ID, ...(TOKEN ? { 'X-WB-Token': TOKEN } : {}) };
}
async function api(path, opts) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(path + (TOKEN ? sep + 'token=' + encodeURIComponent(TOKEN) : ''), { headers: headers(), ...(opts || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

let S = null;
let rev = 0;
let currentId = null;
let dirty = false;
let pendingRefresh = false;
const SAVE_TIMEOUT_MS = 8000;       // 手机隧道网络下保存超时（避免按钮永久卡住）
const unsavedIds = new Set();        // 有未保存改动的题 id（切题/关闭后仍留着，重开时恢复提示）
let lastSaveAt = 0;
let activeImage = 0;
let zoom = 1;
let pendingFiles = [];
let pendingImageDeletes = [];   // 已从题目移除、等保存成功后才删的服务器图片副本
let uploading = false;          // 上传期间暂停 SSE 自动刷新，避免中途拉到旧状态
const openGroups = new Set();
const filters = {
  q: '', tags: {}, range: {}, sort: 'newest', archived: false, stale: false, rate: '', analysis: '',
  tagMode: 'exact',       // exact = 组内同时满足 / broad = 组内满足任一（旧行为）
  allowFuzzy: true,       // 精确关键词 0 命中时，是否允许本次改用「相近」兜底
  includeChildren: true,  // 勾父章时带出全部子考点题（知识点树）
  forceOr: new Set()      // 知识点树跳转时临时强制 OR 的组（册级多章必须 OR）
};
let lastFuzzy = false;    // 上一次筛选是否动用了容错匹配（用来给用户一条可见提示）
let gfSaveChain = Promise.resolve();  // 徽标切换的保存串行链：连点也让后一次用上前一次返回的 rev
let lastGridSig = '';                 // 上次网格渲染的题号序列；只改筛选条件时用来跳过无意义重排

/* ---------------- 数据 ---------------- */
async function loadState() {
  const st = await api('/api/state');
  S = st;
  rev = st.rev || 0;
  renderAll();
}
async function saveState(silent, opts = {}) {
  commitTextEdit();   // 正在编辑的文字先落进 S，再打包发送（等价于自动「完成」）
  // 从「发起 PUT」起就屏蔽自己写盘触发的 SSE 广播：写盘→广播可能早于 fetch 返回，
  // 若等成功后再设，SSE 会 loadState()→renderAll() 把详情整个重画一遍（曾导致示意图位置被重算）。
  lastSaveAt = Date.now();
  // ★ 单题增量保存：只改一道题时走 PATCH，请求体几 KB（整库 PUT 有 1.18MB，手机隧道下易超时）。
  //   taxonomy / 删除 / 批量等改动不传 qid，仍走整库 PUT。
  const qid = opts.qid || null;
  const patch = qid ? (S.questions || []).find((x) => x.id === qid) : null;
  const usePatch = !!(patch && !pendingImageDeletes.length);
  const body = usePatch
    ? { _rev: rev, id: qid, question: patch }
    : Object.assign({}, S, { _rev: rev });
  if (!usePatch && pendingImageDeletes.length) body._deleteFiles = pendingImageDeletes.slice();
  const url = usePatch ? '/api/question/' + encodeURIComponent(qid) + QS : '/api/state' + QS;
  const method = usePatch ? 'PATCH' : 'PUT';
  // ★ 手机 / 隧道网络下请求可能长时间挂起（曾导致「关闭 / 切题」按钮点了没反应）。
  //   给保存请求加超时；超时或网络错误只提示，不清 dirty、不丢内存里的改动。
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SAVE_TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, { method, headers: headers(), body: JSON.stringify(body), signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    toast('网络不稳定，这次没保存上；改动还在本机，请稍后重试保存', 5000);
    return false;
  }
  clearTimeout(timer);
  const j = await r.json().catch(() => ({}));
  if (r.status === 409) {
    S = j.state || S; rev = j.rev || rev;
    dirty = false; renderAll();
    pendingImageDeletes = [];   // 这次改动没保存成功，图仍被引用，绝不能删文件
    toast('另一台设备刚改过数据，已刷新；你这次改动没有保存，请重做', 5000);
    return false;
  }
  if (!r.ok) { toast('保存失败：' + (j.error || r.status), 5000); return false; }
  rev = j.rev || rev;
  lastSaveAt = Date.now();
  dirty = false;
  if (currentId) unsavedIds.delete(currentId);
  pendingImageDeletes = [];
  $('#dDirty').classList.add('hidden');
  if (!silent) toast('已保存');
  if (j.deleted) console.log(`[清理] 已删除 ${j.deleted} 个服务器图片副本`);
  if (j.failed && j.failed.length) toast(`有 ${j.failed.length} 个图片副本删除失败`, 5000);
  if (j.textDupes && j.textDupes.length) {
    // 题干刚改过 / 刚写进转录，服务端比出一个高度相似的 —— 不同截图、同一道题就是靠这一层抓的
    renderDupModal(j.textDupes, '这道题的题干和库里另一道几乎一样',
      '图片可能完全不同（换了截图或排版），但文字几乎一致。确认是不是同一道题录了两遍。');
  }
  // 还有别的题留着未保存改动时不能整库刷新，否则会把内存改动冲掉
  if (pendingRefresh && !unsavedIds.size) { pendingRefresh = false; await loadState(); }
  return true;
}
/* 类目组配置轻量保存：PATCH /api/taxonomy 只发 {gk, matchMode} 几十字节，
   不再走整库 PUT（1.7MB，随题量线性增长）。语义与 saveState 一致：成功更新 rev，409 时刷新整库。 */
async function saveTaxonomyMode(gk, mode) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SAVE_TIMEOUT_MS);
  lastSaveAt = Date.now();
  let r;
  try {
    r = await fetch('/api/taxonomy' + QS, {
      method: 'PATCH', headers: headers(), signal: ctrl.signal,
      body: JSON.stringify({ _rev: rev, gk, matchMode: mode }),
    });
  } catch (e) {
    clearTimeout(timer);
    toast('网络不稳定，这次没保存上；改动还在本机，请稍后重试保存', 5000);
    return false;
  }
  clearTimeout(timer);
  const j = await r.json().catch(() => ({}));
  if (r.status === 409) {
    S = j.state || S; rev = j.rev || rev;
    dirty = false; renderAll();
    toast('另一台设备刚改过数据，已刷新；你这次改动没有保存，请重做', 5000);
    return false;
  }
  if (!r.ok) { toast('保存失败：' + (j.error || r.status), 5000); return false; }
  rev = j.rev || rev;
  lastSaveAt = Date.now();
  return true;
}
function connectSSE() {
  const es = new EventSource('/api/events' + (QS ? QS + '&' : '?') + 'cid=' + encodeURIComponent(CLIENT_ID));
  es.addEventListener('change', (ev) => {
    let msg = {};
    try { msg = JSON.parse((ev && ev.data) || '{}'); } catch { }
    if (msg.cid && msg.cid === CLIENT_ID) return;   // 自己这次保存触发的回声（按标签页 id 精确识别，不靠时间猜）
    if (uploading) return;                      // 上传中别中途刷新，避免拉到半截状态
    if (Date.now() - lastSaveAt < 1500) return; // 旧版/无 cid 的请求兜底：自己刚保存过
    if (dirty || unsavedIds.size) { pendingRefresh = true; return; } // 有未保存改动（含已关闭的题），别用服务端数据覆盖内存改动
    loadState().catch(() => {});
  });
}
function curQ() { return (S.questions || []).find((x) => x.id === currentId); }
function groupKeys() { return Object.keys(S.taxonomy || {}); }
function group(gk) { return (S.taxonomy || {})[gk] || { label: gk, terms: [] }; }
function termName(gk, id) {
  const t = (group(gk).terms || []).find((x) => x.id === id);
  return t ? t.name : '';
}
function tagNames(q) {
  const out = [];
  for (const gk of groupKeys()) {
    const terms = group(gk).terms || [];
    for (const id of (q.tags || {})[gk] || []) {
      const t = terms.find((x) => x.id === id);
      if (!t) continue;
      out.push(t.name);
      // 别名：被并入的同义词（如「vt图」「板块模型」），让搜索仍能命中
      if (Array.isArray(t.aliases)) for (const a of t.aliases) if (a && a !== t.name) out.push(a);
    }
  }
  return out;
}
function searchText(q) {
  let extra = '';
  try { for (const v of Object.values(q.custom || {})) if (typeof v === 'string') extra += ' ' + v; } catch { }
  const tr = transcriptOf(q);
  if (tr) extra += ' ' + transcriptPlainText(tr);
  // NFKC：全角数字 / 字母 / 标点转半角，再统一小写；搜「２０２４」也能命中「2024」
  return [q.id, q.title, q.source, q.note, extra, tagNames(q).join(' ')].join(' ')
    .normalize('NFKC').toLowerCase();
}

/* ---------------- 关键词搜索 ----------------
   多词用空格拆开、要求全部命中；全精确没结果时才退到「相近匹配」。
   容错 ≠ 放宽筛选：只要有一道题精确命中，就不会触发容错，结果不会莫名其妙变多。 */
function searchTerms(kw) {
  return String(kw || '').normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean);
}
/* 带上限的编辑距离（超过 cutoff 就提前返回，省掉大量无意义计算） */
function editDistance(a, b, cutoff) {
  const n = a.length, m = b.length;
  if (Math.abs(n - m) > cutoff) return cutoff + 1;
  let prev = new Uint16Array(m + 1), cur = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > cutoff) return cutoff + 1;
    const t = prev; prev = cur; cur = t;
  }
  return prev[m];
}
/* 一个词在全文里能否「近似」命中：拿长度 n±tol 的滑动窗口比编辑距离。
   中文错字一般是 1 个字，所以 tol=1；≥6 字符的纯英文词放宽到 2。
   2 字词不做容错（「动能」和「功能」只差一字，放开会成一堆噪音）。 */
const FUZZY_MAX_TEXT = 4000;
function fuzzyHit(text, term) {
  if (text.includes(term)) return true;
  const n = term.length;
  if (n < 3 || n > 20) return false;
  const tol = /^[\x00-\x7f]+$/.test(term) && n >= 6 ? 2 : 1;
  const body = text.length > FUZZY_MAX_TEXT ? text.slice(0, FUZZY_MAX_TEXT) : text;
  for (let w = Math.max(1, n - tol); w <= n + tol; w++) {
    for (let i = 0; i + w <= body.length; i++) {
      if (editDistance(term, body.slice(i, i + w), tol) <= tol) return true;
    }
  }
  return false;
}
/* 每组实际生效的匹配方式：组里写死 and/or 就听它的，否则跟随全局开关。
   互斥组（如「题型」，每题只挂一个标签）在管理类目里设成 or，避免勾两个必然 0 题。 */
function tagMatchMode(gk) {
  if (filters.forceOr && filters.forceOr.has(gk)) return 'or';   // 知识点树册级跳转
  const m = group(gk).matchMode;
  if (m === 'and' || m === 'or') return m;
  return filters.tagMode === 'broad' ? 'or' : 'and';
}
function scoreVal(q, k) { return typeof q[k] === 'number' ? q[k] : null; }
function fmtScore(k, v) {
  if (v === null) return '未评';
  const cfg = (S.scoring || {})[k] || {};
  const digits = Number(cfg.step) >= 1 ? 0 : (Number(cfg.step) === 0.5 ? 1 : 1);
  return Number(v).toFixed(digits) + ' ' + (cfg.unit || '');
}
/* 难度用五格星显示。Unicode 没有通用「半星」字符，且 ★/☆ 在字体里宽度不同，
   所以改成「每格固定 14px 的灰 ☆ 打底 + 金色 ★ 按宽度裁切覆盖」：
   full=100% / half=50% / empty=不覆盖。格宽与间隔完全由 CSS 决定，不再受字体影响。 */
function starHTML(v) {
  const n = typeof v === 'number' ? v : 0;
  const full = Math.floor(n);
  const half = Math.abs(n - full - 0.5) < 1e-6;
  let out = '';
  for (let i = 1; i <= 5; i++) {
    const w = i <= full ? 100 : (half && i === full + 1 ? 50 : 0);
    out += `<span class="st"><span class="base">☆</span>${w ? `<span class="fill" style="width:${w}%">★</span>` : ''}</span>`;
  }
  return `<span class="stars" title="${esc(n)}★">${out}</span>`;
}

/* ---------------- 筛选 ---------------- */
function visibleQuestions() {
  let arr = activeQuestions().filter((x) => filters.archived ? true : x.status !== 'archived');
  if (filters.stale) arr = arr.filter((x) => staleInfo(x) || analysisStale(x));
  // 评分状态：质量分 / 难度星 两轴独立，按"都评了 / 只评一轴 / 都没评"分四类
  if (filters.rate) {
    arr = arr.filter((x) => {
      const hasQ = typeof x.quality === 'number';
      const hasD = typeof x.difficulty === 'number';
      if (filters.rate === 'both') return hasQ && hasD;
      if (filters.rate === 'qualityOnly') return hasQ && !hasD;
      if (filters.rate === 'difficultyOnly') return !hasQ && hasD;
      if (filters.rate === 'none') return !hasQ && !hasD;
      return true;
    });
  }
  // 解析状态：任意一页有文字即视为「有解析」
  if (filters.analysis) {
    arr = arr.filter((x) => {
      const has = hasAnyAnalysis(x);
      return filters.analysis === 'has' ? has : !has;
    });
  }
  // 关键词：空格拆成多个词，要求全部命中；精确没结果时才用容错兜底
  const terms = searchTerms(filters.q);
  lastFuzzy = false;
  if (terms.length) {
    const exact = arr.filter((x) => {
      const t = searchText(x);
      return terms.every((w) => t.includes(w));
    });
    if (exact.length || !filters.allowFuzzy) {
      arr = exact;
    } else {
      arr = arr.filter((x) => {
        const t = searchText(x);
        return terms.every((w) => fuzzyHit(t, w));
      });
      lastFuzzy = arr.length > 0;
    }
  }
  // 标签：跨组本来就逐组过滤（= AND）；组内按「每组可单独绑定 + 全局开关」决定 AND / OR
  for (const [gk, ids] of Object.entries(filters.tags)) {
    if (!ids || !ids.length) continue;
    const andMode = tagMatchMode(gk) === 'and';
    arr = arr.filter((x) => {
      const has = new Set((x.tags || {})[gk] || []);
      const hit = (id) => {
        if (has.has(id)) return true;
        // 知识点树四层：勾父章 + includeChildren → 章下所有节 → 节下所有考点，打了这些考点标签的算命中
        if (gk === 'chapters' && filters.includeChildren) {
          const kids = topicIdsOfChapter(id);
          return ((x.tags || {}).topics || []).some((t) => kids.has(t));
        }
        // 勾节也支持（若将来筛选栏加节组）：节 → 考点
        if (gk === 'sections' && filters.includeChildren) {
          const kids = new Set(topicsOfSection(id).map((t) => t.id));
          return ((x.tags || {}).topics || []).some((t) => kids.has(t));
        }
        return false;
      };
      return andMode ? ids.every(hit) : ids.some(hit);
    });
  }
  /* 分数区间筛选：两端都可留空；只填一端就当「≥」或「≤」；填反了自动按 min/max 纠正 */
  for (const [k, r] of Object.entries(filters.range)) {
    if (!r) continue;
    const a = r.lo === '' || r.lo == null ? null : Number(r.lo);
    const b = r.hi === '' || r.hi == null ? null : Number(r.hi);
    if (a === null && b === null) continue;
    const lo = a !== null && b !== null ? Math.min(a, b) : a;
    const hi = a !== null && b !== null ? Math.max(a, b) : b;
    arr = arr.filter((x) => {
      const n = scoreVal(x, k);
      if (n === null) return false;
      if (lo !== null && n < lo) return false;
      if (hi !== null && n > hi) return false;
      return true;
    });
  }
  const cmpNullLast = (a, b, key, dir) => {
    const av = scoreVal(a, key), bv = scoreVal(b, key);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return dir === 'desc' ? bv - av : av - bv;
  };
  const byTime = (a, b, dir) => (dir === 'desc' ? -1 : 1) * String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  const s = filters.sort;
  // ★ 题号优先：搜纯数字（如 016）时，题号最后三位匹配的题排最前，
  //   避免「2016 年」这类正文命中把目标题挤下去。只在有关键词且含纯数字词时生效。
  const numTerm = searchTerms(filters.q).find((w) => /^\d{2,4}$/.test(w));
  if (numTerm) {
    // 题号末段（q_20261128_016 → '016'）
    const tail = (q) => String(q.id || '').split('_').pop() || '';
    const rank = (q) => {
      const t = tail(q);
      if (t === numTerm) return 0;                 // 末三位精确等于搜索词 → 最优先
      if (t.endsWith(numTerm)) return 1;           // 末三位以搜索词结尾（如搜16命中016）
      if (t.includes(numTerm)) return 2;           // 末段包含搜索词
      return 3;                                    // 其它（如正文里的 2016）
    };
    arr.sort((a, b) => (rank(a) - rank(b)) || byTime(a, b, 'desc'));
    return arr;
  }
  if (s === 'newest') arr.sort((a, b) => byTime(a, b, 'desc'));
  else if (s === 'oldest') arr.sort((a, b) => byTime(a, b, 'asc'));
  else {
    const m = s.match(/^(.+)-(asc|desc)$/);
    if (m) arr.sort((a, b) => cmpNullLast(a, b, m[1], m[2]));
  }
  return arr;
}

function renderScoreFilters() {
  const box = $('#scoreFilters');
  box.innerHTML = Object.entries(S.scoring || {}).map(([k, c]) => {
    const r = filters.range[k] || {};
    const attrs = (ph) => `type="number" min="${c.min ?? 0}" max="${c.max ?? 5}" step="${c.step ?? 1}" placeholder="${ph}"`;
    return `<label class="mini">${esc(c.label || k)}
      <input ${attrs('最低')} data-lo="${esc(k)}" value="${esc(r.lo ?? '')}">
      <span class="range-sep">~</span>
      <input ${attrs('最高')} data-hi="${esc(k)}" value="${esc(r.hi ?? '')}">
    </label>`;
  }).join('');
  $$('[data-lo],[data-hi]').forEach((el) => el.addEventListener('input', () => {
    const k = el.dataset.lo || el.dataset.hi;
    const r = filters.range[k] || (filters.range[k] = { lo: '', hi: '' });
    if (el.dataset.lo) r.lo = el.value; else r.hi = el.value;
    renderGrid(); renderActiveFilters();
  }));
  /* 两端都填且填反时，失焦后把上下限对调回来（输入过程中不动它，免得打断输入） */
  $$('[data-lo],[data-hi]').forEach((el) => el.addEventListener('blur', () => {
    const k = el.dataset.lo || el.dataset.hi;
    const r = filters.range[k];
    if (!r || r.lo === '' || r.hi === '' || r.lo == null || r.hi == null) return;
    if (Number(r.lo) > Number(r.hi)) {
      const t = r.lo; r.lo = r.hi; r.hi = t;
      renderScoreFilters(); renderGrid(); renderActiveFilters();
    }
  }));

  const sel = $('#sort');
  const old = filters.sort;
  const opts = [['newest', '最新入库'], ['oldest', '最早入库']];
  for (const [k, c] of Object.entries(S.scoring || {})) {
    opts.push([k + '-desc', `${c.label || k}递减`], [k + '-asc', `${c.label || k}递增`]);
  }
  sel.innerHTML = opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  filters.sort = opts.some(([v]) => v === old) ? old : 'newest';
  sel.value = filters.sort;
}

function renderGroupFilters() {
  const box = $('#groupFilters');
  box.innerHTML = groupKeys().map((gk) => {
  const g = group(gk);
  const active = (filters.tags[gk] || []).length;
  const mode = tagMatchMode(gk);
  const locked = g.matchMode === 'and' || g.matchMode === 'or';
  const modeLabel = mode === 'and' ? '同时满足' : '满足任一';   // 仅用于 hover 说明
  const nextLabel = mode === 'and' ? '并集 ∪（满足任一）' : '交集 ∩（同时满足）';   // 点徽标后切换到的模式
  // 手绘维恩图（统一深蓝）：交集=虚线双环 + 透镜形实心（深色填充、实线轮廓）；
  // 并集=两个圆深色填充、实线轮廓。锁定与否只靠外层方框颜色区分，不再用图钉。
  const modeIcon = mode === 'and'
    ? '<svg viewBox="0 0 24 24" class="mf-svg" aria-hidden="true"><circle cx="9" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.4 2" opacity=".5"/><circle cx="15" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.4 2" opacity=".5"/><path d="M12 5.7 A7 7 0 0 0 12 18.3 A7 7 0 0 0 12 5.7 Z" fill="currentColor" fill-opacity=".75" stroke="currentColor" stroke-width="1.5"/></svg>'
    : '<svg viewBox="0 0 24 24" class="mf-svg" aria-hidden="true"><circle cx="9" cy="12" r="7" fill="currentColor" fill-opacity=".45" stroke="currentColor" stroke-width="1.5"/><circle cx="15" cy="12" r="7" fill="currentColor" fill-opacity=".45" stroke="currentColor" stroke-width="1.5"/></svg>';
  const usage = {};
  for (const q of activeQuestions()) for (const id of (q.tags || {})[gk] || []) usage[id] = (usage[id] || 0) + 1;
  const selected = filters.tags[gk] || [];
  // 精确模式下：勾了 N 个之后，每个候选词条旁边显示「再加它会剩几题」，
  // 免得一路勾下去突然 0 题还不知道是哪个把结果杀掉的。
  const comboCount = (id) => {
    if (mode !== 'and' || !selected.length || selected.includes(id)) return null;
    const need = selected.concat(id);
    return (S.questions || []).filter((q) => {
      const has = new Set((q.tags || {})[gk] || []);
      return need.every((x) => has.has(x));
    }).length;
  };
  const terms = (g.terms || []).map((t) => {
    const c = comboCount(t.id);
    const combo = c === null ? ''
      : `<span class="combo ${c === 0 ? 'zero' : ''}" title="在已选的 ${selected.length} 个标签基础上再加这个，还剩 ${c} 题">+此 → ${c}</span>`;
    return `
      <label><input type="checkbox" data-gk="${esc(gk)}" data-tid="${esc(t.id)}" ${selected.includes(t.id) ? 'checked' : ''}>
        <span>${esc(t.name)}</span><span class="count">${usage[t.id] || 0}${combo}</span></label>`;
  }).join('');
  return `<details class="group-filter ${active ? 'has-active' : ''}" data-gk="${esc(gk)}" ${openGroups.has(gk) ? 'open' : ''}>
      <summary title="点组名展开勾选词条；点后面的图标切换交集/并集">${esc(g.label || gk)}<button type="button" class="gf-mode ${mode}${locked ? ' locked' : ''}" data-mode-toggle="${esc(gk)}" title="当前：${modeLabel}。点一下切换为${nextLabel}">${modeIcon}</button>${active ? ` · ${active}` : ''} ▾</summary>
      <div class="group-panel">${terms || '<p class="hint">这一组还没有词条，去「管理类目」加</p>'}</div>
    </details>`;
  }).join('');

  $$('.group-filter').forEach((d) => {
    const gk = d.dataset.gk;
    d.addEventListener('toggle', () => { if (d.open) openGroups.add(gk); else openGroups.delete(gk); });
  });
  $$('.group-panel input[type=checkbox]').forEach((cb) => cb.addEventListener('change', () => {
    const gk = cb.dataset.gk, id = cb.dataset.tid;
    const list = new Set(filters.tags[gk] || []);
    if (cb.checked) list.add(id); else list.delete(id);
    filters.tags[gk] = Array.from(list);
    renderGroupFilters(); renderGridIfChanged(); renderActiveFilters();
  }));
  // 点徽标直接切换该组的交集/并集：写死组级 matchMode（橙框 = 本组单独固定），即时重绘后异步保存
  $$('[data-mode-toggle]').forEach((btn) => {
    const stop = (e) => e.stopPropagation();
    btn.addEventListener('mousedown', stop);
    btn.addEventListener('pointerdown', stop);
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const gk = btn.dataset.modeToggle;
      const next = tagMatchMode(gk) === 'and' ? 'or' : 'and';
      S.taxonomy[gk] = S.taxonomy[gk] || { label: gk, terms: [] };
      S.taxonomy[gk].matchMode = next;
      if (filters.forceOr) filters.forceOr.delete(gk);   // 清掉树跳转的临时强制，让固定模式立即生效
      // 只先重绘筛选栏（几个毫秒），徽标和 toast 立刻翻面
      renderGroupFilters();
      toast(`「${group(gk).label || gk}」已切到${next === 'and' ? '交集 ∩（同时满足）' : '并集 ∪（满足任一）'}（本组单独固定）`);
      // 交集/并集只在本组勾了 ≥2 个词条时才改变命中结果；0 或 1 个词条两种模式完全等价，不必重排 700+ 张卡片
      const needRegrid = (filters.tags[gk] || []).length >= 2;
      if (needRegrid) {
        // 先等这一帧把徽标画出来（rAF 之后），再在下一个宏任务里重建卡片
        requestAnimationFrame(() => setTimeout(() => { renderGridIfChanged(); renderActiveFilters(); }, 0));
      }
      // 串行保存：连点时后一次等前一次拿到新 rev 再发，避免撞 409；走轻量接口只发这一个字段
      gfSaveChain = gfSaveChain.then(() => saveTaxonomyMode(gk, next)).then((ok) => {
        if (ok === false) toast('已切换，但保存失败，请重试');
      }).catch(() => toast('已切换，但保存失败，请重试'));
    });
  });
}

function renderActiveFilters() {
  const chips = [];
  for (const [gk, ids] of Object.entries(filters.tags)) {
    for (const id of ids) chips.push(`<span class="chip">${esc(group(gk).label || gk)}：${esc(termName(gk, id))}<b data-un="${esc(gk)}|${esc(id)}">×</b></span>`);
  }
  for (const [k, r] of Object.entries(filters.range)) {
    if (!r) continue;
    const a = r.lo === '' || r.lo == null ? null : Number(r.lo);
    const b = r.hi === '' || r.hi == null ? null : Number(r.hi);
    if (a === null && b === null) continue;
    const label = esc((S.scoring[k] || {}).label || k);
    const txt = a !== null && b !== null ? `${Math.min(a, b)} ~ ${Math.max(a, b)}`
      : (a !== null ? `≥ ${a}` : `≤ ${b}`);
    chips.push(`<span class="chip">${label} ${esc(txt)}<b data-unrange="${esc(k)}">×</b></span>`);
  }
  if (filters.q) chips.push(`<span class="chip soft">关键词：${esc(filters.q)}<b data-unq="1">×</b></span>`);
  if (lastFuzzy) chips.push(`<span class="chip fuzzy" title="精确匹配 0 命中，已自动放宽为允许 1 个错字；点 × 只看精确结果">≈ 相近结果<b data-unfuzzy="1">×</b></span>`);
  $('#activeFilters').innerHTML = chips.join('');
  $$('[data-un]').forEach((b) => b.onclick = () => {
    const [gk, id] = b.dataset.un.split('|');
    filters.tags[gk] = (filters.tags[gk] || []).filter((x) => x !== id);
    renderGroupFilters(); renderGrid(); renderActiveFilters();
  });
  $$('[data-unrange]').forEach((b) => b.onclick = () => {
    delete filters.range[b.dataset.unrange];
    renderScoreFilters(); renderGrid(); renderActiveFilters();
  });
  $$('[data-unq]').forEach((b) => b.onclick = () => { filters.q = ''; $('#q').value = ''; $('#btnClearQ').classList.add('hidden'); filters.allowFuzzy = true; renderGrid(); renderActiveFilters(); });
  $$('[data-unfuzzy]').forEach((b) => b.onclick = () => { filters.allowFuzzy = false; renderGrid(); renderActiveFilters(); });
}

function renderStats() {
  const trashed = trashedQuestions().length;
  const all = activeQuestions();
  const inbox = all.filter((q) => q.status === 'inbox').length;
  const scored = all.filter((q) => typeof q.quality === 'number').length;
  const withAnalysis = all.filter(hasAnyAnalysis).length;
  const groups = groupKeys().map((gk) => `${group(gk).label || gk} ${(group(gk).terms || []).length}`).join(' · ');
  const stale = all.filter((q) => staleInfo(q) || analysisStale(q)).length;
  const r = rubricInfo();
  // 顶栏只留精简版（题数 + 标准版本）；全量统计移到「说明」弹窗，避免长串挤压顶栏
  $('#statLine').textContent = `${all.length} 题 · 标准 ${r.version}/${r.anchorSet}`;
  const full = $('#helpStats');
  if (full) full.textContent = `${all.length} 题 · 待整理 ${inbox} · 已评质量 ${scored} · 有解析 ${withAnalysis} · 标准 ${r.version}/${r.anchorSet}`
    + (stale ? ` · 待核对 ${stale}` : '')
    + (trashed ? ` · 回收站 ${trashed}` : '')
    + ` · ${groups}`;
  const cnt = $('#staleCount');
  if (cnt) cnt.textContent = stale ? `(${stale})` : '';
}

/* 卡片上显示的「名字」，按优先级现算，不落库：
   自己填的标题 > 来源 > 题干首句片段 > 未命名。
   这样不用给每道题手工取名，也不会满屏「未命名题目」。 */
function autoName(q) {
  const c = q.custom || {};
  const blocks = (c.transcript && Array.isArray(c.transcript.blocks)) ? c.transcript.blocks : [];
  let t = '';
  for (const b of blocks) if (b && typeof b.text === 'string') t += ' ' + b.text;
  t = t.replace(/\s+/g, ' ').replace(/^[（(][^）)]{0,40}[）)]\s*/, '').trim();
  if (!t) return '';
  return t.length > 18 ? t.slice(0, 18) + '…' : t;
}
function displayName(q) {
  return q.title || q.source || autoName(q) || '未命名题目';
}

function cardHTML(q) {
  const img = (q.images || [])[0];
  const src = img ? imgSrcOf(img) : '';
  const nImg = (q.images || []).filter((im) => im.role !== 'answer').length;
  const tags = tagNames(q);
  const shown = tags.slice(0, 5).map((t) => `<span>${esc(t)}</span>`).join('');
  const more = tags.length > 5 ? `<span class="more">+${tags.length - 5}</span>` : '';
  const d = fmtScore('difficulty', scoreVal(q, 'difficulty'));
  const qq = fmtScore('quality', scoreVal(q, 'quality'));
  const stale = staleInfo(q);
  const astale = analysisStale(q);
  const dupFrom = ((q.custom || {}).duplicatedFrom || {}).id;
  const inCart = cartHas(q.id);
  return `<article class="card${selected.has(q.id) ? ' picked' : ''}" data-id="${esc(q.id)}">
    <label class="card-pick" title="选中以批量操作"><input type="checkbox" class="pick-box" data-pick="${esc(q.id)}" ${selected.has(q.id) ? 'checked' : ''}></label>
    <button type="button" class="card-cart-btn${inCart ? ' on' : ''}" data-cart="${esc(q.id)}" title="${inCart ? '移出试题篮' : '加入试题篮'}">${inCart ? '✓ 已选' : '＋ 加入'}</button>
    <div class="card-img">${src ? `<img loading="lazy" decoding="async" src="${esc(src)}" alt="">` : '<div class="noimg">▤</div>'}
      ${nImg > 1 ? `<span class="card-badge">${nImg} 张图</span>` : ''}
      ${astale
        ? `<span class="card-badge stale" title="${esc(astale)}">解析失效</span>`
        : (stale ? `<span class="card-badge stale" title="${esc(stale)}">待重评</span>` : '')}
      ${dupFrom ? `<span class="card-badge dup" title="副本自 ${esc(dupFrom)}">副本</span>` : ''}
      ${q.status === 'archived' ? '<span class="card-badge" style="left:8px;right:auto">已归档</span>' : ''}</div>
    <div class="card-body">
      <div class="card-title ${q.title ? '' : 'untitled'}">${esc(displayName(q))}</div>
      <div class="card-scores">
        <span class="d ${d === '未评' ? 'unrated' : ''}">${d === '未评' ? '未评' : starHTML(scoreVal(q, 'difficulty'))}</span>
        <span class="q ${qq === '未评' ? 'unrated' : ''}">${esc(qq)}</span>
      </div>
      <div class="card-tags">${shown}${more}</div>
    </div>
  </article>`;
}

/* ===== 卡片网格虚拟滚动（P1，2026-12-17）=====
   不再一次性把全部卡片塞进 DOM：只渲染视口上下各多一行的卡片，
   用 #grid 的 padding-top/bottom 撑出完整滚动高度。列数/间距从 CSS 变量读取。 */
let gridArr = [];
let gridWindowKey = '';
let gridRaf = 0;
const CARD_FIXED_H = 220;

function scheduleGridWindow() {
  if (gridRaf) return;
  gridRaf = requestAnimationFrame(() => { gridRaf = 0; renderGridWindow(false); });
}
function renderGridWindow(force) {
  const grid = $('#grid');
  if (!grid) return;
  const arr = gridArr;
  if (!arr.length) {
    gridWindowKey = '';
    grid.innerHTML = '';
    grid.style.paddingTop = '';
    grid.style.paddingBottom = '';
    return;
  }
  const cs = getComputedStyle(grid);
  const gap = parseFloat(cs.getPropertyValue('--grid-gap')) || 14;
  const minCol = parseFloat(cs.getPropertyValue('--grid-min')) || 215;
  const pt = parseFloat(cs.getPropertyValue('--grid-pt')) || 18;
  const pb = parseFloat(cs.getPropertyValue('--grid-pb')) || 40;
  const padL = parseFloat(cs.paddingLeft) || 20;
  const padR = parseFloat(cs.paddingRight) || 20;
  const innerW = Math.max(0, grid.clientWidth - padL - padR);
  const cols = Math.max(1, Math.floor((innerW + gap) / (minCol + gap)));
  const rows = Math.ceil(arr.length / cols);
  const rowStep = CARD_FIXED_H + gap;
  const rect = grid.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const vis0 = Math.floor((-rect.top - pt) / rowStep);
  const vis1 = Math.floor((vh - rect.top - pt) / rowStep);
  let r0 = Math.min(rows - 1, Math.max(0, vis0 - 1));
  let r1 = Math.min(rows - 1, Math.max(r0, vis1 + 1));
  const start = r0 * cols;
  const end = Math.min(arr.length, (r1 + 1) * cols);
  grid.style.paddingTop = (pt + r0 * rowStep) + 'px';
  grid.style.paddingBottom = (pb + (rows - 1 - r1) * rowStep) + 'px';
  const key = `${r0}|${r1}|${cols}|${arr.length}`;
  if (!force && key === gridWindowKey) return;
  gridWindowKey = key;
  grid.innerHTML = arr.slice(start, end).map(cardHTML).join('');
}

function renderGrid() {
  const arr = visibleQuestions();
  lastGridSig = arr.map((q) => q.id).join('|');
  gridArr = arr;
  const hasFilter = !!filters.q.trim() || Object.values(filters.tags).some((v) => v && v.length)
    || Object.values(filters.range).some((r) => r && ((r.lo !== '' && r.lo != null) || (r.hi !== '' && r.hi != null)))
    || filters.stale || filters.rate || filters.analysis;
  const line = $('#resultLine');
  if (line) {
    line.textContent = hasFilter ? `命中 ${arr.length} / ${activeQuestions().length} 题` : '';
    line.classList.toggle('zero', hasFilter && arr.length === 0);
  }
  renderGridWindow(true);
  refreshBatchBar();
  if (!$('#detail').classList.contains('hidden')) updateNavButtons();
  const noQuestion = !activeQuestions().length;
  $('#empty').classList.toggle('hidden', !(noQuestion || arr.length === 0));
  const intro = '点右上角「上传题目」，电脑上拖图、手机上拍照选图都行。<br>上传后打标签、评分、写转录与解析，再到「🛒 加入试题」组卷导出 Word；完整功能介绍点顶栏「说明」查看。';
  if (noQuestion) {
    $('#empty').querySelector('h2').textContent = '题库还是空的';
    $('#empty').querySelector('p').innerHTML = intro;
  } else if (arr.length === 0) {
    $('#empty').querySelector('h2').textContent = '没有符合条件的题目';
    $('#empty').querySelector('p').innerHTML = '试试去掉一些筛选条件，或点「重置筛选」。';
  } else {
    $('#empty').querySelector('p').innerHTML = intro;
  }
}

/* 只改了筛选条件时用：命中题号序列没变就跳过整批卡片重建 */
function renderGridIfChanged() {
  const sig = visibleQuestions().map((q) => q.id).join('|');
  if (sig === lastGridSig) return;
  renderGrid();
}

/* ---------------- 试题篮（组卷车）UI ---------------- */
function toggleCart(id) {
  const i = cart.indexOf(id);
  if (i >= 0) {
    cart.splice(i, 1);
    toast(`已移出试题篮（剩 ${cart.length} 题）`, 1800);
  } else {
    const q = qById(id);
    if (!q) return;
    if (isTrashed(q)) { toast('回收站里的题不能加入试题篮'); return; }
    cart.push(id);
    toast(`已加入试题篮（第 ${cart.length} 题）`, 1800);
  }
  saveCart();
  afterCartChange();
}
function afterCartChange() {
  renderCart();
  if (typeof renderGridWindow === 'function') renderGridWindow(false);
}
function cartThumbHTML(q) {
  const im = (q.images || [])[0];
  const src = im ? imgSrcOf(im) : '';
  return src ? `<img class="ci-thumb" src="${esc(src)}" alt="" loading="lazy">` : '<span class="ci-thumb ci-empty-thumb">▤</span>';
}
function renderCart() {
  pruneCart();
  const n = cart.length;
  const $tab = $('#cartTab'), $list = $('#cartList'), $empty = $('#cartEmpty');
  if ($('#cartTabCount')) $('#cartTabCount').textContent = String(n);
  if ($tab) $tab.classList.toggle('empty', n === 0);
  if ($('#cartCount')) $('#cartCount').textContent = `${n} 题`;
  if ($('#cartExport')) $('#cartExport').disabled = !n;
  if ($('#cartClear')) $('#cartClear').disabled = !n;
  if ($list) {
    if (!n) {
      $list.innerHTML = '';
      if ($empty) $empty.classList.remove('hidden');
    } else {
      if ($empty) $empty.classList.add('hidden');
      $list.innerHTML = cart.map((id, idx) => {
        const q = qById(id); if (!q) return '';
        return `<div class="cart-item" draggable="false" data-cart-id="${esc(id)}" data-i="${idx}" title="单击查看该题；长按拖动调整顺序">
          <span class="ci-num">${idx + 1}</span>
          ${cartThumbHTML(q)}
          <div class="ci-body"><div class="ci-title">${esc(displayName(q))}</div><div class="ci-sub">${esc(q.id)}${q.source ? ' · ' + esc(q.source) : ''}</div></div>
          <button type="button" class="ci-del" data-cart-del="${esc(id)}" title="移出试题篮">×</button>
        </div>`;
      }).join('');
    }
  }
  // 同步卡片上的「加入/已选」按钮（不重建卡片 DOM）
  $$('#grid .card-cart-btn').forEach((btn) => {
    const on = cartHas(btn.dataset.cart);
    btn.classList.toggle('on', on);
    btn.textContent = on ? '✓ 已选' : '＋ 加入';
    btn.title = on ? '移出试题篮' : '加入试题篮';
  });
}
function setCartOpen(open) {
  document.body.classList.toggle('cart-open', !!open);
  const p = $('#cartPanel'); if (p) p.classList.toggle('hidden', !open);
  if (open) renderCart();
}
/* 与「批量选择」同款模式开关：开启时才在卡片左上角显示「＋ 加入 / ✓ 已选」，同时展开右侧试题篮；关闭即收起 */
function setCartMode(on) {
  cartMode = !!on;
  document.body.classList.toggle('cart-mode', cartMode);
  const b = $('#btnCartMode');
  if (b) {
    b.textContent = cartMode ? '✕ 退出组卷' : '🛒 加入试题';
    b.classList.toggle('primary', cartMode);
  }
  setCartOpen(cartMode);
}
function initCartUI() {
  const tab = $('#cartTab'), panel = $('#cartPanel'), list = $('#cartList');
  if (!tab || !panel || !list) return;
  $('#btnCartMode').addEventListener('click', () => setCartMode(!cartMode));
  tab.addEventListener('click', () => setCartMode(true));
  $('#cartClose').addEventListener('click', () => setCartMode(false));
  $('#cartClear').addEventListener('click', () => {
    if (!cart.length) return;
    cart = [];
    saveCart();
    afterCartChange();
    toast('试题篮已清空', 1800);
  });
  $('#cartExport').addEventListener('click', () => exportCartToDocx());

  let suppressClick = false;
  list.addEventListener('click', (e) => {
    const del = e.target.closest('[data-cart-del]');
    if (del) {
      e.stopPropagation();
      const id = del.dataset.cartDel;
      cart = cart.filter((x) => x !== id);
      saveCart(); afterCartChange();
      toast(`已移出试题篮（剩 ${cart.length} 题）`, 1600);
      return;
    }
    if (suppressClick) return;
    const item = e.target.closest('.cart-item');
    if (item) openDetail(item.dataset.cartId);
  });

  // 长按拖动排序：按住 350ms 激活，拖动时列表里显示插入位置线，松手按最后停留位置插入
  let press = null;
  function endPress() {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.ghost) press.ghost.remove();
    if (press.line) press.line.remove();
    if (press.item) press.item.classList.remove('dragging');
    document.body.classList.remove('cart-dragging');
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    press = null;
  }
  function positionGhost(cx, cy) {
    if (!press || !press.ghost) return;
    press.ghost.style.left = (cx - press.grabX) + 'px';
    press.ghost.style.top = (cy - press.grabY) + 'px';
  }
  function updateInsert(cy) {
    if (!press || !press.others) return;
    let idx = press.others.length;
    for (let i = 0; i < press.others.length; i++) {
      const r = press.others[i].getBoundingClientRect();
      if (cy < r.top + r.height / 2) { idx = i; break; }
    }
    press.targetIdx = idx;
    if (idx < press.others.length) list.insertBefore(press.line, press.others[idx]);
    else {
      const last = press.others[press.others.length - 1];
      if (last) list.insertBefore(press.line, last.nextSibling); else list.appendChild(press.line);
    }
  }
  function activatePress() {
    if (!press || press.active) return;
    press.active = true; press.timer = null;
    press.item.classList.add('dragging');
    document.body.classList.add('cart-dragging');
    const rect = press.item.getBoundingClientRect();
    const ghost = press.item.cloneNode(true);
    ghost.classList.remove('dragging');
    ghost.classList.add('cart-ghost');
    ghost.removeAttribute('data-i');
    ghost.style.width = rect.width + 'px';
    ghost.style.left = rect.left + 'px';
    ghost.style.top = rect.top + 'px';
    document.body.appendChild(ghost);
    press.ghost = ghost;
    press.others = [...list.querySelectorAll('.cart-item')].filter((el) => el !== press.item);
    press.line = document.createElement('div');
    press.line.className = 'cart-insert-line';
    const curIdx = cart.indexOf(press.id);
    press.targetIdx = curIdx < 0 ? 0 : Math.min(curIdx, press.others.length);
    positionGhost(press.lastX, press.lastY);
    updateInsert(press.lastY);
    if (navigator.vibrate) { try { navigator.vibrate(10); } catch { } }
  }
  function onMove(e) {
    if (!press || e.pointerId !== press.pointerId) return;
    press.lastX = e.clientX; press.lastY = e.clientY;
    if (!press.active) {
      if (Math.abs(e.clientX - press.startX) > 8 || Math.abs(e.clientY - press.startY) > 8) {
        // 还没长按就移动：取消拖拽意图，正常滚动/点击
        endPress();
      }
      return;
    }
    e.preventDefault();
    positionGhost(e.clientX, e.clientY);
    updateInsert(e.clientY);
  }
  function onUp(e) {
    if (!press || e.pointerId !== press.pointerId) return;
    if (!press.active) { endPress(); return; }
    const id = press.id, targetIdx = press.targetIdx;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 180);
    endPress();
    const from = cart.indexOf(id);
    if (from >= 0) {
      const next = cart.slice();
      next.splice(from, 1);
      const at = Math.max(0, Math.min(targetIdx, next.length));
      next.splice(at, 0, id);
      if (next.join('|') !== cart.join('|')) {
        cart = next; saveCart();
        renderCart();
        toast(`已调整顺序：现在是第 ${at + 1} 题`, 1800);
      }
    }
  }
  function onCancel() { if (press) endPress(); }
  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const item = e.target.closest('.cart-item');
    if (!item || e.target.closest('.ci-del')) return;
    if (press) endPress();
    const rect = item.getBoundingClientRect();
    press = {
      id: item.dataset.cartId, item, pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY,
      grabX: e.clientX - rect.left, grabY: e.clientY - rect.top,
      active: false, ghost: null, line: null, others: null, targetIdx: 0,
      timer: setTimeout(activatePress, 350),
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  });
}

function renderAll() {
  if (!S) return;
  S.taxonomy = S.taxonomy || {};
  S.scoring = S.scoring || {};
  S.questions = S.questions || [];
  S.rubric = S.rubric || { version: '未标注版本', file: '', anchorSet: '—', anchors: {} };
  renderStats();
  renderRubricLine();
  renderScoreFilters();
  renderGroupFilters();
  renderGrid();
  renderActiveFilters();
  renderCart();   // 试题篮（同步题数/标题，清理已删除的题）
  // 左侧常驻栏（覆盖率统计，700 题时约 70ms）：延后一帧画，不挡首屏/筛选响应
  requestAnimationFrame(() => { try { renderTreeBoard(); } catch { /* 树容器还没就绪时下次刷新会补上 */ } });
  if (currentId && curQ()) renderDetail(true);
}

/* ================= 批量操作 + 回收站（v2026-11-25） ================= */
function refreshBatchBar() {
  const bar = $('#batchBar');
  if (!bar) return;
  bar.classList.toggle('hidden', !batchMode || selected.size === 0);
  $('#batchCount').textContent = `已选 ${selected.size}`;
  const all = activeQuestions();
  const allSel = all.length > 0 && all.every((q) => selected.has(q.id));
  $('#batchAll').checked = allSel;
  $('#batchAll').indeterminate = !allSel && all.some((q) => selected.has(q.id));
}

/* 依操作类型从各控件收集 payload（组/标签/状态都是下拉，不会拼错） */
function buildBatchPayload(op) {
  switch (op) {
    case 'addTag':
    case 'removeTag': {
      const gk = $('#batchGroup').value;
      const tagId = $('#batchTag').value;
      if (!gk) throw new Error('请选择标签组');
      if (!tagId) throw new Error('请选择标签');
      return { group: gk, tagId };
    }
    case 'setStatus':
      return { status: $('#batchStatus').value };
    case 'appendNote': {
      const text = String($('#batchText').value || '').trim();
      if (!text) throw new Error('备注内容不能为空');
      return { text };
    }
    case 'setSource':
      return { source: String($('#batchText').value || '').trim() };
    case 'clearScore':
      return {};
    case 'trash':
      return { reason: String($('#batchText').value || '').trim() };
    default:
      throw new Error('未知操作 ' + op);
  }
}

/* 填充标签组下拉；组变化时联动刷新标签下拉 */
function fillBatchGroups() {
  const tax = S.taxonomy || {};
  $('#batchGroup').innerHTML = Object.entries(tax)
    .map(([k, v]) => `<option value="${esc(k)}">${esc(v.label || k)}</option>`).join('');
  fillBatchTags();
}
function fillBatchTags() {
  const gk = $('#batchGroup').value;
  const terms = (((S.taxonomy || {})[gk] || {}).terms) || [];
  $('#batchTag').innerHTML = terms
    .map((t) => `<option value="${esc(t.id || t.name)}">${esc(t.name || t.id)}</option>`).join('');
}

/* 按操作类型显示对应控件，隐藏其它 */
function updateBatchFields() {
  const op = $('#batchOp').value;
  const tagOps = (op === 'addTag' || op === 'removeTag');
  $$('.batch-tagfield').forEach((el) => el.classList.toggle('hidden', !tagOps));
  $('#batchStatus').classList.toggle('hidden', op !== 'setStatus');
  $('#batchText').classList.toggle('hidden', !['appendNote', 'setSource', 'trash'].includes(op));
  $('#batchText').placeholder = {
    appendNote: '要追加的文字（接在原有备注后）',
    setSource: '出处，如 2014·海南（留空=清除）',
    trash: '移入原因（可留空）',
  }[op] || '内容';
  // S 可能还没加载（init 里 bindBatchUI 早于 loadState），此时跳过；setBatchMode 进入时会再刷
  if (tagOps && S && !$('#batchGroup').options.length) fillBatchGroups();
}

/* 进入 / 退出批量选择模式 */
function setBatchMode(on) {
  batchMode = on;
  if (on) fillBatchGroups();   // 每次进入都刷新标签组/标签下拉，跟上最新类目
  document.body.classList.toggle('batch-mode', on);
  $('#btnBatchMode').textContent = on ? '✕ 退出批量' : '☑ 批量选择';
  $('#btnBatchMode').classList.toggle('primary', on);
  if (!on) selected.clear();
  renderGrid();   // 重画以显隐复选框
}

/* 大批量护栏：≥50 题或 ≥ 全库一半，需手动输入题数确认 */
function confirmBigBatch(n) {
  const total = activeQuestions().length;
  if (n < 50 && n < total / 2) return true;
  const input = window.prompt(`本次将影响 ${n} 题（≥50 或 超过全库一半）。\n请输入 ${n} 确认继续：`);
  return input === String(n);
}

async function apiPost(path, body) {
  const r = await fetch(path + QS, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

function buildSpec() {
  const op = $('#batchOp').value;
  const payload = buildBatchPayload(op);
  return { op, ids: Array.from(selected), payload, actor: 'ui' };
}

async function openBatchPreview() {
  if (!selected.size) { toast('先勾选题目', 3000); return; }
  let spec;
  try { spec = buildSpec(); } catch (e) { toast(e.message, 5000); return; }
  if (!confirmBigBatch(spec.ids.length)) { toast('数量确认未通过，已取消', 4000); return; }
  const { status, j } = await apiPost('/api/batch/preview', Object.assign({ _rev: rev }, spec));
  if (status !== 200) { toast(j.error || '预览失败', 5000); return; }
  batchDraft = Object.assign({}, spec, { batchId: j.batchId });
  drawerMode = 'batch';
  $('#drawerTitle').textContent = `批量预览 · ${opName(spec.op)}`;
  const rows = j.sample.map((s) => `
    <div class="drawer-sample">
      <b>${esc(s.id)}</b>
      <div class="diff">${esc(JSON.stringify(s.before)).slice(0, 120)} <span class="arrow">→</span> ${esc(s.after)}</div>
    </div>`).join('');
  $('#drawerBody').innerHTML = `
    <div class="drawer-stat">影响 <b>${j.affected}</b> 题 · 跳过 <b>${j.skipped}</b> 题</div>
    ${Object.keys(j.skipGroups || {}).length ? `<div class="drawer-skip">跳过原因：${Object.entries(j.skipGroups).map(([k, v]) => esc(k) + ' ×' + v).join('、')}</div>` : ''}
    <h4>前 3 条 before → after</h4>${rows || '<div class="dim">（无）</div>'}
    <p class="drawer-hint">点「确认应用」后整批一次写入；24h 内可用命令撤销（batch --undo ${esc(j.batchId)}）。</p>`;
  $('#drawerFoot').innerHTML = `<button id="drawerApply" class="btn primary">确认应用 ${j.affected} 题</button><button id="drawerCancel" class="btn ghost">取消</button>`;
  $('#drawerApply').onclick = () => applyBatch(j.batchId);
  $('#drawerCancel').onclick = closeDrawer;
  openDrawer();
}

function opName(op) {
  return { addTag: '加标签', removeTag: '移标签', setStatus: '改状态', appendNote: '追加备注', setSource: '设出处', clearScore: '清除评分', trash: '移入回收站' }[op] || op;
}

async function applyBatch(batchId) {
  if (!batchDraft) return;
  const body = Object.assign({}, batchDraft, { batchId, _rev: rev });
  const { status, j } = await apiPost('/api/batch/apply', body);
  if (status === 409) { toast(j.error || '数据已变，请刷新', 5000); closeDrawer(); return; }
  if (status !== 200) { toast(j.error || '应用失败', 5000); return; }
  const n = j.affected;
  selected.clear(); batchDraft = null;
  closeDrawer();
  await loadState();
  toast(`已应用 ${n} 题（rev ${j.rev}）`, 4000);
}

function openDrawer() {
  $('#drawer').classList.remove('hidden');
  $('#drawerMask').classList.remove('hidden');
}
function closeDrawer() {
  $('#drawer').classList.add('hidden');
  $('#drawerMask').classList.add('hidden');
  drawerMode = '';
}

/* ---------- 回收站抽屉 ---------- */
async function openTrash() {
  const r = await fetch('/api/trash' + QS);
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { toast(j.error || '读取回收站失败', 5000); return; }
  drawerMode = 'trash';
  $('#drawerTitle').textContent = `回收站 · ${j.count} 题`;
  const rows = (j.rows || []).map((q) => `
    <div class="trash-row" data-trash="${esc(q.id)}">
      <label><input type="checkbox" class="trash-box" data-id="${esc(q.id)}"></label>
      <div><b>${esc(q.id)}</b> <span class="dim">${esc(String(q.deletedAt).slice(0, 16).replace('T', ' '))} · ${esc(q.deletedBy || '?')}</span>
        <div class="dim">${esc(q.deletedReason || '')}${q.quality != null ? ' · 质量 ' + esc(q.quality) : ''} · ${q.images} 图</div></div>
    </div>`).join('');
  const hint = j.expiredHint ? `<p class="drawer-hint warn">有 ${j.expiredHint} 题已超过保留期 ${j.retentionDays} 天（仅提示，不会自动清理，请手动处理）。</p>` : '';
  $('#drawerBody').innerHTML = (rows || '<div class="dim">回收站为空。</div>') + hint;
  $('#drawerFoot').innerHTML = j.count ? `
    <button id="trashRestore" class="btn primary">恢复选中</button>
    <button id="trashPurge" class="btn">彻底删除选中</button>
    <button id="trashEmpty" class="btn ghost">清空回收站</button>` : '<button id="drawerCancel" class="btn ghost">关闭</button>';
  if ($('#drawerCancel')) $('#drawerCancel').onclick = closeDrawer;
  if ($('#trashRestore')) $('#trashRestore').onclick = () => trashAction('restore', false);
  if ($('#trashPurge')) $('#trashPurge').onclick = () => trashAction('purge', false);
  if ($('#trashEmpty')) $('#trashEmpty').onclick = () => trashAction('purge', true);
  openDrawer();
}

function checkedTrashIds() {
  return $$('.trash-box:checked').map((el) => el.dataset.id);
}

async function trashAction(action, all) {
  const ids = all ? $$('.trash-box').map((el) => el.dataset.id) : checkedTrashIds();
  if (!ids.length) { toast('先勾选题目', 3000); return; }
  if (action === 'purge') {
    if (window.prompt(`彻底删除 ${ids.length} 题会同时删除图片且不可恢复。\n请输入 ${ids.length} 确认：`) !== String(ids.length)) return;
  }
  const path = action === 'restore' ? '/api/trash/restore' : '/api/trash/purge';
  const body = { ids, _rev: rev, actor: 'ui' };
  if (action === 'purge') body.confirm = ids.length;
  const { status, j } = await apiPost(path, body);
  if (status !== 200) { toast(j.error || '操作失败', 5000); return; }
  await loadState();
  toast(action === 'restore' ? `已恢复 ${j.restored} 题` : `已彻底删除 ${j.purged} 题（删除 ${j.deleted || 0} 张图）`, 4000);
  openTrash();   // 刷新抽屉
}

/* ---------- 事件绑定 ---------- */
/* ================= 知识点树（册 → 章 → 节 → 考点）================= */
const treeOpenBooks = new Set();       // 侧栏里展开的册（默认全折叠，用户点开的记住）
const treeOpenChapters = new Set();   // 看板里展开的章

/* 覆盖率统计：一章的题 = 直接打章标签 或 打了其子考点标签 */
function chapterStats(cid) {
  const kids = new Set(topicsOfChapter(cid).map((t) => t.id));
  const rows = activeQuestions().filter((q) => {
    if (((q.tags || {}).chapters || []).includes(cid)) return true;
    return ((q.tags || {}).topics || []).some((t) => kids.has(t));
  });
  const scored = rows.filter((q) => typeof q.quality === 'number');
  const avg = scored.length ? (scored.reduce((a, q) => a + q.quality, 0) / scored.length).toFixed(2) : '—';
  const missingPrimary = rows.filter((q) => !q.primaryTopic).length;
  return { count: rows.length, scored: scored.length, avg, missingPrimary };
}

function renderTreeBoard() {
  const chapters = (((S && S.taxonomy && S.taxonomy.chapters) || {}).terms || []);
  const sections = allSections();
  const topics = (((S && S.taxonomy && S.taxonomy.topics) || {}).terms || []);
  const books = {};
  for (const c of chapters) {
    const b = c.book || '?';
    (books[b] = books[b] || []).push(c);
  }
  const total = activeQuestions().length;
  let html = `<div class="tree-summary">${chapters.length} 章 · ${sections.length} 节 · ${topics.length} 考点 · ${total} 题</div>`;
  for (const [bk, list] of Object.entries(books)) {
    const label = BOOK_LABEL[bk] || bk;
    const bSum = list.reduce((a, c) => a + chapterStats(c.id).count, 0);
    const bookOpen = treeOpenBooks.has(bk) ? 'open' : '';
    html += `<details class="tree-book" ${bookOpen} data-book="${esc(bk)}"><summary><b>${esc(label)}</b> <span class="dim">${list.length} 章 · ${bSum} 题</span><button class="tree-go" data-go-book="${esc(bk)}" title="筛出这一册的题">›</button></summary>`;
    for (const c of list.sort((a, b) => (a.order || 0) - (b.order || 0))) {
      const st = chapterStats(c.id);
      const secs = sectionsOfChapter(c.id);
      const empty = st.count === 0;
      const open = treeOpenChapters.has(c.id);
      html += `<details class="tree-chapter${empty ? ' tree-empty' : ''}" ${open ? 'open' : ''} data-chapter="${esc(c.id)}">
        <summary><code>${esc(c.code || '')}</code> ${esc(shortChapterName(c.name))} <span class="tree-metrics">${st.count} 题 · 已评 ${st.scored} · 均分 ${st.avg}${st.missingPrimary ? ` · 缺主考点 ${st.missingPrimary}` : ''}</span><button class="tree-go" data-go-chapter="${esc(c.id)}" title="筛出这一章的题（含子考点）">›</button></summary>
        <div class="tree-sections">`;
      for (const sec of secs) {
        const kt = topicsOfSection(sec.id);
        const kidSet = new Set(kt.map((t) => t.id));
        const n = activeQuestions().filter((q) => ((q.tags || {}).topics || []).some((t) => kidSet.has(t))).length;
        const secOpen = treeOpenChapters.has(sec.id);
        html += `<details class="tree-section" ${secOpen ? 'open' : ''} data-section="${esc(sec.id)}">
          <summary>${esc(sec.name)} <span class="dim">${n} 题 · ${kt.length} 考点</span><button class="tree-go" data-go-section="${esc(sec.id)}" title="筛出这一节的题">›</button></summary>
          <div class="tree-topics">`;
        for (const t of kt) {
          const tn = activeQuestions().filter((q) => ((q.tags || {}).topics || []).includes(t.id)).length;
          html += `<div class="tree-topic"><span>${esc(t.name)}</span><span class="dim">${tn} 题</span><button class="tree-go" data-go-topic="${esc(t.id)}" title="筛出这个考点的题">›</button></div>`;
        }
        if (!kt.length) html += '<div class="dim">（本节暂无考点挂载）</div>';
        html += '</div></details>';
      }
      if (!secs.length) html += '<div class="dim">（本章暂无节目录）</div>';
      html += '</div></details>';
    }
    html += '</details>';
  }
  $('#treeBoard').innerHTML = html;
  $$('.tree-book').forEach((d) => d.addEventListener('toggle', () => {
    if (d.open) treeOpenBooks.add(d.dataset.book); else treeOpenBooks.delete(d.dataset.book);
  }));
  $$('.tree-chapter, .tree-section').forEach((d) => d.addEventListener('toggle', () => {
    const key = d.dataset.chapter || d.dataset.section;
    if (d.open) treeOpenChapters.add(key); else treeOpenChapters.delete(key);
  }));
  // 跳转按钮：阻止 summary 默认展开，关弹窗 → 设筛选 → 刷新
  $$('.tree-go').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    filters.forceOr.clear();
    if (b.dataset.goBook) {
      const ids = chapters.filter((c) => (c.book || '?') === b.dataset.goBook).map((c) => c.id);
      filters.tags.chapters = ids;
      filters.tags.topics = [];
      filters.forceOr.add('chapters');
    } else if (b.dataset.goChapter) {
      filters.tags.chapters = [b.dataset.goChapter];
      filters.tags.topics = [];
    } else if (b.dataset.goSection) {
      // 节级跳转：直接筛该节下的考点（chapters 组用 OR 装这些考点所属章，再叠 topics 组）
      const kid = topicsOfSection(b.dataset.goSection).map((t) => t.id);
      filters.tags.topics = kid;
      filters.tags.chapters = [];
      filters.forceOr.add('topics');
    } else if (b.dataset.goTopic) {
      filters.tags.topics = [b.dataset.goTopic];
      filters.tags.chapters = [];
    }
    // 左侧常驻栏：跳转筛题后不再隐藏侧栏
    renderGroupFilters(); renderGrid(); renderActiveFilters();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }));
}

/* 手动归纳：列出 parent 为空的考点，逐条选「节」并保存 */
function renderTreeAssign() {
  const topics = (((S && S.taxonomy && S.taxonomy.topics) || {}).terms || []);
  const sections = allSections();
  const chapters = (((S && S.taxonomy && S.taxonomy.chapters) || {}).terms || []);
  const orphan = topics.filter((t) => !t.parent);
  const chName = new Map(chapters.map((c) => [c.id, (c.code || '') + ' ' + c.name]));
  const opts = sections.map((sec) => `<option value="${esc(sec.id)}">${esc(sec.name)}（${esc(chName.get(sec.parent) || sec.parent)}）</option>`).join('');
  let html = '<div class="tree-summary">这些考点还没归属节（你以后新增的考点）。选好后点「保存归纳」。</div>';
  if (!orphan.length) html += '<p class="hint">全部考点都已归纳。</p>';
  for (const t of orphan) {
    const n = activeQuestions().filter((q) => ((q.tags || {}).topics || []).includes(t.id)).length;
    html += `<div class="tree-assign-row"><span><b>${esc(t.name)}</b> <span class="dim mono">${esc(t.id)} · ${n} 题</span></span>
      <select data-assign="${esc(t.id)}"><option value="">（不归纳）</option>${opts}</select></div>`;
  }
  if (orphan.length) html += `<div class="tree-assign-foot"><button id="btnSaveAssign" class="btn primary">保存归纳</button></div>`;
  $('#treeAssign').innerHTML = html;
  if ($('#btnSaveAssign')) $('#btnSaveAssign').onclick = async () => {
    let n = 0;
    for (const sel of $$('[data-assign]')) {
      const t = topicById(sel.dataset.assign);
      if (!t || !sel.value) continue;
      if (t.parent === sel.value) continue;
      t.parent = sel.value;
      if (t.order == null) t.order = topicsOfSection(sel.value).length + 1;
      n++;
    }
    if (!n) { toast('没有改动'); return; }
    const ok = await saveState(true);
    if (!ok) return;
    toast(`已归纳 ${n} 个考点`);
    renderTreeAssign(); renderTreeBoard();
  };
}

function bindTreeUI() {
  // 常驻侧栏：初次渲染一次；之后由 renderAll() 同步
  renderTreeBoard(); renderTreeAssign();
  $('#tabBoard').onclick = () => { $('#treeBoard').classList.remove('hidden'); $('#treeAssign').classList.add('hidden'); $('#tabBoard').classList.add('primary'); $('#tabAssign').classList.remove('primary'); };
  $('#tabAssign').onclick = () => { $('#treeAssign').classList.remove('hidden'); $('#treeBoard').classList.add('hidden'); $('#tabAssign').classList.add('primary'); $('#tabBoard').classList.remove('primary'); };
  $('#includeChildren').onchange = (e) => { filters.includeChildren = e.target.checked; renderGrid(); renderActiveFilters(); };
  $('#tabBoard').classList.add('primary');
}

function bindBatchUI() {
  $('#btnBatchMode').onclick = () => setBatchMode(!batchMode);
  $('#batchAll').onchange = (e) => {
    const arr = activeQuestions();
    if (e.target.checked) arr.forEach((q) => selected.add(q.id));
    else arr.forEach((q) => selected.delete(q.id));
    renderGrid();
  };
  $('#batchCancel').onclick = () => { selected.clear(); renderGrid(); };
  $('#batchPreview').onclick = openBatchPreview;
  $('#btnTrash').onclick = openTrash;
  $('#drawerClose').onclick = closeDrawer;
  $('#drawerMask').onclick = closeDrawer;
  // 操作类型切换 → 显示对应控件
  $('#batchOp').onchange = updateBatchFields;
  // 标签组联动标签下拉
  $('#batchGroup').onchange = fillBatchTags;
  updateBatchFields();
}

/* ---------------- 详情 ---------------- */
function markDirty() { dirty = true; $('#dDirty').classList.remove('hidden'); }
/* 把「移除的图片」排队：不立刻删文件，等保存成功后由服务端统一删。
   万一保存失败 / 版本冲突 / 用户关掉页面，记录仍引用这张图，文件也还在。 */
function queueImageDelete(im) {
  if (!im) return;
  if (im.file) pendingImageDeletes.push(im.file);
  if (im.thumb) pendingImageDeletes.push(im.thumb);
}

/* 七维明细（v0.6.2 起留痕）：默认折叠，展开是每维达成度横条 + 该维贡献分 + 对账。
   数据来自 q.custom.qualityDims = { rubric, at, d[7], adj }，维度定义来自 scoring.quality.dims。 */
function qualityDimsHTML(q) {
  const defs = ((S.scoring || {}).quality || {}).dims || [];
  if (!defs.length) return '';
  const qd = (q.custom || {}).qualityDims;
  const hasScore = typeof q.quality === 'number';
  if (!qd || !Array.isArray(qd.d) || qd.d.length !== defs.length) {
    return `<details class="dims-panel"><summary>七维明细 <span class="dim">· 无记录</span></summary>
      <div class="dims-body"><div class="dim-note">${hasScore ? '旧标准评分，无逐维数据' : '尚未评分'}</div></div></details>`;
  }
  const rows = defs.map((d, i) => {
    const v = Math.max(0, Math.min(1, Number(qd.d[i]) || 0));
    const contrib = v * d.max;
    return `<div class="dim-row">
      <span class="dim-name">${esc(d.short || d.name || '')}</span>
      <span class="dim-bar"><i style="width:${(v * 100).toFixed(1)}%"></i></span>
      <span class="dim-val mono">${v.toFixed(2)} → ${contrib.toFixed(2)}/${d.max}</span>
    </div>`;
  }).join('');
  const base = defs.reduce((a, d, i) => a + d.max * (Number(qd.d[i]) || 0), 0);
  const adj = Number(qd.adj) || 0;
  const sum = base + adj;
  const diff = hasScore ? Math.abs(sum - q.quality) : null;
  const bad = diff !== null && diff > 0.05;
  const adjTxt = adj ? ` + 微调 ${adj > 0 ? '+' : ''}${adj.toFixed(2)}` : '';
  const sumTxt = `Σ ${base.toFixed(2)}${adjTxt} = <b>${sum.toFixed(2)}</b>`;
  return `<details class="dims-panel"><summary>七维明细 <span class="dim">· ${sumTxt}${bad ? ' ⚠' : ''}</span></summary>
    <div class="dims-body">${rows}
      <div class="dim-sum ${bad ? 'bad' : ''}">${sumTxt}${hasScore ? ` · 质量分 <b>${fmtScore('quality', q.quality)}</b>` : ''}${bad ? ` · 差 ${diff.toFixed(2)}（>0.05）` : ''}</div>
      <div class="dim-note">标准 ${esc(qd.rubric || '')}</div>
    </div></details>`;
}

function renderScoreEditors(q) {
  $('#scoreEditors').innerHTML = Object.entries(S.scoring || {}).map(([k, c]) => {    const v = scoreVal(q, k);
    const kind = k === 'difficulty' ? 'difficulty' : 'quality';
    return `<div class="score-editor ${kind}">
      <div class="se-head"><b>${esc(c.label || k)}</b>
        <span class="se-val se-pick" id="val_${esc(k)}" data-pick="${esc(k)}" title="点这里选分（手机端避免滑动误触）">${k === 'difficulty' ? (v === null ? '<span class="unrated">未评</span>' : starHTML(v)) : esc(fmtScore(k, v))}</span></div>
      <input type="range" class="score-range" data-score="${esc(k)}" min="${c.min ?? 0}" max="${c.max ?? 5}" step="${c.step ?? 1}" value="${v === null ? (c.min ?? 0) : v}">
      <div class="se-foot"><span>${c.min ?? 0}</span>
        <button class="link-btn" data-clear="${esc(k)}" type="button">设为未评</button><span>${c.max ?? 5}</span></div>
      ${k === 'quality' ? qualityDimsHTML(q) : ''}
    </div>`;
  }).join('');
  /* 评分写入：range 与手机端点选共用，避免两处逻辑漂移 */
  const applyScore = (k, val, rangeEl) => {
    const q2 = curQ();
    const anc = anchorInfoOf(q2.id, k);
    if (anc) {
      const cfg = S.scoring[k] || {};
      const sc = anc.score != null ? `（${anc.score}${cfg.unit || ''}）` : '';
      toast(`${q2.id} 是${cfg.label || k}锚点${sc}，不能直接改分；先跑 anchor clear --axis ${k} --qid ${q2.id} 解除`, 5000);
      if (rangeEl) rangeEl.value = q2[k] ?? (S.scoring[k].min ?? 0);
      return;
    }
    q2[k] = Number(val);
    $('#val_' + k).innerHTML = k === 'difficulty' ? starHTML(q2[k]) : esc(fmtScore(k, q2[k]));
    q2.updatedAt = new Date().toISOString();
    stampRatedOn(q2);
    markDirty();
    renderRatedMeta(q2);
  };
  $$('[data-score]').forEach((el) => el.addEventListener('input', () => applyScore(el.dataset.score, el.value, el)));
  /* 手机端点分数弹选择列表：代替容易误触的滑动条 */
  $$('[data-pick]').forEach((el) => el.addEventListener('click', () => {
    const k = el.dataset.pick, cfg = S.scoring[k] || {};
    const min = cfg.min ?? 0, max = cfg.max ?? 5, step = cfg.step || 1;
    const opts = [];
    for (let v = min; v <= max + 1e-9; v += step) opts.push(Number(v.toFixed(2)));
    const cur = curQ()[k];
    const label = (v) => k === 'difficulty' ? `${v} 星` : `${v} 分`;
    const html = `<div class="score-pick"><b>${esc(cfg.label || k)}</b>` +
      opts.map((v) => `<button class="sp-opt ${v === cur ? 'on' : ''}" data-v="${v}">${esc(label(v))}</button>`).join('') +
      `<button class="sp-opt sp-none" data-v="">未评</button></div>`;
    // 用现有 toast 容器做浮层不够，直接塞进 body 的一个临时浮层
    let lay = document.getElementById('scorePickLayer');
    if (!lay) { lay = document.createElement('div'); lay.id = 'scorePickLayer'; lay.className = 'score-pick-layer hidden'; document.body.appendChild(lay); }
    lay.innerHTML = html; lay.classList.remove('hidden');
    lay.querySelectorAll('.sp-opt').forEach((b) => b.onclick = (e) => {
      e.stopPropagation();
      const v = b.dataset.v === '' ? null : Number(b.dataset.v);
      const q2 = curQ();
      if (v === null) { delete q2[k]; $('#val_' + k).innerHTML = '<span class="unrated">未评</span>'; markDirty(); renderRatedMeta(q2); }
      else applyScore(k, v, $(`[data-score="${k}"]`));
      const range = $(`[data-score="${k}"]`); if (range && v != null) range.value = v;
      lay.classList.add('hidden');
    });
    lay.onclick = (e) => { if (e.target === lay) lay.classList.add('hidden'); };
  }));
  $$('[data-clear]').forEach((el) => el.onclick = () => {
    const k = el.dataset.clear, q2 = curQ();
    if (anchorInfoOf(q2.id, k)) {
      toast(`${q2.id} 是${(S.scoring[k] || {}).label || k}锚点，不能设为未评；先 anchor clear --axis ${k} --qid ${q2.id}`, 5000);
      return;
    }
    q2[k] = null;
    $('#val_' + k).innerHTML = k === 'difficulty' ? '<span class="unrated">未评</span>' : esc(fmtScore(k, null));
    stampRatedOn(q2);
    markDirty();
    renderRatedMeta(q2);
  });
}
/* 在页面上改分，同样记下是按哪版标准 / 哪套锚点评的 */
function stampRatedOn(q) {
  const r = rubricInfo();
  q.custom = q.custom || {};
  q.custom.ratedWith = { version: r.version, anchorSet: r.anchorSet, at: new Date().toISOString() };
}
function renderRatedMeta(q) {
  const box = $('#ratedMeta');
  if (!box) return;
  const rw = (q.custom || {}).ratedWith;
  const stale = staleInfo(q);
  const astale = analysisStale(q);
  const from = (q.custom || {}).duplicatedFrom;
  const anchorTags = [];
  for (const k of Object.keys(S.scoring || {})) {
    const anc = anchorInfoOf(q.id, k);
    if (anc) {
      const cfg = S.scoring[k] || {};
      const sc = anc.score != null ? ` ${anc.score}${cfg.unit || ''}` : '';
      const scope = anc.scope ? `·${anc.scope}` : '';
      anchorTags.push(`${cfg.label || k}锚点${sc}${scope}`);
    }
  }
  const parts = [];
  if (from && from.id) parts.push(`<span class="rm-dup" title="这道题是从别的题复制出来的独立副本">⧉ 副本自 ${esc(from.id)}${from.at ? '（' + esc(String(from.at).slice(0, 10)) + '）' : ''}</span>`);
  if (rw) parts.push(`按 <b>${esc(rw.version)}</b> / 锚点集 ${esc(rw.anchorSet || '—')} 评${rw.at ? '（' + esc(String(rw.at).slice(0, 10)) + '）' : ''}`);
  else if (typeof q.quality === 'number' || typeof q.difficulty === 'number') parts.push('旧数据 · 无评分档案');
  if (anchorTags.length) parts.push(`<span class="rm-ok">◆ ${esc(anchorTags.join('、'))}</span>`);
  if (astale) parts.push(`<span class="rm-stale">${esc(astale)} · 解析待核对</span>`);
  if (stale) parts.push(`<span class="rm-stale">${esc(stale)} · 待重评</span>`);
  box.innerHTML = parts.length ? parts.join(' · ') : '<span class="dim">尚未评分</span>';
}

/* 侧栏标签字段：默认只显示「已选中」的词条，沿用 .te-terms button.on 的高亮形式。
   全部预置词条收纳到「标签选择器」弹层里，弹层内可搜索、勾选、新增。 */
function renderTagEditor(q) {
  let html = `<h3>标签（只显示已选中，点一下可取消）</h3>`;
  let any = false;
  for (const gk of groupKeys()) {
    const g = group(gk);
    const on = ((q.tags || {})[gk] || []).map((id) => ({ id, name: termName(gk, id) })).filter((t) => t.name);
    if (!on.length) continue;
    any = true;
    const terms = on.map((t) => `<button type="button" class="on" data-rm="${esc(gk)}|${esc(t.id)}" title="点一下取消这个标签">${esc(t.name)}<b>×</b></button>`).join('');
    html += `<div class="te-group"><b>${esc(g.label || gk)}</b><div class="te-terms">${terms}</div></div>`;
  }
  if (!any) html += `<p class="hint" style="margin:0 0 8px">还没有选中任何标签</p>`;
  html += `<button type="button" id="btnOpenTagPicker" class="btn small">＋ 选择 / 新增标签</button>`;
  $('#dTags').innerHTML = html;
  $('#btnOpenTagPicker').onclick = openTagPicker;
  $$('#dTags [data-rm]').forEach((b) => b.onclick = () => {
    const [gk, id] = b.dataset.rm.split('|');
    const q2 = curQ(); q2.tags = q2.tags || {};
    q2.tags[gk] = (q2.tags[gk] || []).filter((x) => x !== id);
    markDirty(); renderTagEditor(q2);
  });
}

let tagPickerQuery = '';
function openTagPicker() {
  tagPickerQuery = '';
  $('#tagPickerSearch').value = '';
  renderTagPicker();
  $('#tagPickerModal').classList.remove('hidden');
}

function renderTagPicker() {
  const q = curQ(); if (!q) return;
  const kw = tagPickerQuery.trim().toLowerCase();
  $('#tagPickerGroups').innerHTML = groupKeys().map((gk) => {
    const g = group(gk);
    const on = (q.tags || {})[gk] || [];
    const all = g.terms || [];
    // 搜索词匹配主名 / 别名 / 释义（别名 = 被并入的同义词，如 vt图 / 板块模型）
    const hay = (t) => (t.name + ' ' + (Array.isArray(t.aliases) ? t.aliases.join(' ') : '') + ' ' + (t.desc || '')).toLowerCase();
    const terms = kw ? all.filter((t) => hay(t).includes(kw)) : all;
    const btns = terms.map((t) => {
      const ak = Array.isArray(t.aliases) ? t.aliases.filter(Boolean) : [];
      const tips = [];
      if (t.desc) tips.push(t.desc);
      if (ak.length) tips.push('同义：' + ak.join(' / '));
      const tip = tips.length ? ` title="${esc(tips.join('；'))}"` : '';
      return `<button type="button" class="tp-term ${on.includes(t.id) ? 'on' : ''}" data-pick="${esc(gk)}|${esc(t.id)}"${tip}>${esc(t.name)}</button>`;
    }).join('');
    return `<section class="tp-group">
      <h3>${esc(g.label || gk)} <span class="dim">${kw ? terms.length + ' / ' : ''}${all.length} 条</span></h3>
      <div class="tp-terms">${btns || '<span class="hint">没有匹配的词条，可在下方新增</span>'}</div>
      <div class="tp-add">
        <input data-newtag="${esc(gk)}" placeholder="新增「${esc(g.label || gk)}」词条…">
        <button type="button" class="btn small" data-addtag="${esc(gk)}">新增并选中</button>
      </div>
    </section>`;
  }).join('');

  $$('#tagPickerGroups [data-pick]').forEach((b) => b.onclick = () => {
    const [gk, id] = b.dataset.pick.split('|');
    const q2 = curQ(); q2.tags = q2.tags || {};
    const set = new Set(q2.tags[gk] || []);
    if (set.has(id)) set.delete(id); else set.add(id);
    q2.tags[gk] = Array.from(set);
    markDirty();
    renderTagPicker(); renderTagEditor(q2);
  });

  $$('#tagPickerGroups [data-addtag]').forEach((btn) => btn.onclick = () => {
    const gk = btn.dataset.addtag;
    const input = $(`#tagPickerGroups [data-newtag="${gk}"]`);
    const v = input.value.trim();
    if (!v) return;
    const g = group(gk);
    g.terms = g.terms || [];
    let t = g.terms.find((x) => x.name === v);
    if (!t) {
      t = { id: 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: v };
      g.terms.push(t);
    }
    const q2 = curQ(); q2.tags = q2.tags || {};
    const set = new Set(q2.tags[gk] || []); set.add(t.id); q2.tags[gk] = Array.from(set);
    markDirty();
    renderTagPicker(); renderTagEditor(q2);
    toast(`「${v}」已加到这道题并高亮`);
  });
}

/* ---------------- 全文转录栏 ----------------
   数据放在 q.custom.transcript：
     { version, blocks:[{type:text|sub|options, text?, items?}],
       diagrams:[{id,image,rect:{x,y,w,h},pos:{x,y},width,label}] }
   rect 是「原图像素坐标」；裁剪用 CSS 背景位移实现，不生成额外图片文件。
   pos 只在用户手动拖动后才有意义（unit:'px'）；其余由 layoutAllDiagrams 自动
   停靠到题干文字下方靠右的留白里，文字保持全宽、不因图而换行。 */
const _natCache = {};
function transcriptOf(q) {
  const t = (q.custom || {}).transcript;
  return (t && Array.isArray(t.blocks)) ? t : null;
}
/* 选项「一行四列」还是竖排：按**可见文字长度**判断，不按源码长度 ——
   否则 `\frac(15)(32)` 这类源码比 `15/32` 长得多，会把原本一行四列的小选项误判成竖排。 */
function optionVisualLen(s) {
  let t = String(s);
  for (let i = 0; i < 4; i++) {   // 折叠 \frac(分子)(分母)：宽度近似取分子 / 分母里较长的那个
    const nx = t.replace(/\\frac\(([^()]*)\)\(([^()]*)\)/g, (_m, a, b) => (a.length >= b.length ? a : b) + '  ');
    if (nx === t) break;
    t = nx;
  }
  return t.replace(/\\sqrt\(([^()]*)\)/g, '$1').replace(/√\(([^()]*)\)/g, '$1').length;
}
function optionsLayout(items) {
  return items.every((s) => optionVisualLen(s) <= 14) ? 'row' : 'stack';
}
function transcriptPlainText(tr) {
  const out = [];
  for (const b of tr.blocks || []) {
    if (!b || b.type === 'figures') continue;   // 图组是版面元素，纯文本复制忽略
    if (b.type === 'options') {
      const items = (b.items || []).map(String);
      out.push(optionsLayout(items) === 'row' ? items.join('    ') : items.join('\n'));
    } else out.push(String(b.text || ''));
  }
  return out.join('\n');
}
/* 行内图组辅助：blocks 里 type:'figures' 的块引用 diagrams[] 的 id（不重复存图） */
function inlineDiagramIds(blocks) {
  const s = new Set();
  for (const b of blocks || []) if (b && b.type === 'figures') for (const it of (b.items || [])) if (it && it.dg) s.add(it.dg);
  return s;
}
function diagramZoomHtml(dg) {
  const pct = Math.round((Number(dg.width) || 0.26) * 100);
  return `<div class="dg-zoom">
        <button type="button" data-zoom="-1" title="缩小示意图">−</button>
        <button type="button" class="dg-zoom-val" data-zoom="0" title="恢复默认大小">${pct}%</button>
        <button type="button" data-zoom="1" title="放大示意图">＋</button>
        <button type="button" class="dg-del" data-dg-del="${esc(dg.id)}" title="删除这张示意图（不影响原题图）">✕</button>
      </div>`;
}
/* 行内图缩放时，把新宽度比例同步到所在 figures 块的 items[].w 权重 */
function syncFigureWeight(q, dgId, newWidth) {
  const tr = q && transcriptOf(q);
  if (!tr) return;
  const blocks = (editState && editState.qid === q.id && editState.kind === 'blocks' && transcriptView === 'transcript')
    ? editState.buf : tr.blocks;
  for (const b of blocks || []) if (b && b.type === 'figures') for (const it of (b.items || [])) {
    if (it && it.dg === dgId) it.w = Math.round(Number(newWidth) * 100);
  }
}
/* 题面图的完整 URL：文件名不变但内容被重裁覆盖过，必须带版本号（bytes 随每次覆盖更新），
   否则浏览器按 7 天缓存继续显示旧图（缩略图早就有 ?v=，所以出现「缩略图对、点开错」）。 */
function fullImgSrc(im) {
  if (!im || !im.file) return '';
  const v = encodeURIComponent(im.bytes || im.addedAt || '');
  return '/images/' + im.file + '?v=' + v + (TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '');
}
function ensureNat(im, cb) {
  const key = (im && im.file) || '';
  if (_natCache[key]) { cb(_natCache[key]); return; }
  const el = new Image();
  el.onload = () => { _natCache[key] = { w: el.naturalWidth, h: el.naturalHeight }; cb(_natCache[key]); };
  el.onerror = () => cb(null);
  el.src = fullImgSrc(im);
}

/* ---------------- 复制全文（富文本：文字 + 示意图） ----------------
   一键复制同时给出两种剪贴板格式：
     · text/html  —— 题干文字全宽在上、示意图在文字末尾之后右对齐，版式与转录区一致
     · text/plain —— 仍是原来的纯文字（粘到纯文本编辑器时保持干净）
   Word 粘贴读的是 CF_HTML，img 必须是它能取到的绝对地址：先把示意图按
   rect 裁成独立 PNG 交给服务端存成固定名副本，再用本机服务的 http 绝对 URL。
   ⚠ data: URI 内嵌图在很多 Word 版本里会变红叉，所以只作为最后兜底。
   CLIP_IMG_MODE 可切成 'file'（file:/// 本地路径）或 'data'（内嵌 base64）供实测对比。 */
const CLIP_IMG_MODE = 'http';

function cropDiagramPng(q, dg) {
  return new Promise((resolve) => {
    const im = (q.images || [])[dg.image || 0], r = dg.rect || {};
    if (!im || !r.w || !r.h) return resolve(null);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(r.w));
        c.height = Math.max(1, Math.round(r.h));
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/png'));
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = fullImgSrc(im);
  });
}

async function prepareClipImages(q, tr) {
  const bodyEl = $('#transcriptBody');
  const W = (bodyEl && bodyEl.clientWidth) || 1000;
  const out = [];
  const list = tr.diagrams || [];
  for (let i = 0; i < list.length; i++) {
    const dg = list[i], r = dg.rect || {};
    const dataUrl = await cropDiagramPng(q, dg);
    if (!dataUrl || !r.w || !r.h) continue;
    const dispW = Math.max(60, Math.round(W * Number(dg.width || 0.26)));
    const dispH = Math.max(1, Math.round(dispW * (r.h / r.w)));
    let src = dataUrl;
    if (CLIP_IMG_MODE !== 'data') {
      let info = null;
      try {
        info = await api('/api/clip-image', {
          method: 'POST',
          body: JSON.stringify({ qid: q.id, name: String(dg.id || ('dg' + (i + 1))), data: dataUrl })
        });
      } catch (e) { console.warn('裁剪图保存失败，退回内嵌图', e); }
      if (info && CLIP_IMG_MODE === 'file' && info.file) {
        src = encodeURI('file:///' + String(info.file).replace(/\\/g, '/'));
      } else if (info) {
        src = (info.absUrl || new URL(info.url, location.origin).href) + '?t=' + Date.now();
      }
    }
    out.push({
      id: dg.id, src, dispW, dispH,
      w: Math.round((Number(dg.width) || 0.26) * 100),
      aspect: r.h / r.w,
      label: String(dg.label || '示意图')
    });
  }
  return out;
}

/* 纯文本里的 ASCII 角标（W_A / Ek_A / W_f / h_A）只在「复制到 Word 的富文本」里
   渲染成 <sub>：页面、state.json、text/plain 一律保持 W_A 字面。
   ⚠ 先 esc 再补固定标签，标签内容只能是字母数字，不会引入用户 HTML。
   窄模式 = 1~3 个字母 + 下划线 + 1~2 位字母/数字，且两侧是词边界；
   题号 q_20261108_… 这种长数字串不会被误伤。 */
const ANALYSIS_RICH_STYLE = "font-family:'宋体',SimSun,'Times New Roman',serif;font-size:11pt;line-height:1.7;color:#222;";
function htmlSubscripts(s) {
  // 降级路径（formula.js 未加载时兜底）：规则与 formula.js 的 scripts() 保持一致
  // —— 数字下标 → 上标 → 下划线，且【生成信息】尾注整段不处理；
  // 公式片段（\frac / \sqrt）仍依赖 formula.js，这里不处理。
  const NUM = /(?<![A-Za-z_\u4e00-\u9fa5])(?!(?:sin|cos|tan|cot|sec|csc|log|ln|lg|arc)[0-9])([A-Za-z]{1,3})([0-9])(?![0-9A-Za-z_.])/g;
  const SUP = /\^(\{[^{}]*\}|\([^()]*\)|[+\-−]?[0-9]+(?:\.[0-9]+)?|[A-Za-z])/g;
  const SUB = /(?<![A-Za-z_\u4e00-\u9fa5])([A-Za-z\u0391-\u03c9]{1,3})_((?:[0-9]{1,2}(?![0-9_])|[\u4e00-\u9fa5]{1,2}[0-9]{0,2}(?![0-9_])|[A-Za-z]{1,6}[0-9]{1,2}(?![A-Za-z0-9_])|[A-Za-z]{1,6}(?![A-Za-z0-9_])|[\u2160-\u217f]|[⊥∥∠△]))/g;
  const one = (line) => line
    .replace(NUM, (_m, b, d) => b + '<sub style="vertical-align:sub;font-size:9pt;mso-text-raise:-1pt">' + d + '</sub>')
    .replace(SUP, (_m, g) => '<sup style="vertical-align:super;font-size:9pt;mso-text-raise:1pt">' +
      g.replace(/^[\{(]/, '').replace(/[\)\}]$/, '') + '</sup>')
    .replace(SUB, (_m, b, sub) => b + '<sub style="vertical-align:sub;font-size:9pt;mso-text-raise:-1pt">' + sub + '</sub>');
  const lines = String(s).split('\n');
  const cut = lines.findIndex((l) => /^\s*【生成信息】/.test(l));
  if (cut < 0) return lines.map(one).join('\n');
  return lines.slice(0, cut).map(one).join('\n') + '\n' + lines.slice(cut).join('\n');
}
/* 复制到 Word 的一行文字：公式片段 → 高清 PNG <img>，普通文本保留换行 / 角标 <sub> */
function richLine(s) { return window.Formula ? Formula.renderWord(s) : htmlSubscripts(esc(s).replace(/\n/g, '<br>')); }

function transcriptRichHtml(tr, clips) {
  const base = ANALYSIS_RICH_STYLE;
  const clipById = new Map(clips.map((c) => [c.id, c]));
  const used = new Set();
  let body = '';
  // Word A4 默认正文宽约 15.5–16cm（96dpi 约 600px）：图组按这个基准分配宽度，保证一行不换行
  const WORD_CONTENT_W = 600, WORD_GAP_PX = 8;
  for (const b of tr.blocks || []) {
    if (!b) continue;
    if (b.type === 'figures') {
      const its = (b.items || []).map((it) => {
        const c = clipById.get(it.dg);
        if (!c) return null;
        used.add(it.dg);
        const weight = Number(it.w) > 0 ? Number(it.w) : (Number(c.w) || 26);
        return { it, c, weight };
      }).filter(Boolean);
      if (!its.length) continue;
      const totalGap = WORD_GAP_PX * Math.max(0, its.length - 1);
      const sumW = its.reduce((a, x) => a + x.weight, 0) || 1;
      const cells = its.map(({ it, c, weight }) => {
        const pct = (weight / sumW * 100).toFixed(2);
        const w = Math.max(40, Math.round((WORD_CONTENT_W - totalGap) * weight / sumW));
        const h = Math.max(1, Math.round(w * (Number(c.aspect) || 1)));
        const cap = it.caption
          ? `<div style="margin-top:3pt;text-align:center;font-size:10pt;color:#333;${base}">${esc(it.caption)}</div>` : '';
        return `<td style="width:${pct}%;text-align:center;vertical-align:bottom;padding:0 3px;">` +
          `<img src="${esc(c.src)}" width="${w}" height="${h}" style="width:${w}px;height:${h}px;border:0;" alt="${esc(c.label || it.dg)}">${cap}</td>`;
      }).join('');
      body += `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;table-layout:fixed;margin:8pt 0 8pt;"><tr>${cells}</tr></table>`;
      continue;
    }
    if (b.type === 'options') {
      const items = (b.items || []).map(String);
      const htmls = items.map(richLine);
      if (optionsLayout(items) === 'row') {
        body += `<p style="margin:0 0 6pt;${base}">${htmls.join('&nbsp;&nbsp;&nbsp;&nbsp;')}</p>`;
      } else {
        body += htmls.map((s) => `<p style="margin:0 0 4pt;padding-left:1.6em;${base}">${s}</p>`).join('');
      }
    } else {
      const sub = b.type === 'sub' ? 'padding-left:1.6em;' : '';
      body += `<p style="margin:0 0 6pt;${sub}${base}">${richLine(b.text || '')}</p>`;
    }
  }
  // 未放入图组的浮动示意图：仍放在所有文字之后、右对齐（兼容旧题）
  for (const c of clips) {
    if (c.id && used.has(c.id)) continue;
    body += `<p style="margin:10pt 0 0;text-align:right;${base}"><img src="${esc(c.src)}" width="${c.dispW}" height="${c.dispH}" style="width:${c.dispW}px;height:${c.dispH}px;border:0;" alt="${esc(c.label)}"></p>`;
  }
  return `<html><head><meta charset="utf-8"></head><body style="${base}">${body}</body></html>`;
}

/* 用真实 DOM 选区让浏览器自己序列化剪贴板：Chromium 会生成结构完整的 CF_HTML
   （<sub> 与内联样式都保留），并同时写出 CF_UNICODETEXT / RTF —— Word 对这份最兼容。
   异步 ClipboardItem 只写 text/html + text/plain，某些 Word 版本会只取纯文本，
   于是下角标退化成 m_A 字面。两条都试：先写 API，再用选区覆盖，失败互不影响。 */
function legacySelectionCopy(html) {
  const holder = document.createElement('div');
  holder.contentEditable = 'true';
  holder.style.cssText = 'position:fixed;left:0;top:0;opacity:0;pointer-events:none;z-index:-1;max-width:900px;';
  const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  holder.innerHTML = m ? m[1] : html;
  document.body.appendChild(holder);
  const range = document.createRange();
  range.selectNodeContents(holder);
  const sel = window.getSelection();
  const hadRanges = sel.rangeCount;
  const saved = hadRanges ? sel.getRangeAt(0).cloneRange() : null;
  sel.removeAllRanges(); sel.addRange(range);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { }
  sel.removeAllRanges();
  if (saved) sel.addRange(saved);   // 不破坏用户原本的选区
  holder.remove();
  return ok;
}

async function copyRichToClipboard(html, plain) {
  let apiOk = false;
  if (navigator.clipboard && window.ClipboardItem) {
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' })
      })]);
      apiOk = true;
    } catch (e) { console.warn('异步富文本写入失败，改用选区复制', e); }
  }
  // 有焦点时选区复制会成功并覆盖成浏览器原生 CF_HTML；失败则保留上面那份富文本
  try {
    if (legacySelectionCopy(html)) return true;
  } catch (e) { console.warn('选区复制失败，保留异步写入结果', e); }
  return apiOk;
}
/* 示意图默认停靠在「题干右侧下方」：题干文字保持全宽排版，完全不因图而换行避让；
   图落在文字末尾之下的留白里、靠右对齐，版式接近试卷原图。
   - dg.manual = 用户手动拖过 → 尊重其自定义坐标，不再归位；双击示意图可清掉标记复位。
   - .tr-diagram 是 absolute，不撑开滚动区，所以给 .tr-text 预留 paddingBottom 容纳图。
   - 自动停靠位置只作用于 DOM，不写回 dg.pos，避免把布局结果固化进 state.json。 */
/* ---------------- 试题篮：导出可编辑 Word（.docx） ----------------
   不依赖第三方库：浏览器内生成一个最小 OOXML 包（zip 用 store 不压缩，Word/WPS 可打开编辑）。
   - 题号按试题篮顺序 1．2．3．…，并抹掉转录第一段开头的原题号（如 12． / 1. / 1、）；
   - 内容来自转录区：文字 / 小问 / 选项（公式走 Formula.renderWord → PNG 内嵌，角标转真下标）；
     行内图组输出成单行无边框表格（横排），未分组的浮动示意图放本题末尾右对齐；
   - 每题之间空一个空白行；图片全部内嵌进 docx，不依赖本地服务地址。 */
function stripOrigQuestionNo(text) {
  return String(text == null ? '' : text).replace(/^\s*(?:第\s*[0-9０-９]{1,3}\s*题\s*[．.、:：]?\s*|[0-9０-９]{1,3}\s*[．.、:：]\s*)/, '');
}
function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}
function docxDataUrlBytes(dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!m) return null;
  let ext = m[1].toLowerCase();
  if (ext === 'jpeg') ext = 'jpg';
  if (!['png', 'jpg', 'gif'].includes(ext)) return null;
  try {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, ext };
  } catch { return null; }
}
function docxTextRun(text, opts = {}) {
  let rPr = '';
  if (opts.sub || opts.sup) {
    rPr = `<w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/><w:vertAlign w:val="${opts.sub ? 'subscript' : 'superscript'}"/></w:rPr>`;
  }
  return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
}
function docxImageRun(relId, pxW, pxH, idNum, name) {
  const cx = Math.max(1, Math.round(pxW * 9525));
  const cy = Math.max(1, Math.round(pxH * 9525));
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${idNum}" name="Picture ${idNum}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${idNum}" name="${xmlEsc(name)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}
function docxParagraph(runsXml, opts = {}) {
  // CT_PPr 顺序：spacing → ind → jc（顺序错了 Word 会弹「内容需要修复」）
  const pPr = [];
  if (opts.indent) pPr.push(`<w:ind w:left="${opts.indent}"/>`);
  if (opts.align) pPr.push(`<w:jc w:val="${opts.align}"/>`);
  return `<w:p>${pPr.length ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''}${runsXml || ''}</w:p>`;
}
function makeDocxMedia() {
  const media = [];
  let n = 0;
  return {
    media,
    add(dataUrl, pxW, pxH) {
      const d = docxDataUrlBytes(dataUrl);
      if (!d) return null;
      n += 1;
      const storedExt = d.ext === 'jpg' ? 'jpeg' : d.ext;
      const name = `image${n}.${storedExt}`;
      const relId = `rIdImg${n}`;
      media.push({ name, relId, bytes: d.bytes });
      return { relId, id: n, name, pxW, pxH };
    }
  };
}
function richLineToDocxRuns(raw, media) {
  let html;
  try {
    html = window.Formula ? Formula.renderWord(String(raw == null ? '' : raw)) : xmlEsc(String(raw == null ? '' : raw)).replace(/\n/g, '<br>');
  } catch {
    html = xmlEsc(String(raw == null ? '' : raw)).replace(/\n/g, '<br>');
  }
  const box = document.createElement('div');
  box.innerHTML = html;
  const out = [];
  const walk = (node, st) => {
    if (node.nodeType === 3) {
      const t = node.nodeValue || '';
      if (t) out.push(docxTextRun(t, st));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') { out.push('<w:r><w:br/></w:r>'); return; }
    if (tag === 'img') {
      const src = node.getAttribute('src') || '';
      const w = Number(node.getAttribute('width')) || 24;
      const h = Number(node.getAttribute('height')) || 16;
      const m = media.add(src, w, h);
      if (m) out.push(docxImageRun(m.relId, w, h, m.id, m.name));
      return;
    }
    const st2 = (tag === 'sub' || tag === 'sup') ? { sub: tag === 'sub', sup: tag === 'sup' } : st;
    if (tag === 'tr') {
      for (const ch of node.childNodes) walk(ch, st2);
      out.push('<w:r><w:br/></w:r>');
      return;
    }
    if (tag === 'td') {
      const p = node.parentElement;
      if (p && p.children.length > 1 && node !== p.firstElementChild) out.push(docxTextRun('  ', st2));
      for (const ch of node.childNodes) walk(ch, st2);
      return;
    }
    for (const ch of node.childNodes) walk(ch, st2);
  };
  walk(box, {});
  return out.join('');
}
function docxFigureTable(items, media) {
  const PAGE_CONTENT_TWIPS = 9638;   // A4 宽 11906 - 左右边距 1134×2
  const PAGE_CONTENT_PX = 640;
  const GAP_PX = 8;
  const n = items.length;
  const sumW = items.reduce((a, x) => a + (Number(x.weight) > 0 ? Number(x.weight) : 26), 0) || 1;
  const avail = PAGE_CONTENT_PX - GAP_PX * Math.max(0, n - 1);
  let cols = '', cells = '';
  for (const it of items) {
    const weight = Number(it.weight) > 0 ? Number(it.weight) : 26;
    const cellW = Math.max(400, Math.round(PAGE_CONTENT_TWIPS * weight / sumW));
    cols += `<w:gridCol w:w="${cellW}"/>`;
    const pxW = Math.max(30, Math.round(avail * weight / sumW));
    const pxH = Math.max(10, Math.round(pxW * (Number(it.aspect) || 1)));
    const m = media.add(it.dataUrl, pxW, pxH);
    let cellBody = '';
    if (m) cellBody += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${docxImageRun(m.relId, pxW, pxH, m.id, m.name)}</w:p>`;
    if (it.caption) cellBody += `<w:p><w:pPr><w:spacing w:before="20" w:after="20" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${docxTextRun(it.caption)}</w:p>`;
    if (!cellBody) cellBody = '<w:p/>';
    cells += `<w:tc><w:tcPr><w:tcW w:w="${cellW}" w:type="dxa"/><w:tcMar><w:left w:w="20" w:type="dxa"/><w:right w:w="20" w:type="dxa"/></w:tcMar><w:vAlign w:val="bottom"/></w:tcPr>${cellBody}</w:tc>`;
  }
  return `<w:tbl><w:tblPr><w:tblW w:w="${PAGE_CONTENT_TWIPS}" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders><w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/><w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/><w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/><w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/><w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/><w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/></w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${cols}</w:tblGrid><w:tr>${cells}</w:tr></w:tbl>`;
}
let _docxCrcTable = null;
function docxCrc32(bytes) {
  if (!_docxCrcTable) {
    _docxCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); _docxCrcTable[n] = c >>> 0; }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = _docxCrcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function docxZip(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((Math.floor(now.getSeconds() / 2)) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = f.data instanceof Uint8Array ? f.data : enc.encode(String(f.data));
    const crc = docxCrc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0, true); dv.setUint16(8, 0, true);
    dv.setUint16(10, dosTime, true); dv.setUint16(12, dosDate, true); dv.setUint32(14, crc, true);
    dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true);
    dv.setUint16(26, nameBytes.length, true); dv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, data);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true); cv.setUint16(10, 0, true); cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + data.length;
  }
  let centralSize = 0; for (const c of centralParts) centralSize += c.length;
  const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, 0, true);
  const out = new Uint8Array(offset + centralSize + eocd.length);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const c of centralParts) { out.set(c, pos); pos += c.length; }
  out.set(eocd, pos);
  return out;
}
async function buildCartDocx() {
  pruneCart();
  const qs = cart.map((id) => qById(id)).filter(Boolean);
  if (!qs.length) throw new Error('试题篮是空的');
  const media = makeDocxMedia();
  let bodyXml = '';
  for (let qi = 0; qi < qs.length; qi++) {
    const q = qs[qi];
    const tr = transcriptOf(q);
    const qNo = qi + 1;
    let numberPlaced = false;
    if (!tr) {
      bodyXml += docxParagraph(docxTextRun(`${qNo}．`) + richLineToDocxRuns(displayName(q), media));
    } else {
      const imgs = new Map();
      for (const dg of (tr.diagrams || [])) {
        const r = dg.rect || {};
        if (!r.w || !r.h) continue;
        let dataUrl = null;
        try { dataUrl = await cropDiagramPng(q, dg); } catch { }
        if (dataUrl) imgs.set(dg.id, { dataUrl, aspect: r.h / r.w, width: Number(dg.width) || 0.26 });
      }
      const refIds = new Set();
      let firstTextSeen = false;
      for (const b of (tr.blocks || [])) {
        if (!b) continue;
        if (b.type === 'figures') {
          const items = (b.items || []).map((it) => {
            const info = imgs.get(it.dg); if (!info) return null;
            refIds.add(it.dg);
            const weight = Number(it.w) > 0 ? Number(it.w) : Math.round(info.width * 100);
            return { dataUrl: info.dataUrl, aspect: info.aspect, weight, caption: it.caption || '' };
          }).filter(Boolean);
          if (items.length) {
            if (!numberPlaced) { bodyXml += docxParagraph(docxTextRun(`${qNo}．`)); numberPlaced = true; }
            bodyXml += docxFigureTable(items, media);
          }
          continue;
        }
        if (b.type === 'options') {
          const items = (b.items || []).map(String);
          if (optionsLayout(items) === 'row') {
            const runs = items.map((s, i) => (i ? docxTextRun('　　') : '') + richLineToDocxRuns(s, media)).join('');
            let prefix = '';
            if (!numberPlaced) { prefix = docxTextRun(`${qNo}．`); numberPlaced = true; }
            bodyXml += docxParagraph(prefix + runs, { indent: 340 });
          } else {
            for (let i = 0; i < items.length; i++) {
              let prefix = '';
              if (i === 0 && !numberPlaced) { prefix = docxTextRun(`${qNo}．`); numberPlaced = true; }
              bodyXml += docxParagraph(prefix + richLineToDocxRuns(items[i], media), { indent: 340 });
            }
          }
          continue;
        }
        let text = String(b.text || '');
        if (b.type === 'text' && !firstTextSeen) { text = stripOrigQuestionNo(text); firstTextSeen = true; }
        let prefix = '';
        if (!numberPlaced) { prefix = `${qNo}．`; numberPlaced = true; }
        const runs = (prefix ? docxTextRun(prefix) : '') + richLineToDocxRuns(text, media);
        bodyXml += docxParagraph(runs, b.type === 'sub' ? { indent: 340 } : {});
      }
      if (!numberPlaced) bodyXml += docxParagraph(docxTextRun(`${qNo}．`));
      for (const dg of (tr.diagrams || [])) {
        if (refIds.has(dg.id)) continue;
        const info = imgs.get(dg.id); if (!info) continue;
        const w = Math.max(60, Math.round(640 * info.width));
        const h = Math.max(10, Math.round(w * info.aspect));
        const m = media.add(info.dataUrl, w, h);
        if (m) bodyXml += docxParagraph(docxImageRun(m.relId, w, h, m.id, m.name), { align: 'right' });
      }
    }
    if (qi < qs.length - 1) bodyXml += '<w:p/>';   // 每题之间空一个空白行
  }
  const enc = new TextEncoder();
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const imgRels = media.media.map((m) => `<Relationship Id="${m.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`).join('');
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${imgRels}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="80" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults></w:styles>`;
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${bodyXml}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const files = [
    { name: '[Content_Types].xml', data: enc.encode(contentTypes) },
    { name: '_rels/.rels', data: enc.encode(rootRels) },
    { name: 'word/document.xml', data: enc.encode(docXml) },
    { name: 'word/_rels/document.xml.rels', data: enc.encode(docRels) },
    { name: 'word/styles.xml', data: enc.encode(styles) },
  ];
  for (const m of media.media) files.push({ name: 'word/media/' + m.name, data: m.bytes });
  return docxZip(files);
}
async function exportCartToDocx() {
  if (!cart.length) { toast('试题篮是空的，先把题目加入进来'); return; }
  if (editState) commitTextEdit();   // 正在编辑的转录文字先提交，导出的是最新内容
  const btn = $('#cartExport');
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
  try {
    const bytes = await buildCartDocx();
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fname = `物理试卷_${cart.length}题_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.docx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast(`已导出 Word：${fname}（${cart.length} 题，按试题篮顺序编号）`, 5000);
  } catch (e) {
    console.error('[导出Word] 失败', e);
    toast('导出失败：' + (e && e.message ? e.message : e), 6000);
  } finally {
    if (btn) { btn.textContent = oldText || '导出 Word'; btn.disabled = !cart.length; }
  }
}

let layoutSeq = 0;
function layoutAllDiagrams(q) {
  const body = $('#transcriptBody'), tr = transcriptOf(q);
  if (!body || !tr) return;
  const W = body.clientWidth;
  if (!W) return;
  const seq = ++layoutSeq;
  const text = body.querySelector('.tr-text');
  if (text) {
    text.style.paddingRight = '';
    text.style.paddingBottom = '';
    text.style.minHeight = '';
  }
  const blocks = (editState && editState.qid === q.id && editState.kind === 'blocks' && transcriptView === 'transcript')
    ? editState.buf : (tr.blocks || []);
  const jobs = (tr.diagrams || []).map((dg) => new Promise((resolve) => {
    const el = body.querySelector('.tr-diagram[data-dg="' + CSS.escape(String(dg.id)) + '"]');
    const im = (q.images || [])[dg.image || 0], r = dg.rect || {};
    if (!el || !im || !r.w || !r.h) return resolve(null);
    ensureNat(im, (nat) => {
      if (!nat) return resolve(null);
      const inline = el.classList.contains('tr-fig-item');
      const dispW = Math.max(60, W * Number(dg.width || 0.26));
      const dispH = dispW * (r.h / r.w);
      resolve({ dg, el, im, r, nat, dispW, dispH, inline });
    });
  }));
  Promise.all(jobs).then((items) => {
    if (seq !== layoutSeq) return;              // 已有更新的布局请求，丢弃本次结果
    const valid = items.filter(Boolean);
    if (!valid.length) return;
    const applyBg = (v, dispW, dispH) => {
      const scale = dispW / v.r.w;
      v.el.style.width = dispW + 'px';
      if (v.inline) v.el.style.height = 'auto';
      else v.el.style.height = dispH + 'px';
      const box = v.el.querySelector('.dg-img');
      if (!box) return;
      box.style.width = '100%';
      box.style.height = Math.round(dispH) + 'px';
      box.style.backgroundImage = 'url("' + fullImgSrc(v.im) + '")';
      box.style.backgroundSize = (v.nat.w * scale) + 'px ' + (v.nat.h * scale) + 'px';
      box.style.backgroundPosition = '-' + (v.r.x * scale) + 'px -' + (v.r.y * scale) + 'px';
    };
    // 1) 行内图组：按 items[].w 权重把该行可用宽度分给各图，始终一行；窄屏等比缩小
    for (const rowEl of $$('#transcriptBody .tr-figures')) {
      const bi = Number(rowEl.dataset.figBlock);
      const blk = blocks[bi];
      if (!blk || blk.type !== 'figures') continue;
      const rowItems = [];
      for (const it of (blk.items || [])) {
        const v = valid.find((x) => x.inline && x.dg.id === it.dg);
        if (!v) continue;
        const weight = Number(it.w) > 0 ? Number(it.w) : Math.max(1, Math.round((Number(v.dg.width) || DG_ZOOM_DEFAULT) * 100));
        rowItems.push({ v, weight });
      }
      if (!rowItems.length) continue;
      const gap = parseFloat(getComputedStyle(rowEl).columnGap) || 12;
      const rowW = rowEl.clientWidth || W;
      const avail = Math.max(40, rowW - gap * Math.max(0, rowItems.length - 1));
      const sumW = rowItems.reduce((a, x) => a + x.weight, 0) || 1;
      for (const { v, weight } of rowItems) {
        const dw = Math.max(24, Math.floor(avail * weight / sumW));
        const dh = dw * (v.r.h / v.r.w);
        applyBg(v, dw, dh);
      }
    }
    // 2) 浮动示意图（未被任何图组引用的图）：保持原「文字全宽、图在右下」逻辑
    const floating = valid.filter((v) => !v.inline);
    if (!floating.length) return;
    const PAD_X = 16, PAD_TOP = 14, GAP = 14;
    const stackH = floating.reduce((a, v) => a + v.dispH + GAP, 0);
    const textH = text ? text.offsetHeight : 0;   // 必须在加 paddingBottom 之前读
    for (const v of floating) applyBg(v, v.dispW, v.dispH);
    if (text) text.style.paddingBottom = (stackH + GAP) + 'px';  // 撑开题干下方的空白，容纳浮层
    const W2 = body.clientWidth;                // 上面的留白可能让垂直滚动条出现，宽度会缩 ~15px
    const baseY = PAD_TOP + textH + GAP;        // 紧接题干最后一行之下
    let off = 0;
    for (const v of floating) {
      let left, top;
      if (v.dg.manual) {
        const p = v.dg.pos || {};
        left = p.unit === 'px' ? (Number(p.x) || 0) : Number(p.x ?? 0.6) * W2;
        top = p.unit === 'px' ? (Number(p.y) || 0) : Number(p.y ?? 0.12) * (body.clientHeight || 0);
        // ⭐ 用户「本次在网页上亲手拖过」（userPlaced）的位置要完全尊重，只防拖出可视区。
        // 只有版式改成「文字全宽、图在右下」之前遗留的老 manual 坐标才抬到题干下方，
        // 否则每次重渲染都把 top 拉回 baseY，表现就是「保存后图片跳回原位 / 向下偏移」。
        left = Math.max(0, Math.min(left, W2 - PAD_X - v.dispW));
        top = v.dg.userPlaced ? Math.max(0, top) : Math.max(top, baseY);
        // 修正后的坐标写回数据，保证 DOM 与 state.json 一致（不标脏：这是派生值，不是用户新改动）
        if (v.dg.userPlaced && (v.dg.pos?.x !== left || v.dg.pos?.y !== top)) {
          v.dg.pos = { unit: 'px', x: left, y: top };
        }
      } else {
        left = W2 - PAD_X - v.dispW;            // 靠右（按实际可用宽度，避开滚动条）
        top = baseY + off;                      // 多张图依次往下堆
      }
      v.el.style.left = left + 'px';
      v.el.style.top = top + 'px';
      off += v.dispH + GAP;
    }
    // 手动拖到更下方时，也要把滚动区撑到能看见整张图
    const maxBottom = Math.max(...floating.map((v) => parseFloat(v.el.style.top) + v.dispH));
    const needPad = Math.max(stackH + GAP, maxBottom - PAD_TOP - textH + GAP);
    if (text) text.style.paddingBottom = Math.ceil(needPad) + 'px';
  });
}
function bindDiagramDrag(el, q, dg) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.detail >= 2) return;   // 双击的第二次不要启动拖动
    const body = $('#transcriptBody');
    const sx = e.clientX, sy = e.clientY;
    const ox = parseFloat(el.style.left) || 0, oy = parseFloat(el.style.top) || 0;
    let started = false, longTimer = null;

    // ★ 触屏：长按 400ms 才进入拖拽，期间手指滑动交给页面滚动（防误触把图拖走）
    const touch = e.pointerType === 'touch';
    if (touch) {
      longTimer = setTimeout(() => {
        longTimer = null; started = true;
        el.classList.add('dragging');
        try { el.setPointerCapture(e.pointerId); } catch { }
        const ghost = document.createElement('div');
        ghost.className = 'tr-ghost';
        ghost.id = 'dragGhost';
        ghost.style.left = el.style.left; ghost.style.top = el.style.top;
        ghost.style.width = el.style.width; ghost.style.height = el.style.height;
        body.appendChild(ghost);
        if (navigator.vibrate) navigator.vibrate(12);   // 轻微震动提示「已进入拖拽」
      }, 400);
    } else {
      e.preventDefault(); started = true;
      el.classList.add('dragging');
      try { el.setPointerCapture(e.pointerId); } catch { }
      const ghost = document.createElement('div');
      ghost.className = 'tr-ghost'; ghost.id = 'dragGhost';
      ghost.style.left = el.style.left; ghost.style.top = el.style.top;
      ghost.style.width = el.style.width; ghost.style.height = el.style.height;
      body.appendChild(ghost);
    }

    const move = (ev) => {
      if (touch && !started) {
        // 长按还没到就滑动了 → 取消拖拽意图，让页面正常滚动
        if (Math.abs(ev.clientX - sx) > 8 || Math.abs(ev.clientY - sy) > 8) {
          clearTimeout(longTimer); longTimer = null;
          cleanup();
        }
        return;
      }
      if (!started) return;
      ev.preventDefault();
      el.style.left = (ox + ev.clientX - sx) + 'px';
      el.style.top = (oy + ev.clientY - sy) + 'px';
    };
    const finish = (ev) => {
      clearTimeout(longTimer); longTimer = null;
      if (!started) { cleanup(); return; }
      dg.pos = { unit: 'px', x: parseFloat(el.style.left) || 0, y: parseFloat(el.style.top) || 0 };
      dg.manual = true; dg.userPlaced = true;
      markDirty();
      cleanup();
    };
    const cleanup = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', finish);
      el.removeEventListener('pointercancel', finish);
      try { el.releasePointerCapture(e.pointerId); } catch { }
      el.classList.remove('dragging');
      const g = document.getElementById('dragGhost'); if (g) g.remove();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
  });
  el.title = '拖动可自由摆放 · 双击复位到题干右下 · 鼠标悬停可 ＋/－ 缩放';
  el.addEventListener('dblclick', () => {
    delete dg.manual;
    delete dg.userPlaced;             // 复位回自动「题干右下」
    markDirty();
    layoutAllDiagrams(q);
  });
}

/* ---------------- 示意图缩放（2026-11-14） ----------------
   有些题的源图分辨率低，裁出来的示意图本身像素就少，重新框选也救不回来。
   这里只调「显示比例」dg.width（相对转录区栏宽），不碰原图字节、裁框 rect、
   也不改磁盘上的裁剪图 —— 放大是纯渲染，保存到 state.json 的是这一个数字。
   ＋/－ 按 1.2 倍步进，范围 8%～100%；中间显示当前比例，点它回到默认 26%。
   手动缩放与拖动摆放共用一套保存机制（markDirty → 点「保存」/切题时落盘）。 */
const DG_ZOOM_MIN = 0.08, DG_ZOOM_MAX = 1, DG_ZOOM_STEP = 1.2, DG_ZOOM_DEFAULT = 0.26;
function bindDiagramZoom(el, q, dg) {
  const bar = el.querySelector('.dg-zoom');
  if (!bar) return;
  const val = bar.querySelector('.dg-zoom-val');
  const show = () => {
    if (val) val.textContent = Math.round((Number(dg.width) || DG_ZOOM_DEFAULT) * 100) + '%';
  };
  // 工具条在图块内部：不拦住的话，pointerdown 会冒泡启动拖动，连点两次还会触发「双击复位」
  bar.addEventListener('pointerdown', (e) => e.stopPropagation());
  bar.addEventListener('dblclick', (e) => e.stopPropagation());
  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-zoom]');
    if (!btn) return;
    e.stopPropagation();
    const dir = Number(btn.dataset.zoom);
    const cur = Number(dg.width) || DG_ZOOM_DEFAULT;
    let next = dir === 0 ? DG_ZOOM_DEFAULT : cur * (dir > 0 ? DG_ZOOM_STEP : 1 / DG_ZOOM_STEP);
    next = Math.min(DG_ZOOM_MAX, Math.max(DG_ZOOM_MIN, Math.round(next * 1000) / 1000));
    if (Math.abs(next - cur) < 0.001) { toast(dir > 0 ? '已经放到最大了' : '已经缩到最小了', 1600); return; }
    dg.width = next;
    show();
    if (el.classList.contains('tr-fig-item')) syncFigureWeight(q, dg.id, next);
    markDirty();
    layoutAllDiagrams(q);   // 重算图块尺寸、文字下方留白，以及靠右对齐的位置
  });
  show();
}
/* ---------------- 答案解析视图 ----------------
   同一个 #transcriptBody 在「转录内容 / 答案解析」之间切换。
   解析文字存 custom.analyses[]（多页，每页独立）；答案截图复用 images[] 里
   role=answer 的条目，并用 im.page 记归属页，切页只显示本页的图。 */
let transcriptView = 'transcript';

/* ---------------- 多份答案解析（唯一真相源 = custom.analyses[]） ----------------
   每页 { id, text, updatedAt, basedOn }；custom.activeAnalysis 记当前页 id。
   UI 的「第 N 页」= 数组下标 + 1；页 id 用 p1/p2… 递增且删页不回收，
   这样删掉中间一页也不会让 images[].page（答案截图归属）指错页。
   0 页 = 还没有解析，解析栏显示空态 + 「＋ 新增页」，与刚上传的题一致。 */
function analysesOf(q) {
  const a = q && q.custom && q.custom.analyses;
  return Array.isArray(a) ? a : [];
}
function nextPageId(q) {
  let mx = 0;
  for (const p of analysesOf(q)) {
    const n = Number(String(p.id || '').replace(/^p/, ''));
    if (Number.isFinite(n) && n > mx) mx = n;
  }
  return 'p' + (mx + 1);
}
function activePage(q) {
  const arr = analysesOf(q);
  if (!arr.length) return null;
  const id = (q.custom || {}).activeAnalysis;
  return arr.find((p) => p.id === id) || arr[0];
}
function activePageNo(q) {
  const arr = analysesOf(q), pg = activePage(q);
  return pg ? arr.indexOf(pg) + 1 : 0;
}
function hasAnyAnalysis(q) {
  return analysesOf(q).some((p) => String(p.text || '').trim());
}
function pageAnswerImages(q, pg) {
  const id = (pg && pg.id) || 'p1';
  return (q.images || []).map((im, i) => ({ im, i }))
    .filter(({ im }) => im && im.role === 'answer' && (im.page || 'p1') === id);
}
function setActivePage(q, id) {
  q.custom = q.custom || {};
  q.custom.activeAnalysis = id;
  markDirty();
}
/* 0 页时自动补一个空白页：编辑、上传答案图、AI 写入都不需要用户先手动点＋ */
function ensurePage(q) {
  const pg0 = activePage(q);
  if (pg0) return pg0;
  q.custom = q.custom || {};
  const arr = analysesOf(q);
  q.custom.analyses = arr;
  const at = new Date().toISOString();
  const pg = {
    id: nextPageId(q), text: '', updatedAt: at,
    basedOn: { version: Number(((q.custom.transcript || {}).version)) || 1, at }
  };
  arr.push(pg);
  setActivePage(q, pg.id);
  return pg;
}
/* 手动新增一页空白解析：0 页时补第 1 页，否则追加。页 id 不回收。 */
function addAnalysisPage(q) {
  if (!analysesOf(q).length) return ensurePage(q);
  q.custom = q.custom || {};
  const arr = analysesOf(q);
  const at = new Date().toISOString();
  const pg = {
    id: nextPageId(q), text: '', updatedAt: at,
    basedOn: { version: Number(((q.custom.transcript || {}).version)) || 1, at }
  };
  arr.push(pg);
  setActivePage(q, pg.id);
  return pg;
}

/* ---------------- 网页内直接编辑（转录文字 / 解析文字） ----------------
   展示态只读、文字可选中；点顶部「✎ 编辑」或双击文字区进入编辑态。
   ★ 编辑期间只写 editState.buf（临时缓冲），不碰 S —— 「取消」完全干净；
     而 renderTranscript 在任何重渲染（切视图、上传答案图、SSE、窗口缩放）时
     都从 buf 恢复，正在输入的内容不会丢。
   ★ 落盘统一走 commitTextEdit()：写回 q.custom + markDirty + 退出编辑态。
     保存 / 切题 / 关闭 / 复制全文 / 切视图前自动提交，等价于点「完成」。
   ★ 转录按「段落块」编辑（题干 / 小问 / 选项组），保留 blocks 结构，
     这样复制全文的分段、选项四等分、示意图右下定位都不会被破坏。 */
let editState = null;   // { qid, view, kind:'blocks'|'analysis', pageId, buf }
let editLayoutTimer = null;

function startTextEdit() {
  const q = curQ();
  if (!q) { toast('请先打开一道题'); return; }
  if (transcriptView === 'analysis') {
    const pg = ensurePage(q);
    editState = { qid: q.id, view: 'analysis', kind: 'analysis', pageId: pg.id, buf: String(pg.text || '') };
  } else {
    const tr = transcriptOf(q);
    const blocks = tr && (tr.blocks || []).length
      ? (tr.blocks || []).map((b) => JSON.parse(JSON.stringify(b)))
      : [{ type: 'text', text: '' }];
    editState = { qid: q.id, view: 'transcript', kind: 'blocks', buf: blocks };
  }
  renderTranscript(q);
  updateTranscriptHead();
  requestAnimationFrame(() => {
    const el = $('#transcriptBody .tr-edit-input, #transcriptBody .tr-analysis-editor');
    if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch { } }
  });
}
function normalizeEditBlocks(buf) {
  const out = [];
  for (const b of buf || []) {
    if (b && b.type === 'figures') {
      const items = (b.items || []).filter((it) => it && it.dg).map((it) => {
        const o = { dg: String(it.dg) };
        if (Number(it.w) > 0) o.w = Number(it.w);
        if (it.caption != null && String(it.caption).trim() !== '') o.caption = String(it.caption);
        return o;
      });
      if (items.length) out.push({ type: 'figures', align: ['left', 'center', 'right'].includes(b.align) ? b.align : 'center', items });
      continue;
    }
    const type = (b.type === 'options' || b.type === 'sub') ? b.type : 'text';
    if (type === 'options') {
      const items = (b.items || []).map(String).filter((s) => s.trim() !== '');
      if (items.length) out.push({ type: 'options', items });
    } else {
      const text = String(b.text || '');
      if (text.trim() !== '') out.push({ type, text });
    }
  }
  return out;
}
/* 把编辑区当前 DOM 全量同步回缓冲：任何重渲染都能从 buf 复原 */
function syncBufFromEditor() {
  if (!editState) return;
  const ta = $('#transcriptBody .tr-analysis-editor');
  const rows = $$('#transcriptBody .tr-edit-row');
  // DOM 若已被重渲染成展示态，就不要用空列表把缓冲冲掉 —— 保留上一次同步的内容
  if (editState.kind === 'analysis') {
    if (ta) editState.buf = ta.value;
  } else if (rows.length) {
    const old = editState.buf || [];
    editState.buf = rows.map((row) => {
      const i = Number(row.dataset.i);
      if (row.dataset.figures === '1') return (old[i] && old[i].type === 'figures') ? old[i] : { type: 'figures', align: 'center', items: [] };
      const type = row.querySelector('.tr-edit-type').value;
      const text = row.querySelector('.tr-edit-input').value;
      return type === 'options' ? { type, items: text.split('\n') } : { type, text };
    });
  }
}
function commitTextEdit() {
  if (!editState) return false;
  syncBufFromEditor();
  const st = editState;
  editState = null;                       // 先清，避免重渲染时又画回编辑态
  const q = (S.questions || []).find((x) => x.id === st.qid);
  if (q) {
    q.custom = q.custom || {};
    if (st.kind === 'analysis') {
      const text = String(st.buf || '');
      const arr = analysesOf(q);
      const pg = arr.find((p) => p.id === st.pageId) || activePage(q);
      if (pg) {
        const at = new Date().toISOString();
        pg.text = text;
        pg.updatedAt = at;
        if (text.trim()) {
          // 动过解析 = 视为「已按当前题干核对过」：这一页的基准版本更新为当前题干版本
          const trv = Number(((q.custom.transcript || {}).version)) || 1;
          pg.basedOn = { version: trv, at };
        }
      }
      // 清空文字只留空白页，不删页 —— 删页由标签条上的「删除本页」负责
      markDirty();
    } else {
      const blocks = normalizeEditBlocks(st.buf);
      const tr = transcriptOf(q) || { version: 1, blocks: [], diagrams: [] };
      tr.version = Number(tr.version) || 1;
      // 只有「文字内容块」变了才升题干版本；仅调整图组（插入/移动/换图/缩放）不算改题干
      const textSig = (bs) => JSON.stringify((bs || []).filter((b) => b && b.type !== 'figures'));
      const before = textSig(tr.blocks || []);
      const after = textSig(blocks);
      tr.blocks = blocks;
      tr.diagrams = tr.diagrams || [];
      if (before !== after) {
        // 题干真的改了（只是打开编辑又点完成不算）：
        // 老解析若没记基准，先补记「基于改之前这一版」，改完立刻判为失效；
        // 再给题干版本 +1，解析据此判定是否还跟得上。
        for (const pg of analysesOf(q)) {
          if (pg.text && !pg.basedOn) pg.basedOn = { version: tr.version, at: new Date().toISOString() };
        }
        tr.version += 1;
      }
      q.custom.transcript = tr;
      markDirty();
    }
  }
  const cur = curQ();
  if (cur && cur.id === st.qid && transcriptView === st.view) renderTranscript(cur);
  updateTranscriptHead();
  return true;
}
function cancelTextEdit() {
  if (!editState) return;
  const st = editState;
  editState = null;
  const q = curQ();
  if (q && q.id === st.qid && transcriptView === st.view) renderTranscript(q);
  updateTranscriptHead();
  toast('已取消编辑，文字未改动');
}
function blockToText(b) { return b.type === 'options' ? (b.items || []).join('\n') : String(b.text || ''); }
function renderBlockEditor(buf) {
  const tr = curQ() ? transcriptOf(curQ()) : null;
  const dgs = (tr && tr.diagrams) || [];
  const dgName = (id) => {
    const d = dgs.find((x) => x.id === id);
    return d ? (d.label || id) : id;
  };
  const rows = (buf || []).map((b, i) => {
    if (b && b.type === 'figures') {
      const items = (b.items || []).map((it) => it.dg).filter(Boolean);
      return `<div class="tr-edit-row tr-edit-figrow" data-i="${i}" data-figures="1">
        <span class="tr-edit-figtag">图组</span>
        <span class="tr-edit-figdesc" title="${esc(items.map(dgName).join('、'))}">${items.length ? items.map((id) => esc(dgName(id))).join(' · ') : '（空图组）'}</span>
        <button type="button" class="tr-edit-mini" data-edit-figup="${i}" title="图组上移一段">↑</button>
        <button type="button" class="tr-edit-mini" data-edit-figdown="${i}" title="图组下移一段">↓</button>
        <button type="button" class="tr-edit-mini" data-edit-figpick="${i}" title="选择 / 调整图组里的示意图">选择示意图</button>
        <button type="button" class="tr-edit-del" data-edit-del="${i}" title="删除图组（示意图恢复为浮动图）">×</button>
      </div>`;
    }
    return `<div class="tr-edit-row" data-i="${i}">
      <select class="tr-edit-type" title="段落类型">
        <option value="text"${b.type !== 'sub' && b.type !== 'options' ? ' selected' : ''}>题干</option>
        <option value="sub"${b.type === 'sub' ? ' selected' : ''}>小问（缩进）</option>
        <option value="options"${b.type === 'options' ? ' selected' : ''}>选项组（每行一项）</option>
      </select>
      <textarea class="tr-edit-input" rows="2" spellcheck="false" placeholder="${b.type === 'options' ? '每行写一个选项' : '输入这一段的文字'}">${esc(blockToText(b))}</textarea>
      <button type="button" class="tr-edit-del" data-edit-del="${i}" title="删除这一段">×</button>
    </div>`;
  }).join('');
  return `<div class="tr-editor">
    <div class="tr-edit-tip">按段落编辑：<b>题干</b> 顶格、<b>小问</b> 缩进、<b>选项组</b> 每行一个选项；留空的段落完成后自动忽略。公式直接改源码里的数字 / 参数符号即可：<code>\\sqrt(2gh)</code>、<code>\\frac(a+b)(c+d)</code>（也兼容 <code>√(2gh)</code>），展示与复制到 Word 都会变成印刷体。示意图仍可拖动、双击复位、框选重裁；需要像原卷那样把多张图横排插在文字中间时，点「＋ 插入图组」把当前未分组的示意图收成一组，再用图组行的 ↑ / ↓ 调整位置。</div>
    <div class="tr-edit-rows">${rows}</div>
    <div class="tr-edit-actions">
      <button type="button" class="btn ghost small" data-edit-add>＋ 添加一段</button>
      <button type="button" class="btn ghost small" data-edit-add-fig>＋ 插入图组</button>
      <button type="button" class="btn primary small" data-edit-done>完成</button>
      <button type="button" class="btn ghost small" data-edit-cancel>取消</button>
    </div>
  </div>`;
}
function renderAnalysisEditor(text) {
  return `<div class="tr-editor tr-editor-analysis">
    <div class="tr-edit-tip">直接输入 / 修改解析文字；公式用线性写法 <code>\\sqrt(2gh)</code>、<code>\\frac(a+b)(c+d)</code>，直接改里面的数字 / 参数符号即可，展示与复制到 Word 都会转成印刷体（格式标准 §2.2）。需要示意图 / 图表时按 §2.3 写 SVG 代码块，页面会渲染成矢量图。原有答案截图仍保留，也能继续拖图上传。AI 生成的解析末尾按格式标准 §5.1 保留一行【生成信息】尾注；自己手写 / 大幅改写时把它改成「本解析由用户修订」或删掉，避免声明失真。</div>
    <textarea class="tr-analysis-editor" rows="8" spellcheck="false" placeholder="例：由动能定理 …">${esc(text)}</textarea>
    <div class="tr-edit-actions">
      <button type="button" class="btn primary small" data-edit-done>完成</button>
      <button type="button" class="btn ghost small" data-edit-cancel>取消</button>
    </div>
  </div>`;
}
function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(420, Math.max(34, ta.scrollHeight + 2)) + 'px'; }

function updateTranscriptHead() {
  const isA = transcriptView === 'analysis';
  const editing = !!editState;
  $('#trTitle').textContent = isA ? '答案解析' : '题目全文转录';
  // 展示态只留「公式图可点改数字」这一条必要提示；编辑态保留必要指引
  $('#trHint').textContent = editing
    ? (isA ? '正在编辑解析文字 · 完成后随详情一起自动保存' : '正在编辑转录文字 · 完成后随详情一起自动保存')
    : (!isA && $('#transcriptBody') && $('#transcriptBody').querySelector('.mf-f') ? '公式图双击可修改' : '');
  $('#btnToggleAnalysis').textContent = isA ? '返回转录' : '答案解析';
  const eb = $('#btnEditContent');
  if (eb) {
    eb.textContent = editing ? '✓ 完成编辑' : (isA ? '✎ 编辑解析' : '✎ 编辑文字');
    eb.classList.toggle('primary', editing);
    eb.classList.toggle('ghost', !editing);
  }
  $('#btnCopyTranscript').classList.toggle('hidden', isA);
  $('#btnCropDiagram').classList.toggle('hidden', isA);
  $('#btnCopyAnalysis').classList.toggle('hidden', !isA);
  $('#btnAddAnswerImage').classList.toggle('hidden', !isA);
  const aiBtn = $('#btnAiAnalysis');
  if (aiBtn) aiBtn.title = `复制 ${analysisFormatInfo().version} 格式的解析提示词（交给任意对话生成）`;
}
function setTranscriptView(v) {
  commitTextEdit();
  transcriptView = v;
  updateTranscriptHead();
  const q = curQ(); if (q) renderTranscript(q);
}
function renderAnalysis(q, body) {
  const pages = analysesOf(q);
  const pg = activePage(q);
  const no = activePageNo(q);
  const text = String((pg && pg.text) || '').trim();
  const editing = editState && editState.qid === q.id && editState.view === 'analysis';
  const stale = pageStale(q, pg);
  // 题干改过 => 这一页可能对不上。不自动改解析，只提示 + 给两个出口
  const banner = (stale && !editing) ? `<div class="stale-banner" role="status">
      <div class="sb-text">⚠ ${esc(stale)} —— 题干改过，这页解析提到的数 / 结论 / 选项可能已经不对了。<b>原解析已保留</b>，不会自动改写。</div>
      <div class="sb-actions">
        <button type="button" class="btn small" data-rewrite-analysis>交给 AI 按新题干重写</button>
        <button type="button" class="btn ghost small" data-mark-reviewed>我已核对，保留现状</button>
      </div>
    </div>` : '';
  // 页标签：序号就是 UI 上的第几页；＋ 新增空白页，删除只作用于当前页
  const tabs = `<div class="an-tabs" role="tablist" aria-label="解析页">
      ${pages.map((p, i) => `<button type="button" class="an-tab ${p === pg ? 'active' : ''}" data-an-tab="${esc(p.id)}" role="tab" aria-selected="${p === pg}" title="第 ${i + 1} 页解析">${i + 1}</button>`).join('')}
      <button type="button" class="an-tab-add" data-an-add title="新增一页空白解析">＋ 新解析页</button>
      <span class="an-tab-info">${pages.length ? `第 ${no} / ${pages.length} 页` : '还没有解析页'}</span>
      ${pages.length ? '<button type="button" class="an-tab-del" data-an-del title="删除当前页：该页文字与答案截图一起移除">删除本页</button>' : ''}
    </div>`;
  // 答案截图只显示本页的（旧图没记 page 的归第 1 页）
  const pics = pageAnswerImages(q, pg).map(({ im, i }) => `
    <figure class="tr-ans-fig">
      <img src="${esc(fullImgSrc(im))}" alt="答案截图" draggable="false">
      <button type="button" class="tr-ans-del" data-ans-del="${i}" title="移除这张答案截图（保存后连同服务器副本一起删除）">×</button>
      <figcaption>答案截图</figcaption>
    </figure>`).join('');
  const emptyHint = '<p class="tr-empty">还没有解析。点「✎ 编辑解析」可直接在网页上写，或点「AI解析」复制提示词交给任意对话生成，也可以把答案截图拖进本页。</p>';
  const content = editing
    ? renderAnalysisEditor(String(editState.buf || ''))
    : `${banner}<div class="tr-analysis">${text ? (window.Formula ? (Formula.renderPageWithDiagrams ? Formula.renderPageWithDiagrams(text) : Formula.renderPage(text)) : esc(text)) : emptyHint}</div>`;
  body.innerHTML = `${tabs}${content}${pics ? `<div class="tr-answer-imgs">${pics}</div>` : ''}
    <div class="tr-dropzone">把答案截图拖到这里，或点这里选图 · 自动标为「答案」，只在本页显示</div>`;
  if (editing) requestAnimationFrame(() => $$('#transcriptBody .tr-analysis-editor').forEach(autoGrow));
}
/* 答案图直接在解析栏内按栏宽显示，放不下由 .tr-body 滚动；不用弹层 */
/* 提示词只留「题号索引 + 指路 + 最易漏的尾注 + 落盘命令」；
   格式细则全在 §8 与 analysisFormat.file 里，让 AI 去读，不在这里复述。 */
function analysisPrompt(id, pageNo) {
  const f = analysisFormatInfo();
  const pn = Number(pageNo) > 0 ? Number(pageNo) : 1;
  return [
    `【独立新题】只处理 ${id} 的第 ${pn} 页解析：先复述题号与页码，不沿用本会话其他题的解析。`,
    `【项目】${projectRoot()}`,
    `【做法】先读 docs\\给AI的接手指引.md §8 与 ${f.file}（当前格式标准 ${f.version}），按【思路】【列式】【结论】【易错】骨架写解析；末尾按 §5.1 加一行【生成信息】尾注（模型大版本据实，拿不到写「未标注」，别编造）；需要受力分析图 / 图表时按 §2.3 内嵌 SVG 代码块、联立方程按 §2.2.2 用行首 ⎧/⎨/⎩ 写跨行大括号，不生成位图；讲解辅助段按 §2.4 判据：触发门满足才写、写在解析最前全篇一次、按 A/B/C 档字数闸 120/180/240 且禁止注水、过 Q1–Q7 与黑名单，宁可缺不得凑，不再用〔拆题〕〔板书〕〔巧解〕标记；教学点评如需用 note --append "【教学】…" 追加、不改原评分理由；末尾尾注必须最后一行；用 agent\\wb.mjs analysis ${id} --page ${pn} --file <文件> 落盘并 show 自检。不改评分。`
  ].join('\n');
}
/* 题干改过、解析失效时用：明确要求按当前题干重写，别沿用旧数 / 旧结论 */
function analysisRewritePrompt(id, pageNo) {
  const f = analysisFormatInfo();
  const pn = Number(pageNo) > 0 ? Number(pageNo) : 1;
  return [
    `【重写解析】只处理 ${id} 的第 ${pn} 页：先复述题号与页码；本题题干已被修改，请按**当前**转录重写这一页解析，不要沿用旧解析里的数、结论和选项。`,
    `【项目】${projectRoot()}`,
    `【做法】先读 docs\\给AI的接手指引.md §8 与 ${f.file}（当前格式标准 ${f.version}），按【思路】【列式】【结论】【易错】骨架重写；末尾按 §5.1 加一行【生成信息】尾注（模型大版本据实，拿不到写「未标注」，别编造）；需要受力分析图 / 图表时按 §2.3 内嵌 SVG 代码块、联立方程按 §2.2.2 用行首 ⎧/⎨/⎩ 写跨行大括号，不生成位图；讲解辅助段按 §2.4 判据：触发门满足才写、写在解析最前全篇一次、按 A/B/C 档字数闸 120/180/240 且禁止注水、过 Q1–Q7 与黑名单，宁可缺不得凑，不再用〔拆题〕〔板书〕〔巧解〕标记；教学点评如需用 note --append "【教学】…" 追加、不改原评分理由；末尾尾注必须最后一行；用 agent\\wb.mjs analysis ${id} --page ${pn} --file <文件> 落盘并 show 自检。不改评分。`
  ].join('\n');
}
/* 说明弹窗里的标准版本行：跟着 state.rubric 走 */
function renderRubricLine() {
  const el = $('#rubricLine');
  if (!el) return;
  const r = rubricInfo(), f = analysisFormatInfo();
  el.innerHTML = `当前有效评分标准 <code>${esc((S.rubric || {}).file || '(未登记)')}</code>（版本 <b>${esc(r.version)}</b>，锚点集 ${esc(r.anchorSet)}）；完整判据在标准文件里，页面不再重复展示分档文字（质量轴自 v0.6.2 起为七维加权，旧五档描述已弃用）。`
    + `<br>答案解析格式标准 <code>${esc((S.analysisFormat || {}).file || '(未登记)')}</code>（版本 <b>${esc(f.version)}</b>）；「AI解析」按钮复制的提示词自动跟着它变。`;
}

/* 删除示意图：同时清掉它所在的 figures 块引用（块空了就删块；图恢复为浮动图） */
function removeDiagramFromTranscript(q, dgId) {
  const tr = q && transcriptOf(q);
  if (tr) {
    if (Array.isArray(tr.diagrams)) {
      const i = tr.diagrams.findIndex((d) => d.id === dgId);
      if (i >= 0) tr.diagrams.splice(i, 1);
    }
    tr.blocks = (tr.blocks || []).map((b) => {
      if (!b || b.type !== 'figures') return b;
      const items = (b.items || []).filter((it) => it && it.dg !== dgId);
      return items.length ? { ...b, items } : null;
    }).filter(Boolean);
  }
  if (editState && editState.qid === q.id && editState.kind === 'blocks' && Array.isArray(editState.buf)) {
    editState.buf = editState.buf.map((b) => {
      if (!b || b.type !== 'figures') return b;
      const items = (b.items || []).filter((it) => it && it.dg !== dgId);
      return items.length ? { ...b, items } : null;
    }).filter(Boolean);
  }
}
/* 浮动示意图元素（可拖动/缩放/删除） */
function createDiagramEl(q, dg) {
  const el = document.createElement('div');
  el.className = 'tr-diagram';
  el.dataset.dg = dg.id;
  el.innerHTML = `<div class="dg-img"></div>${diagramZoomHtml(dg)}`;
  // 单击示意图 → 选中高亮（拖动/缩放/删除不触发选中）
  el.addEventListener('click', (ev) => {
    if (ev.target.closest('button')) return;
    selectDiagram(dg.id);
  });
  bindDiagramDrag(el, q, dg);
  bindDiagramZoom(el, q, dg);
  el.querySelector('[data-dg-del]').onclick = (ev) => {
    ev.stopPropagation();
    if (!confirm(`删除示意图「${dg.label || dg.id}」？原题图不受影响。`)) return;
    const q2 = curQ(); if (!q2) return;
    removeDiagramFromTranscript(q2, dg.id);
    if (selectedDg === dg.id) selectedDg = null;
    markDirty(); renderTranscript(q2);
    toast('已删除示意图，记得保存');
  };
  return el;
}
function renderTranscript(q) {
  const body = $('#transcriptBody');
  if (transcriptView === 'analysis') { renderAnalysis(q, body); return; }
  const tr = transcriptOf(q);
  const editing = editState && editState.qid === q.id && editState.view === 'transcript';
  if (!tr && !editing) {
    body.innerHTML = '<p class="tr-empty">这道题还没有转录。点「✎ 编辑文字」可以自己在网页上录入，或把题号发我，我按题面手工转录后写进来。</p>';
    return;
  }
  const blocks = editing ? editState.buf : ((tr && tr.blocks) || []);
  const refIds = inlineDiagramIds(blocks);
  const html = editing ? renderBlockEditor(editState.buf) : blocks.map((b, bi) => {
    if (!b) return '';
    if (b.type === 'options') {
      const items = (b.items || []).map(String);
      return `<div class="tr-options ${optionsLayout(items)}" data-bi="${bi}">${items.map((s, oi) => `<span data-oi="${oi}">${window.Formula ? (Formula.renderTranscript ? Formula.renderTranscript(s) : Formula.renderPage(s)) : esc(s)}</span>`).join('')}</div>`;
    }
    if (b.type === 'figures') {
      const itemsHtml = (b.items || []).map((it) => {
        const dg = ((tr && tr.diagrams) || []).find((d) => d.id === it.dg);
        const im = dg && (q.images || [])[dg.image || 0];
        if (!dg || !im || !dg.rect || !dg.rect.w) return '';
        const cap = it.caption ? `<div class="tr-fig-cap">${esc(it.caption)}</div>` : '';
        return `<div class="tr-diagram tr-fig-item${it.caption ? ' has-cap' : ''}" data-dg="${esc(dg.id)}"><div class="dg-img"></div>${cap}${diagramZoomHtml(dg)}</div>`;
      }).join('');
      if (!itemsHtml) return '';
      const align = b.align === 'left' || b.align === 'right' ? b.align : 'center';
      return `<div class="tr-figures tr-fig-${align}" data-fig-block="${bi}">${itemsHtml}</div>`;
    }
    return `<p class="tr-line ${b.type === 'sub' ? 'tr-sub' : ''}" data-bi="${bi}">${window.Formula ? (Formula.renderTranscript ? Formula.renderTranscript(b.text || '') : Formula.renderPage(b.text || '')) : esc(b.text || '')}</p>`;
  }).join('');
  body.innerHTML = `<div class="tr-text">${html || '<p class="tr-empty">转录内容为空</p>'}</div>`;
  const hintEl = $('#trHint');
  if (hintEl && !editing) hintEl.textContent = body.querySelector('.mf-f') ? '公式图双击可修改' : '';
  // 行内图组里的图：绑定缩放/选中/删除（不绑定自由拖动）
  $$('#transcriptBody .tr-figures .tr-diagram').forEach((el) => {
    const dg = ((tr && tr.diagrams) || []).find((d) => d.id === el.dataset.dg);
    if (!dg) return;
    el.addEventListener('click', (ev) => { if (!ev.target.closest('button')) selectDiagram(dg.id); });
    bindDiagramZoom(el, q, dg);
    el.querySelector('[data-dg-del]').onclick = (ev) => {
      ev.stopPropagation();
      if (!confirm(`删除示意图「${dg.label || dg.id}」？原题图不受影响。`)) return;
      const q2 = curQ(); if (!q2) return;
      removeDiagramFromTranscript(q2, dg.id);
      if (selectedDg === dg.id) selectedDg = null;
      markDirty(); renderTranscript(q2);
      toast('已删除示意图，记得保存');
    };
  });
  // 浮动示意图（未被任何图组引用）
  for (const dg of (tr && tr.diagrams) || []) {
    if (refIds.has(dg.id)) continue;
    const im = (q.images || [])[dg.image || 0];
    if (!im || !dg.rect || !dg.rect.w) continue;
    body.appendChild(createDiagramEl(q, dg));
  }
  layoutAllDiagrams(q);
  requestAnimationFrame(() => {
    $$('#transcriptBody .tr-edit-input').forEach(autoGrow);
    layoutAllDiagrams(q);
  });
}

/* ---------------- 交给 AI ----------------
   复制一段尽量短、但自包含的提示词：题号是唯一索引，规则放在 docs/给AI的接手指引.md。
   「独立新题」这句是给同一窗口多次复用时防串题用的。 */
let INFO = null;
function projectRoot() {
  const f = (INFO && INFO.dataFile) || '';
  const root = f.replace(/[\\/]+data[\\/]+state\.json\s*$/i, '').replace(/[\\/]+$/, '');
  return (root && !/state\.json\s*$/i.test(root))
    ? root
    : 'D:\\Users\\HP-OMEN\\Documents\\workbuddy\\默认工作区\\physics-bank';
}
/* 当前评分标准的版本与文件，统一从 state.rubric 读 —— 升级标准只改数据，不再改代码 */
function rubricInfo() {
  const r = (S && S.rubric) || {};
  return {
    version: r.version || '未标注版本',
    file: (r.file || '').replace(/\//g, '\\') || '(标准文件未登记)',
    anchorSet: r.anchorSet || '—',
    note: r.note || '',
    anchors: r.anchors || {}
  };
}
/* 当前有效的「答案解析格式标准」也只认数据：升级只改 state.analysisFormat，提示词自动跟着变 */
function analysisFormatInfo() {
  const f = (S && S.analysisFormat) || {};
  return {
    version: f.version || 'v0.1.1',
    file: (f.file || 'docs/答案解析格式标准-v0.1.1.md').replace(/\//g, '\\'),
    note: f.note || ''
  };
}
/* 锚点列表（v0.6.3 起每轴是数组，不限数量/不限整数分）；兼容旧的 {刻度: {qid}} 对象 */
function anchorsOfAxis(axis) {
  const raw = (rubricInfo().anchors || {})[axis];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).filter(([, a]) => a && a.qid).map(([lv, a]) => ({ ...a, fromLevel: Number(lv) }));
  }
  return [];
}
function anchorQidSet() {
  const out = new Set();
  for (const axis of Object.keys(rubricInfo().anchors || {})) {
    for (const a of anchorsOfAxis(axis)) if (a && a.qid) out.add(a.qid);
  }
  return out;
}
/* 这道题在某条轴上的锚点信息（含分数 / 范围）；不是锚点则 null */
function anchorInfoOf(qid, axis) {
  return anchorsOfAxis(axis).find((a) => a && a.qid === qid) || null;
}
/* 每页独立记 basedOn.version（当时的题干版本）。题干版本变了 => 这一页可能对不上。
   返回 null 表示没问题；没记 basedOn 的页先不打扰（下次改解析或点「我已核对」时补上）。 */
function pageStale(q, pg) {
  if (!pg || !String(pg.text || '').trim()) return null;
  const tv = Number(((q.custom || {}).transcript || {}).version) || 1;
  const bv = pg.basedOn ? Number(pg.basedOn.version) : NaN;
  if (!Number.isFinite(bv)) return null;
  if (bv === tv) return null;
  return `题干已改到 v${tv}，第 ${analysesOf(q).indexOf(pg) + 1} 页还基于 v${bv}`;
}
/* 卡片 / 筛选用：任意一页失效就提示 */
function analysisStale(q) {
  for (const pg of analysesOf(q)) { const t = pageStale(q, pg); if (t) return t; }
  return null;
}
/* 需要处理的事情：解析失效 / 评分待重评（解析优先显示） */
function attentionOf(q) {
  return { analysis: analysisStale(q), rubric: staleInfo(q) };
}
/* 版本号只差补丁位（如 v0.5 与 v0.5.1）视为同一档：补丁级更新不改变判据，不触发待重评。
   与 agent/wb.mjs 的 sameMinorVersion 保持同一口径。 */
function sameMinorVersion(a, b) {
  const minor = (v) => {
    const m = String(v == null ? '' : v).match(/^v?(\d+)\.(\d+)/);
    return m ? m[1] + '.' + m[2] : null;
  };
  const x = minor(a), y = minor(b);
  return x !== null && x === y;
}
/* 已评、但评分档案与当前标准/锚点集对不上 => 待重评（版本只比主次号） */
function staleInfo(q) {
  const rated = ['difficulty', 'quality'].some((k) => typeof q[k] === 'number');
  if (!rated) return null;
  if (anchorQidSet().has(q.id)) return null;
  const rw = (q.custom || {}).ratedWith;
  if (!rw) return '旧数据 · 无评分档案';
  const r = rubricInfo();
  if (!sameMinorVersion(rw.version, r.version)) return `按 ${rw.version} 评`;
  if (String(rw.anchorSet || '') !== String(r.anchorSet || '')) return `按锚点集 ${rw.anchorSet || '—'} 评`;
  return null;
}
function handoffPrompt(id) {
  const r = rubricInfo();
  return [
    `【独立新题】只处理 ${id}：先复述题号；不要沿用本会话里其他题的分数 / 标签 / 转录。`,
    `【项目】${projectRoot()}`,
    `【做法】读 docs\\给AI的接手指引.md，按其中当前有效的 ${r.version} 标准（${r.file}）给本题评分、转录、打标签、写备注，全部用 agent\\wb.mjs 命令落盘并自检。评分按 §1.3 七维逐项给达成度（0–1，①→⑦），用 rate <题号> --quality <分> --dims <7 个逗号分隔> --adj <微调> 一起落盘，别只写总分。`
  ].join('\n');
}
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove();
    return ok;
  }
}

let cropMode = false;
let cropTarget = null;        // 要重裁的 dg id；'__new__' = 新增一张示意图
let selectedDg = null;        // 当前选中的转录示意图 id（单击高亮）

/* 选中/取消选中一张转录示意图：淡黄边框高亮 */
function selectDiagram(id) {
  selectedDg = id;
  $$('#transcriptBody .tr-diagram').forEach((el) => el.classList.toggle('selected', el.dataset.dg === id));
}
/* 点「框选示意图」：重裁当前选中的图；没选中就用唯一的一张；都没有则提示 */
function pickCropTarget() {
  const q = curQ(), tr = transcriptOf(q);
  const dgs = (tr && tr.diagrams) || [];
  if (selectedDg && dgs.some((d) => d.id === selectedDg)) { beginCrop(selectedDg); return; }
  if (dgs.length === 1) { beginCrop(dgs[0].id); return; }
  if (!dgs.length) { toast('这题还没有示意图，点「＋ 示意图」新增一张'); return; }
  toast('先点一下转录区的示意图选中它（淡黄高亮），再点框选');
}
function beginCrop(target) {
  cropTarget = target;
  cropMode = true;
  $('#imgStage').classList.add('cropping');
  $('#btnCropDiagram').textContent = '拖框中…（再点取消）';
  toast(target === '__new__' ? '在图片上拖出一个矩形，框住要新增的示意图' : '在图片上拖出一个矩形，框住这张示意图');
}
function toggleCropMode() {
  if (cropMode) {   // 取消
    cropMode = false; cropTarget = null;
    $('#imgStage').classList.remove('cropping');
    $('#btnCropDiagram').textContent = '框选示意图';
    return;
  }
  pickCropTarget();
}
function startCrop(e) {
  const img = $('#bigImg');
  if (!img || !img.naturalWidth) return;
  const r = img.getBoundingClientRect();
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
  const x0 = clamp(e.clientX - r.left, 0, r.width), y0 = clamp(e.clientY - r.top, 0, r.height);
  const marquee = document.createElement('div');
  marquee.className = 'crop-marquee';
  document.body.appendChild(marquee);
  let x1 = x0, y1 = y0;
  const draw = () => {
    marquee.style.left = (r.left + Math.min(x0, x1)) + 'px';
    marquee.style.top = (r.top + Math.min(y0, y1)) + 'px';
    marquee.style.width = Math.abs(x1 - x0) + 'px';
    marquee.style.height = Math.abs(y1 - y0) + 'px';
  };
  const move = (ev) => {
    x1 = clamp(ev.clientX - r.left, 0, r.width);
    y1 = clamp(ev.clientY - r.top, 0, r.height);
    draw(); ev.preventDefault();
  };
  const up = (ev) => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    x1 = clamp(ev.clientX - r.left, 0, r.width);
    y1 = clamp(ev.clientY - r.top, 0, r.height);
    marquee.remove();
    const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
    if (w < 12 || h < 12) { toast('框太小了，重新拖一次'); return; }
    const rect = {
      x: Math.round(Math.min(x0, x1) / r.width * img.naturalWidth),
      y: Math.round(Math.min(y0, y1) / r.height * img.naturalHeight),
      w: Math.round(w / r.width * img.naturalWidth),
      h: Math.round(h / r.height * img.naturalHeight)
    };
    const q = curQ();
    q.custom = q.custom || {};
    const tr = transcriptOf(q) || (q.custom.transcript = { version: 1, blocks: [], diagrams: [] });
    tr.diagrams = tr.diagrams || [];
    const target = cropTarget;   // beginCrop 里记下的目标，别在异步拖拽期间被改掉
    if (target === '__new__' || !tr.diagrams.length) {
      // 新增：生成唯一 id
      let n = 1; while (tr.diagrams.some((d) => d.id === 'dg' + n)) n++;
      const dg = { id: 'dg' + n, pos: { x: 0.6, y: 0.12 }, width: 0.26, label: '示意图 ' + n, image: activeImage, rect };
      tr.diagrams.push(dg);
      selectedDg = dg.id;   // 新增后自动选中
      toast(`已新增示意图 ${dg.label}：(${rect.x}, ${rect.y}) ${rect.w}×${rect.h}，记得保存`);
    } else {
      let dg = tr.diagrams.find((d) => d.id === target) || tr.diagrams[0];
      dg.image = activeImage; dg.rect = rect;
      toast(`已重裁示意图：(${rect.x}, ${rect.y}) ${rect.w}×${rect.h}，记得保存`);
    }
    markDirty(); renderTranscript(q);
    cropMode = false; cropTarget = null;
    $('#imgStage').classList.remove('cropping');
    $('#btnCropDiagram').textContent = '框选示意图';
  };
  draw();
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

function renderImages(q) {
  const imgs = q.images || [];
  const visible = imgs.map((im, i) => ({ im, i })).filter((x) => x.im.role !== 'answer');
  if (!visible.some((x) => x.i === activeImage)) activeImage = visible.length ? visible[0].i : 0;
  const stage = $('#imgStage');
  if (!visible.length) {
    stage.innerHTML = '<div class="placeholder">这题还没有题面图，点下方「补一张图」；答案截图在「答案解析」栏里</div>';
  } else {
    const im = imgs[activeImage];
    stage.innerHTML = `<img id="bigImg" src="${esc(fullImgSrc(im))}" alt="题目图片" draggable="false">`;
    applyZoom();
  }
  const roles = { both: '题+答', stem: '题面', answer: '答案', other: '补充' };
  const picker = $('#imgPicker');
  picker.innerHTML = visible.map((x, k) => `<option value="${x.i}" ${x.i === activeImage ? 'selected' : ''}>图 ${k + 1}</option>`).join('');
  picker.classList.toggle('hidden', visible.length < 2);
  const roleSel = $('#imgRole');
  roleSel.innerHTML = Object.entries(roles).map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
  roleSel.value = visible.length ? (imgs[activeImage].role || 'both') : 'both';
  roleSel.classList.toggle('hidden', !visible.length);
}
function applyZoom() {
  const img = $('#bigImg');
  if (img) img.style.width = Math.round(zoom * 100) + '%';
  $('#zoomLabel').textContent = Math.round(zoom * 100) + '%';
}

function renderDetail(keepInput) {
  const q = curQ(); if (!q) return;
  $('#dIdText').textContent = q.id;
  $('#dDirty').classList.toggle('hidden', !dirty);
  if (!keepInput) {
    $('#dTitleInput').value = q.title || '';
    $('#dSource').value = q.source || '';
    $('#dNote').value = q.note || '';
    activeImage = 0; zoom = 1;
  }
  renderScoreEditors(q);
  renderRatedMeta(q);
  renderTagEditor(q);
  renderImages(q);
  updateTranscriptHead();
  renderTranscript(q);
  $('#btnArchive').textContent = q.status === 'archived' ? '取消归档' : '归档';
}
function openDetail(id) {
  commitTextEdit();   // 切到别的题之前，把当前编辑的文字提交掉
  currentId = id;
  // 这题之前有保存失败的改动仍在内存里 → 恢复「未保存」标记，提醒用户补保存
  dirty = unsavedIds.has(id);
  $('#dDirty').classList.toggle('hidden', !dirty);
  pendingRefresh = false;
  cropMode = false; cropTarget = null; selectedDg = null; transcriptView = 'transcript';
  $('#imgStage').classList.remove('cropping');
  $('#btnCropDiagram').textContent = '框选示意图';
  renderDetail(false);
  $('#detail').classList.remove('hidden');
  updateNavButtons();
  requestAnimationFrame(() => { const q = curQ(); if (q) layoutAllDiagrams(q); });
}

/* ---------------- 上一题 / 下一题 ----------------
   顺序 = 当前筛选 + 排序后的列表（visibleQuestions），不是全库原始顺序。 */
function navList() { return visibleQuestions(); }
function updateNavButtons() {
  const prev = $('#btnPrevQ'), next = $('#btnNextQ');
  if (!prev || !next) return;
  const arr = navList();
  const i = arr.findIndex((x) => x.id === currentId);
  const off = i < 0;
  prev.disabled = off || i === 0;
  next.disabled = off || i >= arr.length - 1;
  prev.title = prev.disabled ? '已经是第一题' : `上一题：${arr[i - 1].title || arr[i - 1].id}`;
  next.title = next.disabled ? '已经是最后一题' : `下一题：${arr[i + 1].title || arr[i + 1].id}`;
}
async function gotoAdjacent(step) {
  const arr = navList();
  const i = arr.findIndex((x) => x.id === currentId);
  const j = i + step;
  if (i < 0 || j < 0 || j >= arr.length) return;
  // 和关闭详情一样：先尝试把当前题改动落盘；失败也不卡住切题，改动留在内存
  if (dirty) {
    const ok = await saveState(true, { qid: currentId });
    if (!ok) {
      if (currentId) unsavedIds.add(currentId);
      toast('这题改动没保存上（网络），已留在本机；稍后可重开该题保存', 5000);
    }
  } else if (pendingRefresh) {
    pendingRefresh = false;
    await loadState();
  }
  openDetail(arr[j].id);
  $('#imgStage').scrollTop = 0;
  $('#transcriptBody').scrollTop = 0;
}
async function closeDetail(force) {
  commitTextEdit();   // 关闭弹层时，正在编辑的文字也要一并自动保存
  if (dirty && !force) {
    const ok = await saveState(true, { qid: currentId });
    if (!ok) {
      // 保存失败（多为手机网络波动）：不卡住关闭，改动仍留在内存，重开该题会提示未保存
      if (currentId) unsavedIds.add(currentId);
      toast('网络不稳没能保存，改动先留在本机；重开这题可继续保存', 5000);
    } else toast('已自动保存', 1600);
  }
  $('#detail').classList.add('hidden');
  currentId = null; dirty = false;
  $('#dDirty').classList.add('hidden');
  if (pendingRefresh) { pendingRefresh = false; loadState().catch(() => {}); }
}

/* ---------------- 上传 ---------------- */
function readFileAsDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}
async function makeThumb(file, max = 420) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.width * scale));
    c.height = Math.max(1, Math.round(img.height * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.78);
  } finally { URL.revokeObjectURL(url); }
}

/* 判重以题干文字为准。
   图片只由服务端比 sha256（字节完全相同 = 同一张图又传了一次），前端不再算外观指纹：
   题图都是白底黑字，16×16 灰度指纹会把不同题的相似版式当成重复，误报太多（实测 82 题报 33 对）。
   库里 images[].h 是旧版留下的字段，保留但不再参与判断。 */
function imgSrcOf(im) {
  if (!im) return '';
  const base = im.thumb ? '/thumbs/' + im.thumb : (im.file ? '/images/' + im.file : '');
  // 覆盖式白化会保留原文件名，用 bytes 做版本号让浏览器缓存自动失效
  return base ? base + '?v=' + encodeURIComponent(im.bytes || im.addedAt || '') : '';
}
function renderUploadPreview() {
  $('#uploadPreview').innerHTML = pendingFiles.map((f, i) => `
    <div class="up-item"><img src="${esc(f._url)}" alt=""><div class="up-name">${esc(f.name)}</div>
      <button class="up-x" data-rm="${i}" title="移除">×</button></div>`).join('');
  $$('#uploadPreview [data-rm]').forEach((b) => b.onclick = () => {
    const f = pendingFiles[Number(b.dataset.rm)];
    if (f && f._url) URL.revokeObjectURL(f._url);
    pendingFiles.splice(Number(b.dataset.rm), 1);
    renderUploadPreview();
    $('#btnStartUpload').disabled = !pendingFiles.length;
  });
  $('#btnStartUpload').disabled = !pendingFiles.length;
}
function addFiles(list) {
  for (const f of list) {
    if (!f.type.startsWith('image/')) continue;
    f._url = URL.createObjectURL(f);
    pendingFiles.push(f);
  }
  renderUploadPreview();
}
async function uploadFiles(files, opts) {
  const o = opts || {};
  const role = o.role || (S.settings || {}).defaultImageRole || 'both';
  let qid = o.questionId || null;
  const created = [];
  const found = [];   // 上传时命中的疑似重复
  // ★ 上传接口在服务端是基于磁盘上的 state.json 追加图片的。
  //   若详情里还有未落盘的编辑（尤其「刚移除一张图」），服务端会读到旧状态，
  //   追加后再刷新就会把已移除的图带回来、并吞掉其它编辑。先强制落盘。
  uploading = true;
  try {
    if (dirty) {
      const ok = await saveState(true);
      if (!ok) { toast('当前编辑保存失败，已取消上传以免数据错乱', 6000); return created; }
    }
    const prog = $('#uploadProgress');
    prog.classList.remove('hidden');
    for (let i = 0; i < files.length; i++) {
      prog.textContent = `正在上传 ${i + 1} / ${files.length} …`;
      const data = await readFileAsDataURL(files[i]);
      let thumb = '';
      try { thumb = await makeThumb(files[i]); } catch { }
      const body = { data, role };
      if (thumb) body.thumb = thumb;
      if (qid) body.questionId = qid;
      if (o.page) body.page = o.page;        // 答案截图归属哪一页解析
      const r = await api('/api/upload', { method: 'POST', body: JSON.stringify(body) });
      if (o.merge || o.questionId) qid = r.questionId;
      created.push(r.questionId);
      for (const d of (r.dupes || [])) found.push(Object.assign({ a: r.questionId }, d));
    }
    prog.textContent = '上传完成，正在刷新…';
    await loadState();
    toast(`已上传 ${files.length} 张图`);
    if (found.length) renderDupModal(found, '上传时发现的重复图片', '这张图和库里某道题的图片字节完全相同。确认是同一道就删掉新上传的那张。');
    return created;
  } catch (e) {
    toast('上传失败：' + e.message, 5000);
    return created;
  } finally {
    uploading = false;
    $('#uploadProgress').classList.add('hidden');
  }
}

/* ---------------- 查重弹层 ---------------- */
function qById(id) { return (S.questions || []).find((q) => q.id === id); }
function dupSideHTML(id, idx, given) {
  const q = qById(id) || {};
  const im = (idx != null && (q.images || [])[idx]) || (q.images || [])[0];
  const src = imgSrcOf(im);
  const label = given || q.title || q.source || '';
  return `<button class="dup-side" data-open="${esc(id)}" title="打开这道题">
    ${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '<div class="dup-noimg">▤</div>'}
    <span class="dup-id mono">${esc(id)}</span>
    <span class="dup-label">${esc(label || '（没填来源）')}</span>
  </button>`;
}
function renderDupModal(pairs, title, sub) {
  $('#dupTitle').textContent = title || '查重';
  $('#dupSub').textContent = sub || '';
  const list = $('#dupList');
  const arr = (pairs || []).slice();
  if (!arr.length) {
    list.innerHTML = '<p class="dup-empty">没有发现重复。</p>';
  } else {
    list.innerHTML = arr.map((p) => {
      const lv = p.level || (p.exact ? 'exact' : 'weak');
      const badge = p.label || (p.kind === 'image' ? '图片相似' : '题干相似');
      const pct = Math.round((Number(p.score) || 0) * 100);
      return `<div class="dup-row">
        <div class="dup-badge ${esc(lv)}">${esc(badge)} · ${pct}%</div>
        <div class="dup-pair">${dupSideHTML(p.a, p.ai, p.la)}<span class="dup-vs">↔</span>${dupSideHTML(p.b, p.bi, p.lb)}</div>
      </div>`;
    }).join('');
    list.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => {
      $('#dupModal').classList.add('hidden');
      openDetail(b.dataset.open);
    });
  }
  $('#dupStat').textContent = arr.length ? `${arr.length} 处` : '';
  $('#dupProgress').classList.add('hidden');
  $('#dupModal').classList.remove('hidden');
}

/* 全库扫描：主判据是题干文字（3-gram），图片只补充「字节完全相同」这一种零误报情况。 */
async function runDupScan() {
  if (dirty && !(await saveState(true))) { toast('先保存当前编辑再查重', 4000); return; }
  $('#dupTitle').textContent = '全库查重';
  $('#dupSub').textContent = '按题干文字比对；图片只判「字节完全相同」。';
  $('#dupList').innerHTML = '';
  $('#dupStat').textContent = '';
  const prog = $('#dupProgress');
  prog.classList.remove('hidden');
  prog.textContent = '正在扫描…';
  $('#dupModal').classList.remove('hidden');
  try {
    const r = await api('/api/dupes/scan');
    const noText = (r.noText || []).length
      ? `<div class="dup-note">有 ${r.noText.length} 题没有可比的转录文字，文字查重覆盖不到：${r.noText.map(esc).join('、')}</div>` : '';
    renderDupModal(r.pairs, '全库查重结果',
      `${r.total} 题 · ${r.withText} 题有转录可比文字 · 文字命中 ${r.textPairs} 对 / 完全同图 ${r.imagePairs} 对。`
      + '没有命中就是没有发现重复；程序不会自动删题。');
    if (noText) $('#dupList').insertAdjacentHTML('beforeend', noText);
  } catch (e) {
    prog.classList.add('hidden');
    toast('查重失败：' + e.message, 5000);
  }
}

/* ---------------- 类目管理 ---------------- */
function renderTaxonomy() {
  $('#taxGroups').innerHTML = groupKeys().map((gk) => {
    const g = group(gk);
    const usage = {};
    for (const q of activeQuestions()) for (const id of (q.tags || {})[gk] || []) usage[id] = (usage[id] || 0) + 1;
    const terms = (g.terms || []).map((t, i) => `
      <div class="tg-term" data-gk="${esc(gk)}" data-tid="${esc(t.id)}">
        <input value="${esc(t.name)}" data-rename="${esc(gk)}|${esc(t.id)}">
        <span class="n">${usage[t.id] || 0} 题</span>
        <button class="link-btn" data-delterm="${esc(gk)}|${esc(t.id)}" title="删除">×</button>
      </div>`).join('');
    const mm = (g.matchMode === 'and' || g.matchMode === 'or') ? g.matchMode : 'auto';
    return `<div class="tax-group" data-gk="${esc(gk)}">
      <h3>${esc(g.label || gk)} <span class="dim mono">${esc(gk)}</span>
        <button class="link-btn" data-delgroup="${esc(gk)}" style="float:right">删除整组</button></h3>
      <p class="tg-hint">${esc(g.hint || '')}</p>
      <div class="tg-mode">
        <label>勾选多个词条时
          <select data-mode="${esc(gk)}">
            <option value="auto" ${mm === 'auto' ? 'selected' : ''}>跟随全局（精确→同时满足 / 广泛→满足任一）</option>
            <option value="and" ${mm === 'and' ? 'selected' : ''}>始终「同时满足」AND</option>
            <option value="or" ${mm === 'or' ? 'selected' : ''}>始终「满足任一」OR</option>
          </select>
        </label>
        <span class="hint">「题型」这类每题只能挂一个词条的组，建议设成 OR，否则勾两个必然 0 题。</span>
      </div>
      <div class="tg-list">${terms || '<span class="hint">还没有词条</span>'}</div>
      <div class="tg-add"><input data-newterm="${esc(gk)}" placeholder="新词条名称"><button class="btn small" data-addterm="${esc(gk)}">添加</button></div>
    </div>`;
  }).join('');

  $$('[data-mode]').forEach((el) => el.addEventListener('change', () => {
    const gk = el.dataset.mode, v = el.value;
    if (v === 'auto') delete S.taxonomy[gk].matchMode;
    else S.taxonomy[gk].matchMode = v;
    saveTaxonomyMode(gk, v === 'auto' ? null : v).then((ok) => {
      if (ok === false) return;
      renderTaxonomy(); renderAll();
      toast(`「${group(gk).label || gk}」已设为：${v === 'auto' ? '跟随全局' : v === 'and' ? '始终同时满足' : '始终满足任一'}`);
    });
  }));

  $$('[data-rename]').forEach((el) => el.addEventListener('change', () => {
    const [gk, id] = el.dataset.rename.split('|');
    const t = group(gk).terms.find((x) => x.id === id);
    const v = el.value.trim();
    if (!t || !v) { renderTaxonomy(); return; }
    t.name = v;
    saveState(true).then(() => { toast('已改名，老题上的标签自动跟着变'); renderTaxonomy(); renderAll(); });
  }));
  $$('[data-delterm]').forEach((el) => el.onclick = () => {
    const [gk, id] = el.dataset.delterm.split('|');
    const g = group(gk), t = g.terms.find((x) => x.id === id);
    if (!t) return;
    const n = (S.questions || []).filter((q) => ((q.tags || {})[gk] || []).includes(id)).length;
    if (!confirm(`删除「${t.name}」？${n} 道题上的这个标签会一并移除（题目本身保留）。`)) return;
    g.terms = g.terms.filter((x) => x.id !== id);
    for (const q of S.questions || []) if (q.tags && q.tags[gk]) q.tags[gk] = q.tags[gk].filter((x) => x !== id);
    filters.tags[gk] = (filters.tags[gk] || []).filter((x) => x !== id);
    saveState(true).then(() => { renderTaxonomy(); renderAll(); });
  });
  $$('[data-addterm]').forEach((el) => el.onclick = () => {
    const gk = el.dataset.addterm;
    const input = $(`[data-newterm="${gk}"]`);
    const v = input.value.trim();
    if (!v) return;
    const g = group(gk);
    if (g.terms.some((t) => t.name === v)) { toast('已经有这个词条了'); return; }
    g.terms.push({ id: 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: v });
    input.value = '';
    saveState(true).then(() => { renderTaxonomy(); renderAll(); });
  });
  $$('[data-delgroup]').forEach((el) => el.onclick = () => {
    const gk = el.dataset.delgroup;
    if (!confirm(`删除整组「${group(gk).label || gk}」？该组所有词条和题目上的这些标签都会移除（题目保留）。`)) return;
    delete S.taxonomy[gk];
    for (const q of S.questions || []) if (q.tags) delete q.tags[gk];
    delete filters.tags[gk];
    saveState(true).then(() => { renderTaxonomy(); renderAll(); });
  });
}

/* ---------------- 事件 ---------------- */
/* 横向可拖按钮栏：鼠标按住左右拖动（触摸屏走原生滑动）。
   移动超过 5px 才进入拖拽并吞掉这次 click，普通点击按钮不受影响。 */
function bindHScrollDrag(el) {
  if (!el || el.dataset.hscrollBound) return;
  el.dataset.hscrollBound = '1';
  let down = false, moved = false, startX = 0, startLeft = 0, pid = null;
  const canScroll = () => el.scrollWidth > el.clientWidth + 2;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    if (e.button !== 0) return;
    if (e.offsetY > el.clientHeight) return;      // 点在原生滚动条上：交给浏览器
    if (!canScroll()) return;
    down = true; moved = false; startX = e.clientX; startLeft = el.scrollLeft; pid = e.pointerId;
  });
  el.addEventListener('pointermove', (e) => {
    if (!down || e.pointerId !== pid) return;
    const dx = e.clientX - startX;
    if (!moved && Math.abs(dx) > 5) {
      moved = true;
      el.classList.add('hscroll-dragging');
      try { el.setPointerCapture(pid); } catch { }
    }
    if (moved) { el.scrollLeft = startLeft - dx; e.preventDefault(); }
  });
  const finish = () => {
    if (!down) return;
    down = false;
    el.classList.remove('hscroll-dragging');
    if (pid != null) { try { el.releasePointerCapture(pid); } catch { } pid = null; }
    if (moved) {
      // 拖拽结束后紧跟的 click 不要触发按钮（拖到按钮上松手不应误点）
      const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
      el.addEventListener('click', swallow, true);
      setTimeout(() => el.removeEventListener('click', swallow, true), 60);
    }
  };
  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);
}

/* ---------------- 公式可视化编辑（双击转录区公式图） ---------------- */
let formulaEditCtx = null;   // { qid, bi, oi, fi, oldRaw, mode:'visual'|'source', dirty }
function nthIndexOf(str, sub, n) {
  if (!sub) return -1;
  let idx = -1;
  for (let k = 0; k <= n; k++) { idx = str.indexOf(sub, idx + 1); if (idx < 0) return -1; }
  return idx;
}
function feSeg(text, tag, extraClass) {
  const el = document.createElement(tag || 'span');
  el.className = 'fe-seg' + (extraClass ? ' ' + extraClass : '');
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('spellcheck', 'false');
  el.textContent = text == null ? '' : String(text);
  return el;
}
function feDelBtn(title) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'fe-del';
  b.textContent = '×';
  b.title = title || '删除这一块';
  b.setAttribute('aria-label', title || '删除这一块');
  return b;
}
function newEmptySeg(ph) {
  const el = feSeg('', 'span', 'fe-new');
  el.dataset.ph = ph || '输入内容';
  return el;
}
/* 根号节点：带次数角标（平方根隐藏）+ 悬停操作条（改次数 / 去根号 / 删除整块） */
function feRootNode(degree, fillBody) {
  const el = document.createElement('span');
  el.className = 'fe-node fe-sqrt';
  const deg = degree && Number(degree) > 2 ? String(degree) : '';
  if (deg) el.dataset.degree = deg;
  const dv = document.createElement('sup');
  dv.className = 'fe-root-deg-view';
  dv.textContent = deg;
  if (!deg) dv.style.display = 'none';
  const sym = document.createElement('span');
  sym.className = 'fe-rad-sym';
  sym.textContent = '√';
  const body = document.createElement('span');
  body.className = 'fe-rad-body';
  if (fillBody) fillBody(body);
  const tools = document.createElement('span');
  tools.className = 'fe-root-tools';
  const sel = document.createElement('select');
  sel.className = 'fe-root-deg';
  sel.title = '根号次数';
  const opts = [['2', '平方根'], ['3', '三次根'], ['4', '四次根'], ['5', '五次根'], ['6', '六次根'], ['8', '八次根'], ['10', '十次根']];
  for (const [v, label] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = label;
    sel.appendChild(o);
  }
  if (deg && !opts.some(([v]) => v === deg)) {
    const o = document.createElement('option');
    o.value = deg; o.textContent = deg + '次根';
    sel.appendChild(o);
  }
  sel.value = deg || '2';
  const unwrap = document.createElement('button');
  unwrap.type = 'button';
  unwrap.className = 'fe-root-unwrap';
  unwrap.textContent = '去根号';
  unwrap.title = '去掉根号，保留里面的内容';
  tools.append(sel, unwrap, feDelBtn('删除整个根号'));
  el.append(dv, sym, body, tools);
  return el;
}
function buildFormulaEditorNodes(nodes) {
  const out = [];
  for (const n of nodes || []) {
    if (!n) continue;
    if (n.type === 'sqrt') {
      out.push(feRootNode(n.degree, (body) => {
        for (const ch of buildFormulaEditorNodes(n.child || [])) body.appendChild(ch);
      }));
      continue;
    }
    if (n.type === 'frac') {
      const el = document.createElement('span');
      el.className = 'fe-node fe-frac';
      const box = document.createElement('span');
      box.className = 'fe-frac-box';
      const num = document.createElement('span');
      num.className = 'fe-frac-num';
      for (const ch of buildFormulaEditorNodes(n.num || [])) num.appendChild(ch);
      const den = document.createElement('span');
      den.className = 'fe-frac-den';
      for (const ch of buildFormulaEditorNodes(n.den || [])) den.appendChild(ch);
      box.append(num, den);
      el.append(box, feDelBtn('删除整个分数'));
      out.push(el);
      continue;
    }
    if (n.type === 'text') {
      let parts;
      try { parts = (window.Formula && Formula.textSegments) ? Formula.textSegments(n.text) : [{ text: n.text }]; }
      catch (e) { parts = [{ text: n.text }]; }
      if (!parts || !parts.length) parts = [{ text: n.text || '' }];
      for (const p of parts) {
        if (p.text) out.push(feSeg(p.text, 'span'));
        if (p.sub) out.push(feSeg(p.sub, 'sub', 'fe-sub'));
        if (p.sup) out.push(feSeg(p.sup, 'sup', 'fe-sup'));
      }
    }
  }
  return out;
}
/* 把可视化编辑框的 DOM 拼回公式源码（\sqrt(...) / \frac(a)(b) / 文字里的 ^ 与 _） */
function serializeFormulaEditor(root) {
  if (!root) return '';
  let out = '';
  const kids = root.childNodes;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i];
    if (node.nodeType === 3) { out += node.nodeValue || ''; continue; }
    if (node.nodeType !== 1) continue;
    const cl = node.classList;
    if (cl.contains('fe-del')) continue;
    if (cl.contains('fe-sqrt')) {
      const body = node.querySelector(':scope > .fe-rad-body');
      const deg = node.dataset.degree && node.dataset.degree !== '2' ? node.dataset.degree : '';
      out += '\\sqrt' + (deg ? '[' + deg + ']' : '') + '(' + (body ? serializeFormulaEditor(body) : '') + ')';
    } else if (cl.contains('fe-frac')) {
      const num = node.querySelector(':scope > .fe-frac-box > .fe-frac-num');
      const den = node.querySelector(':scope > .fe-frac-box > .fe-frac-den');
      out += '\\frac(' + (num ? serializeFormulaEditor(num) : '') + ')(' + (den ? serializeFormulaEditor(den) : '') + ')';
    } else if (cl.contains('fe-sup')) {
      const t = (node.textContent || '').replace(/\s+/g, '');
      if (t) out += /^[A-Za-z0-9]$/.test(t) ? '^' + t : '^{' + t + '}';
    } else if (cl.contains('fe-sub')) {
      const t = (node.textContent || '').replace(/\s+/g, '');
      if (t) out += '_' + t;
    } else if (cl.contains('fe-seg')) {
      out += (node.textContent || '').replace(/[\r\n]+/g, '');
    } else {
      out += serializeFormulaEditor(node);
    }
  }
  return out;
}
function rebuildFormulaEditor(src) {
  const root = $('#formulaEdit');
  if (!root) return;
  root.classList.remove('inactive');
  root.innerHTML = '';
  let nodes = [];
  try { nodes = window.Formula ? Formula.parse(src) : [{ type: 'text', text: src }]; }
  catch (e) { nodes = [{ type: 'text', text: src }]; }
  const els = buildFormulaEditorNodes(nodes);
  for (const el of els) root.appendChild(el);
  if (!els.length) root.appendChild(newEmptySeg('点这里输入公式…'));
}
function updateFormulaPreview(srcOpt) {
  const box = $('#formulaPreview');
  if (!box) return;
  const src = srcOpt != null ? srcOpt : getFormulaEditorSource();
  if (!src.trim()) { box.innerHTML = '<span class="hint">（公式为空）</span>'; return; }
  try {
    box.innerHTML = window.Formula && Formula.renderTranscript ? Formula.renderTranscript(src, 15) : esc(src);
  } catch (e) { box.textContent = src; }
}
function getFormulaEditorSource() {
  const ctx = formulaEditCtx;
  if (!ctx) return '';
  if (ctx.mode === 'source') return $('#formulaSrc').value || '';
  return serializeFormulaEditor($('#formulaEdit'));
}
function formulaEditorChanged() {
  const ctx = formulaEditCtx;
  if (!ctx) return;
  ctx.mode = 'visual';
  ctx.dirty = true;
  const src = serializeFormulaEditor($('#formulaEdit'));
  $('#formulaSrc').value = src;
  updateFormulaPreview(src);
}
function focusFeSeg(seg, atEnd) {
  if (!seg) return;
  try { seg.focus(); } catch (e) { }
  try {
    const sel = window.getSelection();
    const r = document.createRange();
    if (seg.firstChild && seg.firstChild.nodeType === 3) {
      const len = (seg.textContent || '').length;
      r.setStart(seg.firstChild, atEnd ? len : 0);
    } else {
      r.setStart(seg, 0);
    }
    r.collapse(true);
    sel.removeAllRanges(); sel.addRange(r);
  } catch (e) { }
}
function getActiveFeSeg() {
  const root = $('#formulaEdit');
  const sel = window.getSelection();
  let seg = null, offset = null;
  if (sel && sel.rangeCount) {
    const r = sel.getRangeAt(0);
    if (root.contains(r.startContainer)) {
      const sc = r.startContainer;
      const node = sc.nodeType === 3 ? sc.parentElement : sc;
      const s = node && node.closest ? node.closest('.fe-seg') : null;
      if (s && root.contains(s)) {
        seg = s;
        offset = sc.nodeType === 3 ? r.startOffset : (s.textContent || '').length;
      }
    }
  }
  if (!seg) {
    const ae = document.activeElement;
    if (ae && root.contains(ae) && ae.classList && ae.classList.contains('fe-seg')) {
      seg = ae;
      offset = (ae.textContent || '').length;
    }
  }
  return { root, seg, offset };
}
function insertFormulaPiece(kind) {
  const ctx = formulaEditCtx; if (!ctx) return;
  const root = $('#formulaEdit');
  if (ctx.mode === 'source') {
    ctx.mode = 'visual';
    ctx.dirty = true;
    rebuildFormulaEditor($('#formulaSrc').value || '');
    $('#formulaReextract').classList.add('hidden');
  }
  const act = getActiveFeSeg();
  let parent = root, anchor = null;
  if (act.seg && root.contains(act.seg)) {
    const seg = act.seg;
    const isEmptyNew = (seg.classList.contains('fe-ph') || seg.classList.contains('fe-new')) && !(seg.textContent || '').trim();
    if (isEmptyNew) {
      parent = seg.parentNode;
      anchor = seg.nextSibling;
      seg.remove();
    } else if (seg.classList.contains('fe-sup') || seg.classList.contains('fe-sub')) {
      parent = seg.parentNode;
      anchor = seg.nextSibling;
    } else {
      const text = seg.textContent || '';
      const k = Math.max(0, Math.min(text.length, act.offset == null ? text.length : act.offset));
      if (k <= 0) {
        parent = seg.parentNode; anchor = seg;
      } else if (k >= text.length) {
        parent = seg.parentNode; anchor = seg.nextSibling;
      } else {
        const after = text.slice(k);
        seg.textContent = text.slice(0, k);
        const afterSeg = feSeg(after, 'span');
        parent = seg.parentNode;
        parent.insertBefore(afterSeg, seg.nextSibling);
        anchor = afterSeg;
      }
    }
  } else {
    const rootPh = root.querySelector(':scope > .fe-ph');
    if (rootPh && !(rootPh.textContent || '').trim()) rootPh.remove();
    parent = root; anchor = null;
  }
  let focusTarget = null;
  if (kind === 'text') {
    const s = newEmptySeg('输入字母/数字');
    parent.insertBefore(s, anchor);
    focusTarget = s;
  } else if (kind === 'sup' || kind === 'sub') {
    const s = feSeg('', kind === 'sup' ? 'sup' : 'sub', (kind === 'sup' ? 'fe-sup' : 'fe-sub') + ' fe-new');
    s.dataset.ph = kind === 'sup' ? '上标' : '下标';
    parent.insertBefore(s, anchor);
    focusTarget = s;
  } else if (kind === 'frac') {
    const el = document.createElement('span');
    el.className = 'fe-node fe-frac';
    const box = document.createElement('span');
    box.className = 'fe-frac-box';
    const num = document.createElement('span');
    num.className = 'fe-frac-num';
    const nseg = newEmptySeg('分子');
    num.appendChild(nseg);
    const den = document.createElement('span');
    den.className = 'fe-frac-den';
    const dseg = newEmptySeg('分母');
    den.appendChild(dseg);
    box.append(num, den);
    el.append(box, feDelBtn('删除整个分数'));
    parent.insertBefore(el, anchor);
    focusTarget = nseg;
  } else if (kind === 'sqrt') {
    let innerSeg = null;
    const el = feRootNode('', (body) => { innerSeg = newEmptySeg('根号内'); body.appendChild(innerSeg); });
    parent.insertBefore(el, anchor);
    focusTarget = innerSeg;
  }
  formulaEditorChanged();
  if (focusTarget) requestAnimationFrame(() => focusFeSeg(focusTarget, true));
}
function openFormulaEditor(img) {
  const q = curQ(); if (!q) return;
  const container = img.closest('.tr-line, .tr-options > span');
  const holder = img.closest('[data-bi]');
  if (!container || !holder) return;
  const bi = Number(holder.dataset.bi);
  const oi = container.matches('.tr-options span') ? Number(container.dataset.oi) : null;
  const imgs = Array.from(container.querySelectorAll('img.mf-img[data-fsrc]'));
  const fi = imgs.indexOf(img);
  const oldRaw = img.dataset.fsrc || '';
  if (!oldRaw || fi < 0) return;
  formulaEditCtx = { qid: q.id, bi, oi, fi, oldRaw, mode: 'visual', dirty: false };
  rebuildFormulaEditor(oldRaw);
  $('#formulaSrc').value = oldRaw;
  $('#formulaAdv').open = false;
  $('#formulaReextract').classList.add('hidden');
  updateFormulaPreview(oldRaw);
  $('#formulaModal').classList.remove('hidden');
  requestAnimationFrame(() => {
    const modal = document.querySelector('#formulaModal .modal');
    if (modal) { try { modal.focus(); } catch (e) { } }
  });
}
function closeFormulaModal() {
  formulaEditCtx = null;
  const m = $('#formulaModal'); if (m) m.classList.add('hidden');
  const root = $('#formulaEdit'); if (root) root.innerHTML = '';
}
function applyFormulaEdit() {
  const ctx = formulaEditCtx;
  if (!ctx) return;
  let newRaw;
  if (ctx.mode === 'source') {
    newRaw = ($('#formulaSrc').value || '').trim();
    if (!newRaw) { toast('公式不能为空'); return; }
    if (newRaw === ctx.oldRaw) { closeFormulaModal(); return; }
  } else {
    if (!ctx.dirty) { closeFormulaModal(); return; }   // 没改动就不写库（避免无意义规范化/升版本）
    newRaw = serializeFormulaEditor($('#formulaEdit')).trim();
    if (!newRaw) { toast('公式不能为空；要删掉整个公式请用「编辑文字」'); return; }
    if (newRaw === ctx.oldRaw) { closeFormulaModal(); return; }
  }
  const q = qById(ctx.qid);
  if (!q) { closeFormulaModal(); return; }
  const tr = transcriptOf(q);
  const blocks = (tr && tr.blocks) || [];
  const blk = blocks[ctx.bi];
  if (!blk) { toast('题目内容已变化，请重新打开这道题'); closeFormulaModal(); return; }
  let text;
  if (blk.type === 'options') {
    if (!Array.isArray(blk.items) || ctx.oi == null || blk.items[ctx.oi] == null) {
      toast('题目内容已变化，请重新打开'); closeFormulaModal(); return;
    }
    text = String(blk.items[ctx.oi]);
  } else {
    text = String(blk.text || '');
  }
  const pos = nthIndexOf(text, ctx.oldRaw, ctx.fi);
  if (pos < 0) {
    toast('找不到原公式的位置（题目可能已被修改），请重新双击公式'); closeFormulaModal(); return;
  }
  const updated = text.slice(0, pos) + newRaw + text.slice(pos + ctx.oldRaw.length);
  if (blk.type === 'options') blk.items[ctx.oi] = updated; else blk.text = updated;
  // 与编辑文字一致：题干文字变了，旧解析标记「基于改之前」，题干版本 +1 让它失效
  const trv = Number(tr.version) || 1;
  for (const pg of analysesOf(q)) {
    if (pg.text && !pg.basedOn) pg.basedOn = { version: trv, at: new Date().toISOString() };
  }
  tr.version = trv + 1;
  closeFormulaModal();
  markDirty();
  renderTranscript(q);
  updateTranscriptHead();
  toast('公式已更新，正在保存…', 1500);
  saveState(true, { qid: q.id }).then((ok) => {
    if (ok) toast('公式已更新并保存', 2000);
  });
}

let figPickerBlockIdx = null;
function openFigPicker(blockIdx) {
  const q = curQ(), tr = q && transcriptOf(q);
  const buf = editState && editState.buf;
  const blk = buf && buf[blockIdx];
  if (!tr || !blk || blk.type !== 'figures') return;
  figPickerBlockIdx = blockIdx;
  const cur = new Set((blk.items || []).map((it) => it.dg));
  const list = $('#figPickerList');
  const dgs = tr.diagrams || [];
  list.innerHTML = dgs.length
    ? dgs.map((d) => `<label class="fig-pick-item"><input type="checkbox" value="${esc(d.id)}" ${cur.has(d.id) ? 'checked' : ''}><span class="fig-pick-id mono">${esc(d.id)}</span><span>${esc(d.label || '示意图')}</span></label>`).join('')
    : '<p class="hint">这道题还没有示意图。先在题图上「框选示意图」或「＋ 示意图」新增。</p>';
  $('#figPickerModal').classList.remove('hidden');
}
function closeFigPicker() { figPickerBlockIdx = null; $('#figPickerModal').classList.add('hidden'); }

function bind() {
  // 公式可视化编辑弹窗
  $('#formulaClose').onclick = closeFormulaModal;
  $('#formulaCancel').onclick = closeFormulaModal;
  $('#formulaApply').onclick = applyFormulaEdit;
  const feRoot = $('#formulaEdit');
  feRoot.addEventListener('input', () => {
    if (!formulaEditCtx) return;
    formulaEditorChanged();
  });
  feRoot.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) e.preventDefault();   // 不往公式里插换行
  });
  feRoot.addEventListener('paste', (e) => {
    e.preventDefault();
    const t = ((e.clipboardData || window.clipboardData).getData('text/plain') || '').replace(/[\r\n]+/g, '');
    try { document.execCommand('insertText', false, t); } catch (err) { }
    formulaEditorChanged();
  });
  feRoot.addEventListener('mousedown', (e) => {
    if (e.target.closest('.fe-del, .fe-root-unwrap')) e.preventDefault();   // 点按钮不要先让输入框失焦
  });
  // 根号操作条：移入立即保持显示，移出后延迟 320ms 再隐藏（鼠标跨过缝隙/操作条时不会一闪就没）
  let feToolsHideTimer = null;
  feRoot.addEventListener('mouseover', (e) => {
    const node = e.target.closest('.fe-node.fe-sqrt');
    if (!node) return;
    clearTimeout(feToolsHideTimer);
    $$('#formulaEdit .fe-node.fe-sqrt.tools-open').forEach((n) => { if (n !== node) n.classList.remove('tools-open'); });
    node.classList.add('tools-open');
  });
  feRoot.addEventListener('mouseout', (e) => {
    const node = e.target.closest('.fe-node.fe-sqrt');
    if (!node) return;
    const to = e.relatedTarget;
    if (to && node.contains(to)) return;
    clearTimeout(feToolsHideTimer);
    feToolsHideTimer = setTimeout(() => { node.classList.remove('tools-open'); }, 320);
  });
  feRoot.addEventListener('change', (e) => {
    const sel = e.target.closest('.fe-root-deg');
    if (!sel || !formulaEditCtx) return;
    const node = sel.closest('.fe-node.fe-sqrt');
    if (!node) return;
    const deg = String(sel.value || '2');
    const dv = node.querySelector(':scope > .fe-root-deg-view');
    if (deg === '2') {
      delete node.dataset.degree;
      if (dv) { dv.textContent = ''; dv.style.display = 'none'; }
    } else {
      node.dataset.degree = deg;
      if (dv) { dv.textContent = deg; dv.style.display = ''; }
    }
    formulaEditorChanged();
  });
  feRoot.addEventListener('click', (e) => {
    if (!formulaEditCtx) return;
    const unwrap = e.target.closest('.fe-root-unwrap');
    if (unwrap) {
      e.preventDefault(); e.stopPropagation();
      const node = unwrap.closest('.fe-node.fe-sqrt');
      const body = node && node.querySelector(':scope > .fe-rad-body');
      if (!node || !body || !node.parentNode) return;
      while (body.firstChild) node.parentNode.insertBefore(body.firstChild, node);
      node.parentNode.removeChild(node);
      if (!feRoot.children.length) feRoot.appendChild(newEmptySeg('点这里输入公式…'));
      formulaEditorChanged();
      return;
    }
    const del = e.target.closest('.fe-del');
    if (!del) return;
    e.preventDefault(); e.stopPropagation();
    const node = del.closest('.fe-node');
    if (!node || !node.parentNode) return;
    node.parentNode.removeChild(node);
    if (!feRoot.children.length) feRoot.appendChild(newEmptySeg('点这里输入公式…'));
    formulaEditorChanged();
  });
  // 插入工具条：按下时保持编辑区光标/选区不丢，点击后按当前光标位置插入
  const feTools = $('#formulaTools');
  feTools.addEventListener('mousedown', (e) => {
    if (e.target.closest('.fe-tool-btn')) e.preventDefault();
  });
  feTools.addEventListener('click', (e) => {
    const btn = e.target.closest('.fe-tool-btn');
    if (!btn || !formulaEditCtx) return;
    e.preventDefault();
    insertFormulaPiece(btn.dataset.feInsert);
  });
  $('#formulaSrc').addEventListener('input', () => {
    if (!formulaEditCtx) return;
    formulaEditCtx.mode = 'source';
    formulaEditCtx.dirty = true;
    $('#formulaEdit').classList.add('inactive');
    $('#formulaReextract').classList.remove('hidden');
    updateFormulaPreview($('#formulaSrc').value);
  });
  $('#formulaReextract').onclick = () => {
    const ctx = formulaEditCtx; if (!ctx) return;
    const src = $('#formulaSrc').value || '';
    ctx.mode = 'visual';
    ctx.dirty = true;
    rebuildFormulaEditor(src);
    $('#formulaReextract').classList.add('hidden');
    updateFormulaPreview(src);
  };
  $('#formulaModal').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); applyFormulaEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFormulaModal(); }
  });
  $('#formulaModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeFormulaModal(); });
  // 可横向滚动的按钮栏：支持鼠标按住拖动
  $$('.top-actions, .tr-head, .viewer-actions, .sidebar-actions').forEach(bindHScrollDrag);
  initCartUI();   // 试题篮：加入/清空/导出/长按拖动排序
  // 行内图组：选择示意图弹窗
  $('#figPickerClose').onclick = closeFigPicker;
  $('#figPickerDone').onclick = () => {
    if (figPickerBlockIdx == null || !editState || !Array.isArray(editState.buf)) { closeFigPicker(); return; }
    const blk = editState.buf[figPickerBlockIdx];
    const q = curQ(), tr = q && transcriptOf(q);
    if (!blk || blk.type !== 'figures') { closeFigPicker(); return; }
    const old = new Map((blk.items || []).map((it) => [it.dg, it]));
    const checked = new Set($$('#figPickerList input[type=checkbox]:checked').map((i) => i.value));
    const items = [];
    for (const d of ((tr && tr.diagrams) || [])) if (checked.has(d.id)) {
      const o = old.get(d.id) || { dg: d.id, w: Math.round((Number(d.width) || DG_ZOOM_DEFAULT) * 100) };
      items.push({ ...o });
    }
    const idx = figPickerBlockIdx;
    if (items.length) editState.buf[idx] = { ...blk, items };
    else editState.buf.splice(idx, 1);
    closeFigPicker();
    renderTranscript(curQ());
  };
  // 卡片网格事件委托（虚拟滚动下卡片会被反复替换，绑在 #grid 上一次即可）
  $('#grid').addEventListener('click', async (ev) => {
    const cartBtn = ev.target.closest('.card-cart-btn');
    if (cartBtn) { ev.preventDefault(); ev.stopPropagation(); toggleCart(cartBtn.dataset.cart); return; }
    const card = ev.target.closest('.card');
    if (!card || ev.target.closest('.card-pick')) return;   // 点复选框不打开详情
    if (dirty || editState) {
      const ok = await saveState(true, { qid: currentId });   // 直接点另一张卡片：PATCH 只存当前题
      if (!ok) { toast('当前题改动保存失败，先不切换', 5000); return; }
    }
    openDetail(card.dataset.id);
  });
  $('#grid').addEventListener('change', (ev) => {
    const el = ev.target.closest('.pick-box');
    if (!el) return;
    if (el.checked) selected.add(el.dataset.pick); else selected.delete(el.dataset.pick);
    const c = el.closest('.card'); if (c) c.classList.toggle('picked', el.checked);
    refreshBatchBar();
  });
  window.addEventListener('scroll', scheduleGridWindow, { passive: true });
  window.addEventListener('resize', scheduleGridWindow);
  // ★ 搜索改为显式触发：输入时不搜索，按 Enter 或点放大镜才执行（避免每敲一个字符都重算整库）
  const applySearch = () => {
    filters.q = $('#q').value.trim();
    filters.allowFuzzy = true;   // 每次新搜索恢复容错；想只看精确结果就点「≈ 相近结果」上的 ×
    renderGrid(); renderActiveFilters();
  };
  $('#q').addEventListener('input', (e) => { $('#btnClearQ').classList.toggle('hidden', !e.target.value); });
  $('#btnClearQ').classList.toggle('hidden', !$('#q').value);
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applySearch(); } });
  $('#btnSearch').onclick = applySearch;
  $('#btnClearQ').onclick = () => {
    $('#q').value = ''; filters.q = ''; filters.allowFuzzy = true;
    $('#btnClearQ').classList.add('hidden');
    renderGrid(); renderActiveFilters(); $('#q').focus();
  };
  $('#tagMode').addEventListener('change', (e) => { filters.tagMode = e.target.value; renderGroupFilters(); renderGrid(); toast(e.target.value === 'exact' ? '标签已切到精确：同一组里要同时满足' : '标签已切到广泛：同一组里满足任一即可'); });
  $('#sort').addEventListener('change', (e) => { filters.sort = e.target.value; renderGrid(); });
  $('#showArchived').addEventListener('change', (e) => { filters.archived = e.target.checked; renderGrid(); });
  $('#onlyStale').addEventListener('change', (e) => { filters.stale = e.target.checked; renderGrid(); });
  $('#rateFilter').addEventListener('change', (e) => { filters.rate = e.target.value; renderGrid(); });
  $('#analysisFilter').addEventListener('change', (e) => { filters.analysis = e.target.value; renderGrid(); });
  $('#btnReset').onclick = () => {
    filters.q = ''; filters.tags = {}; filters.range = {}; filters.sort = 'newest'; filters.archived = false; filters.stale = false;
    filters.rate = ''; filters.analysis = '';
    filters.tagMode = 'exact'; filters.allowFuzzy = true; filters.includeChildren = true; filters.forceOr.clear();
    $('#q').value = ''; $('#btnClearQ').classList.add('hidden'); $('#showArchived').checked = false; $('#onlyStale').checked = false;
    $('#includeChildren').checked = true;
    $('#rateFilter').value = ''; $('#analysisFilter').value = ''; $('#tagMode').value = 'exact';
    openGroups.clear();
    renderAll();
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.group-filter')) $$('.group-filter').forEach((d) => { d.open = false; });
    if (!e.target.closest('.top-menu')) { const m = document.querySelector('.top-menu'); if (m) m.open = false; }
  });

  $('#detailClose').onclick = () => closeDetail(false);
  $('#btnPrevQ').onclick = () => gotoAdjacent(-1);
  $('#btnNextQ').onclick = () => gotoAdjacent(1);
  $('#detail').addEventListener('click', (e) => { if (e.target.id === 'detail') closeDetail(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#tagPickerModal').classList.contains('hidden')) $('#tagPickerModal').classList.add('hidden');
      else if (!$('#detail').classList.contains('hidden')) closeDetail(false);
      else $$('.overlay').forEach((o) => o.classList.add('hidden'));
    }
    // 详情打开时，← → 也能翻题（输入框 / 下拉 / 滑块聚焦时不抢键）
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !$('#detail').classList.contains('hidden')) {
      const tag = ((document.activeElement || {}).tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      gotoAdjacent(e.key === 'ArrowLeft' ? -1 : 1);
    }
  });
  ['#dTitleInput', '#dSource', '#dNote'].forEach((sel) => $(sel).addEventListener('input', (e) => {
    const q = curQ(); if (!q) return;
    q[sel === '#dTitleInput' ? 'title' : sel === '#dSource' ? 'source' : 'note'] = e.target.value;
    q.updatedAt = new Date().toISOString();
    markDirty();
  }));
  $('#btnSave').onclick = async () => {
    if (await saveState()) { renderStats(); renderGrid(); }
  };
  $('#btnArchive').onclick = () => {
    const q = curQ();
    q.status = q.status === 'archived' ? 'active' : 'archived';
    markDirty();
    saveState(true).then(() => { renderAll(); toast(q.status === 'archived' ? '已归档' : '已取消归档'); });
  };
  // 大改题干时的逃生口：整题复制成一道独立新题（标签 / 转录 / 解析 / 图片都带过去）
  $('#btnDuplicate').onclick = async () => {
    const q = curQ();
    if (!q) return;
    if (dirty && !(await saveState(true))) { toast('刚才的改动没保存成功，先别复制', 4200); return; }
    const btn = $('#btnDuplicate');
    btn.disabled = true;
    try {
      const r = await api('/api/duplicate', { method: 'POST', body: JSON.stringify({ id: q.id }) });
      await loadState();
      toast(`已生成副本 ${r.questionId}（标签 / 转录 / 解析${r.files ? ' / 图片' : ''}都复制过来了），直接改它就行`, 5200);
      openDetail(r.questionId);
    } catch (e) {
      toast('复制失败：' + e.message, 5000);
    } finally { btn.disabled = false; }
  };
  $('#btnDelete').onclick = () => {
    const q = curQ();
    if (!confirm(`删除这道题「${q.title || q.id}」？\n题目记录及服务器上保存的该题图片副本会一起删除（你自己电脑上的原始照片不受影响）。`)) return;
    for (const im of (q.images || [])) queueImageDelete(im);
    S.questions = S.questions.filter((x) => x.id !== q.id);
    pendingRefresh = false;   // 别让待刷新把刚删掉的题目又拉回来
    closeDetail(true);
    saveState(true).then(() => { renderAll(); toast('已删除（服务器图片副本已一并清理）'); });
  };
  $('#btnZoomIn').onclick = () => { zoom = Math.min(2.5, +(zoom + 0.25).toFixed(2)); applyZoom(); };
  $('#btnZoomOut').onclick = () => { zoom = Math.max(0.3, +(zoom - 0.25).toFixed(2)); applyZoom(); };

  // 上传
  const openUpload = () => {
    if (dirty) { toast('请先保存当前题目的改动'); return; }
    pendingFiles.forEach((f) => f._url && URL.revokeObjectURL(f._url));
    pendingFiles = [];
    renderUploadPreview();
    $('#uploadModal').querySelector('h2').textContent = '上传题目图片';
    $('#uploadModal .upload-options').classList.remove('hidden');
    $('#uploadModal').classList.remove('hidden');
  };
  $('#btnUpload').onclick = openUpload;
  $('#filePick').addEventListener('change', (e) => { addFiles(Array.from(e.target.files || [])); e.target.value = ''; });
  $('#dropZone').onclick = () => $('#filePick').click();
  ['dragenter', 'dragover'].forEach((ev) => $('#dropZone').addEventListener(ev, (e) => { e.preventDefault(); $('#dropZone').style.borderColor = '#2563a8'; }));
  ['dragleave', 'drop'].forEach((ev) => $('#dropZone').addEventListener(ev, (e) => { e.preventDefault(); $('#dropZone').style.borderColor = ''; }));
  $('#dropZone').addEventListener('drop', (e) => addFiles(Array.from(e.dataTransfer.files || [])));
  $('#uploadClose').onclick = $('#btnCancelUpload').onclick = () => $('#uploadModal').classList.add('hidden');
  $('#btnStartUpload').onclick = async () => {
    const files = pendingFiles.slice();
    if (!files.length) return;
    const mode = ($('input[name=upMode]:checked') || {}).value || 'separate';
    const role = $('#upRole').value;
    $('#btnStartUpload').disabled = true;
    const created = await uploadFiles(files, { merge: mode === 'merge', role });
    $('#btnStartUpload').disabled = false;
    $('#uploadModal').classList.add('hidden');
    pendingFiles = [];
    const uniq = Array.from(new Set(created));
    if (uniq.length === 1) openDetail(uniq[0]);   // 只建了一题，直接进去打标签
  };
  $('#imgPicker').addEventListener('change', () => {
    activeImage = Number($('#imgPicker').value); renderImages(curQ());
  });
  $('#imgRole').addEventListener('change', () => {
    const q = curQ(); if (!q || !q.images[activeImage]) return;
    q.images[activeImage].role = $('#imgRole').value;
    markDirty(); renderImages(curQ()); renderTranscript(curQ());
  });
  $('#btnAddImage').onclick = () => $('#filePickAppend').click();
  $('#filePickAppend').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length || !curQ()) return;
    await uploadFiles(files, { questionId: currentId, role: 'both' });
    renderDetail(false);
  });

  // 查重
  $('#btnDupes').onclick = () => runDupScan();

  // 手动备份：不管到没到 3 天、有没有改动，点一下就备一份（覆盖更老的那份）
  $('#btnBackup').onclick = async () => {
    const btn = $('#btnBackup');
    if (btn.disabled) return;
    if (!confirm('立即备份一份整库？\n\n· 包含题图、解析、标签、评分等全部内容\n· 磁盘上只保留 2 份，会覆盖更老的那一份')) return;
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '备份中…';
    try {
      const r = await api('/api/backup/run', { method: 'POST' });
      const m = r.manifest || {};
      toast(`备份完成：${m.questions} 题 · ${((m.totalBytes || 0) / 1048576).toFixed(1)} MB · ${m.createdAtLocal || ''}`, 7000);
    } catch (e) {
      toast('备份失败：' + e.message, 9000);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  };
  $('#dupRescan').onclick = () => runDupScan();
  $('#dupClose').onclick = $('#btnDupDone').onclick = () => $('#dupModal').classList.add('hidden');

  // 类目
  $('#btnTaxonomy').onclick = () => {    if (dirty) { toast('请先保存当前题目的改动'); return; }
    renderTaxonomy(); $('#taxModal').classList.remove('hidden');
  };
  $('#taxClose').onclick = $('#btnTaxDone').onclick = () => { $('#taxModal').classList.add('hidden'); renderAll(); };
  $('#btnAddGroup').onclick = () => {
    const key = $('#newGroupKey').value.trim().replace(/[^a-zA-Z0-9_]/g, '');
    const label = $('#newGroupLabel').value.trim();
    if (!key || !label) { toast('英文 key 和显示名都要填'); return; }
    if (S.taxonomy[key]) { toast('这个 key 已经存在'); return; }
    S.taxonomy[key] = { label, hint: '你自己新增的类目组', terms: [] };
    $('#newGroupKey').value = ''; $('#newGroupLabel').value = '';
    saveState(true).then(() => { renderTaxonomy(); renderAll(); toast(`已新增「${label}」，筛选栏和侧边栏里已经能用了`); });
  };

  // 全文转录：复制 / 框选重裁 / 窗口变化时重算浮动图
  $('#btnCopyTranscript').onclick = async () => {
    commitTextEdit();   // 编辑中直接点复制，先提交文字，保证复制的是最新内容
    const q = curQ(), tr = q && transcriptOf(q);
    if (!tr) { toast('这道题还没有转录'); return; }
    const btn = $('#btnCopyTranscript');
    const plain = transcriptPlainText(tr);
    btn.disabled = true;
    // 示意图准备失败只丢图，不能连文字的富文本（下角标 / 公式）一起退化成纯文字
    let clips = [], clipWarn = '';
    try {
      clips = (tr.diagrams || []).length ? await prepareClipImages(q, tr) : [];
    } catch (e) {
      clipWarn = '示意图准备失败，本次只复制了文字（下角标与公式仍在）';
      console.warn('[复制全文] 示意图准备失败', e);
    }
    try {
      const html = transcriptRichHtml(tr, clips);
      const ok = await copyRichToClipboard(html, plain);
      if (!ok) throw new Error('富文本复制失败');
      toast(clipWarn || (clips.length
        ? `已复制全文：文字 + ${clips.length} 张示意图（Word 里按 Ctrl+V 后选「保留源格式」，否则下角标会变回 m_A）`
        : '已复制全文（Word 里按 Ctrl+V 后选「保留源格式」，否则下角标会变回 m_A）'), 6000);
    } catch (e) {
      // 真兜底：只有富文本整条链路都失败才退纯文字，且明确告知后果
      const ok = await copyToClipboard(plain);
      toast(ok ? '富文本复制失败，已退回纯文字：Word 里会看到 m_A 字面，不是下角标' : '复制失败，请手动选中文字', 9000);
    } finally { btn.disabled = false; }
  };
  $('#btnCropDiagram').onclick = () => toggleCropMode();
  $('#btnAddDiagram').onclick = () => {
    if (cropMode) { toggleCropMode(); return; }   // 已在拖框中则取消
    beginCrop('__new__');
  };
  $('#imgStage').addEventListener('pointerdown', (e) => {
    if (cropMode && e.target.id === 'bigImg') { e.preventDefault(); startCrop(e); return; }
    if (!cropMode) selectDiagram(null);   // 非框选模式点题图 = 点空白，取消高亮
  });
  window.addEventListener('resize', () => { const q = curQ(); if (q) layoutAllDiagrams(q); });

  // 答案解析栏：视图切换 / 复制提示词 / 复制解析 / 上传答案截图
  $('#btnToggleAnalysis').onclick = () => setTranscriptView(transcriptView === 'analysis' ? 'transcript' : 'analysis');
  $('#btnAiAnalysis').onclick = async () => {
    const q = curQ(); if (!q) { toast('请先打开一道题'); return; }
    const ok = await copyToClipboard(analysisPrompt(q.id, activePageNo(q) || 1));
    toast(ok ? `已复制 ${q.id} 的解析指引（格式 ${analysisFormatInfo().version}），粘贴给任意对话即可` : '复制失败，请手动选中', 4000);
  };
  $('#btnCopyAnalysis').onclick = async () => {
    commitTextEdit();
    const q = curQ();
    const pg = q ? activePage(q) : null;
    const t = pg ? String(pg.text || '') : '';
    if (!t.trim()) { toast('还没有解析内容'); return; }
    // 与「复制全文」一样给 Word 一份富文本：角标渲染成 <sub>；纯文本仍是 W_A 字面
    const html = `<html><head><meta charset="utf-8"></head><body style="${ANALYSIS_RICH_STYLE}">${richLine(t)}</body></html>`;
    const ok = await copyRichToClipboard(html, t);
    toast(ok ? '已复制解析全文（Word 选「保留源格式」可看到下角标）' : '复制失败，请手动选中');
  };
  $('#btnAddAnswerImage').onclick = () => $('#answerImageInput').click();
  async function addAnswerFiles(list) {
    const imgs = Array.from(list || []).filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) { toast('没有可用的图片文件'); return; }
    const q = curQ(); if (!q) { toast('请先打开一道题'); return; }
    if (transcriptView !== 'analysis') setTranscriptView('analysis');
    const pg = ensurePage(q);
    await uploadFiles(imgs, { questionId: q.id, role: 'answer', page: pg.id });
    renderImages(curQ()); renderTranscript(curQ());
    toast(`已添加 ${imgs.length} 张答案截图（只在解析栏显示）`);
  }
  $('#answerImageInput').onchange = async (e) => {
    await addAnswerFiles(e.target.files || []);
    e.target.value = '';
  };
  const trBody = $('#transcriptBody');
  // 双击公式图片 → 打开可视化公式编辑框（改完写回原段落并重新渲染）
  trBody.addEventListener('dblclick', (e) => {
    const wrap = e.target.closest('.mf-f');
    const img = e.target.closest('img.mf-img[data-fsrc]') || (wrap && wrap.querySelector('img.mf-img[data-fsrc]'));
    if (!img || editState || transcriptView !== 'transcript') return;
    e.preventDefault(); e.stopPropagation();
    openFormulaEditor(img);
  });
  // 点转录区空白处 → 取消示意图高亮（点示意图本身由 selectDiagram 接管，不冲突）
  trBody.addEventListener('click', (e) => {
    if (!e.target.closest('.tr-diagram')) selectDiagram(null);
  });
  // 解析页标签：切换 / 新增 / 删除。切页前先提交正在编辑的文字，避免写错页。
  trBody.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-an-tab]');
    const add = e.target.closest('[data-an-add]');
    const del = e.target.closest('[data-an-del]');
    if (!tab && !add && !del) return;
    e.stopPropagation();
    const q = curQ(); if (!q) return;
    if (tab) {
      if (editState) commitTextEdit();
      setActivePage(q, tab.dataset.anTab);
      renderTranscript(curQ());
      return;
    }
    if (add) {
      if (editState) commitTextEdit();
      addAnalysisPage(q);
      renderTranscript(curQ());
      toast('已新增一页空白解析：和刚上传的题一样，可直接编辑、贴自己的解析或交给 AI 写', 4200);
      return;
    }
    if (del) {
      const arr = analysesOf(q), cur = activePage(q);
      if (!cur) return;
      const no = arr.indexOf(cur) + 1;
      if (!confirm(`删除第 ${no} 页解析？这页的文字与答案截图会一起移除（保存后服务器副本也会删除），其它页不受影响。`)) return;
      if (editState) commitTextEdit();
      // 本页答案图一并移除（倒序 splice，避免索引漂移）
      const kill = (q.images || []).map((im, idx) => ({ im, idx }))
        .filter(({ im }) => im && im.role === 'answer' && (im.page || 'p1') === cur.id);
      for (let k = kill.length - 1; k >= 0; k--) {
        queueImageDelete(kill[k].im);
        q.images.splice(kill[k].idx, 1);
      }
      const i = arr.indexOf(cur);
      arr.splice(i, 1);
      if (arr.length) setActivePage(q, arr[Math.min(i, arr.length - 1)].id);
      else delete q.custom.activeAnalysis;
      markDirty();
      renderTranscript(curQ());
      toast(`已删除第 ${no} 页解析`);
    }
  });
  // 编辑按钮 / 双击文字进入编辑态；编辑区输入、增删段、完成、取消
  $('#btnEditContent').onclick = () => { if (editState) commitTextEdit(); else startTextEdit(); };
  trBody.addEventListener('dblclick', (e) => {
    if (editState) return;
    if (e.target.closest('input, textarea, select, button, .tr-diagram, .tr-ans-fig, .tr-dropzone, .mf-f')) return;
    if (e.target.closest('.tr-text, .tr-analysis')) startTextEdit();
  });
  trBody.addEventListener('input', (e) => {
    if (!editState) return;
    const ta = e.target.closest('.tr-edit-input, .tr-analysis-editor');
    if (!ta) return;
    autoGrow(ta);
    syncBufFromEditor();
    if (transcriptView === 'transcript') {    // 文字变高时，右下方的示意图跟着下移
      clearTimeout(editLayoutTimer);
      editLayoutTimer = setTimeout(() => { const q = curQ(); if (q) layoutAllDiagrams(q); }, 160);
    }
  });
  trBody.addEventListener('change', (e) => {
    if (editState && e.target.closest('.tr-edit-type')) syncBufFromEditor();
  });
  trBody.addEventListener('click', (e) => {
    const add = e.target.closest('[data-edit-add]');
    const addFig = e.target.closest('[data-edit-add-fig]');
    const figPick = e.target.closest('[data-edit-figpick]');
    const figUp = e.target.closest('[data-edit-figup]');
    const figDown = e.target.closest('[data-edit-figdown]');
    const del = e.target.closest('[data-edit-del]');
    const done = e.target.closest('[data-edit-done]');
    const cancel = e.target.closest('[data-edit-cancel]');
    if (!add && !addFig && !figPick && !figUp && !figDown && !del && !done && !cancel) return;
    e.stopPropagation();
    if (done) { commitTextEdit(); toast('文字已更新，关闭详情时自动保存', 2200); return; }
    if (cancel) { cancelTextEdit(); return; }
    if (!editState) return;
    syncBufFromEditor();
    if (figPick) { openFigPicker(Number(figPick.dataset.editFigpick)); return; }
    if (figUp || figDown) {
      const idx = Number(figUp ? figUp.dataset.editFigup : figDown.dataset.editFigdown);
      const j = idx + (figUp ? -1 : 1);
      if (j >= 0 && j < editState.buf.length) {
        const [blk] = editState.buf.splice(idx, 1);
        editState.buf.splice(j, 0, blk);
        renderTranscript(curQ());
      }
      return;
    }
    if (addFig) {
      const q = curQ(), tr = q && transcriptOf(q);
      const refs = inlineDiagramIds(editState.buf);
      const floating = ((tr && tr.diagrams) || []).filter((d) => !refs.has(d.id));
      if (!floating.length) { toast('没有可插入的示意图：当前示意图都已经在图组里，或还没有框选示意图'); return; }
      editState.buf.push({ type: 'figures', align: 'center', items: floating.map((d) => ({ dg: d.id, w: Math.round((Number(d.width) || DG_ZOOM_DEFAULT) * 100) })) });
      renderTranscript(q);
      toast('已插入图组，可用 ↑ / ↓ 调整它在文字中的位置');
      return;
    }
    if (add) editState.buf.push({ type: 'sub', text: '' });
    if (del) editState.buf.splice(Number(del.dataset.editDel), 1);
    renderTranscript(curQ());
    if (add) {
      const rows = $$('#transcriptBody .tr-edit-input');
      if (rows.length) rows[rows.length - 1].focus();
    }
  });
  let trDragDepth = 0;
  const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
  ['dragenter', 'dragover'].forEach((ev) => trBody.addEventListener(ev, (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (ev === 'dragenter') trDragDepth++;
    trBody.classList.add('dragover');
  }));
  trBody.addEventListener('dragleave', (e) => {
    trDragDepth = Math.max(0, trDragDepth - 1);
    if (!trDragDepth) trBody.classList.remove('dragover');
  });
  trBody.addEventListener('dragstart', (e) => {
    if (e.target.tagName === 'IMG') e.preventDefault();
  });
  document.addEventListener('dragend', () => {
    trDragDepth = 0; trBody.classList.remove('dragover');
  });
  trBody.addEventListener('drop', async (e) => {
    e.preventDefault();
    trDragDepth = 0; trBody.classList.remove('dragover');
    if (!hasFiles(e)) return;
    await addAnswerFiles((e.dataTransfer && e.dataTransfer.files) || []);
  });
  trBody.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-ans-del]');
    if (del) {
      e.stopPropagation();
      const idx = Number(del.dataset.ansDel);
      const q = curQ(); if (!q || !q.images[idx]) return;
      if (!confirm('从这道题移除这张答案截图？保存后服务器上这份图片副本会一起删除（你自己电脑上的原始照片不受影响）。')) return;
      queueImageDelete(q.images[idx]);
      q.images.splice(idx, 1);
      markDirty(); renderImages(curQ()); renderTranscript(curQ());
      toast('已移除答案截图，保存后服务器副本会一并删除');
      return;
    }
    // 解析失效提示条：「我已核对」= 把基准版本更新为当前题干版本，提示随之消失
    if (e.target.closest('[data-mark-reviewed]')) {
      e.stopPropagation();
      const q = curQ(); if (!q) return;
      q.custom = q.custom || {};
      const pg = activePage(q);
      if (!pg) return;
      const trv = Number(((q.custom.transcript || {}).version)) || 1;
      pg.basedOn = { version: trv, at: new Date().toISOString() };
      markDirty();
      renderTranscript(q);
      toast('已标记为「按当前题干核对过」，这条提示不会再出现', 3200);
      await saveState(true);
      return;
    }
    // 解析失效提示条：「交给 AI 重写」= 复制一段明确要求按新题干重写的提示词
    if (e.target.closest('[data-rewrite-analysis]')) {
      e.stopPropagation();
      const q = curQ(); if (!q) return;
      const ok = await copyToClipboard(analysisRewritePrompt(q.id, activePageNo(q) || 1));
      toast(ok ? '已复制「按新题干重写解析」的提示词，粘贴给任意对话即可' : '复制失败，请手动选中', 4200);
      return;
    }
    if (e.target.closest('.tr-dropzone')) $('#answerImageInput').click();
  });

  // 交给 AI：复制带题号的简短接手指引
  // 点题号直接复制（比单独放一个「复制题号」按钮更省地方，手机上也好按）
  $('#dId').onclick = async () => {
    const q = curQ();
    if (!q) return;
    const ok = await copyToClipboard(q.id);
    const btn = $('#dId'), ico = $('#dIdIco');
    if (ok) {
      btn.classList.add('copied');
      ico.textContent = '✓';
      toast(`题号已复制：${q.id}`, 2500);
      setTimeout(() => { btn.classList.remove('copied'); ico.textContent = '⧉'; }, 1600);
    } else {
      toast('复制失败，请手动选中题号', 4000);
    }
  };
  $('#btnCopyHandoff').onclick = async () => {
    const q = curQ();
    if (!q) { toast('请先打开一道题'); return; }
    const ok = await copyToClipboard(handoffPrompt(q.id));
    toast(ok ? `已复制 ${q.id} 的接手指引，粘贴给任意对话即可` : '复制失败，请手动选中', 4000);
  };

  // 标签选择器
  $('#tagPickerSearch').addEventListener('input', (e) => { tagPickerQuery = e.target.value; renderTagPicker(); });
  $('#tagPickerClose').onclick = $('#btnTagPickerDone').onclick = () => $('#tagPickerModal').classList.add('hidden');

  // 说明
  $('#btnHelp').onclick = () => $('#helpModal').classList.remove('hidden');
  $('#helpClose').onclick = $('#btnHelpDone').onclick = () => $('#helpModal').classList.add('hidden');
  $('#btnShutdown').onclick = async () => {
    if (!confirm('停止题库服务？\n\n停止后电脑和手机都打不开页面，但数据不会丢失。\n下次双击桌面「物理题库（无窗口）」即可重新启动。')) return;
    try { await fetch('/api/shutdown' + QS, { method: 'POST' }); } catch { }
    $('#helpModal').classList.add('hidden');
    toast('服务已停止。下次双击桌面「物理题库（无窗口）」重新启动', 8000);
  };
  $$('.overlay').forEach((o) => o.addEventListener('click', (e) => {
    if (e.target === o && o.id !== 'detail' && o.id !== 'uploadModal' && o.id !== 'taxModal') o.classList.add('hidden');
  }));
}

(async function init() {
  bind();
  try { await loadState(); } catch (e) { toast('读取数据失败：' + e.message, 8000); return; }
  bindBatchUI();   // 依赖 S.taxonomy 填下拉，必须在 loadState 之后
  bindTreeUI();
  connectSSE();
  // 打开题库时判一次「该不该备份」：距上次 ≥3 天且有改动才备，否则什么都不做。
  // 备份在服务端独立进程里跑，不阻塞页面；这里只负责给个提示。
  fetch('/api/backup/status' + QS).then((r) => r.json()).then((j) => {
    if (!j || !j.ok) return;
    const justStarted = j.startedAt && Date.now() - j.startedAt < 3 * 60 * 1000;
    if (justStarted) toast('已自动备份：' + (j.why || '题库有改动'), 6000);
  }).catch(() => { });
  fetch('/api/info' + QS).then((r) => r.json()).then((j) => {
    INFO = j;
    const el = $('#lanAddr');
    if (el) {
      const a = (j.lan || [])[0];
      el.textContent = a ? `http://${a.address}:${j.port}` : '未检测到局域网地址（检查 WiFi 连接）';
    }
  }).catch(() => { const el = $('#lanAddr'); if (el) el.textContent = '读取失败，刷新页面重试'; });
})();
