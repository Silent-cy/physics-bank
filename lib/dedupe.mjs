/*
  物理题库 · 本地查重（零依赖，只用 node 内置模块）

  ★ 主判据是题干文字，不是图片长相。
    题图都是白底黑字，「看起来像」根本说明不了什么 —— 近似图片判重已于
    2026-11-12 停用（实测 82 题误报 33 对）。

  为什么不是「一道一道对照」：把判重变成查表，而不是两两比较 ——
    1. 图片：只比 sha256（字节完全相同 → 哈希表命中，O(1)，零误报）
    2. 文字：题干去掉标点空白后的 3 字滑窗集合，倒排索引先把候选压到个位数，
            再只对这几个候选算精确 Jaccard。低频候选 + 一次精确比对，
            几百上千题也不会退化成二次复杂度，分数又不会被粗筛拉低。

  指纹存哪：
    - sha256 由服务端读文件算，存在内存缓存里（换机器重算一次即可，不写盘）
    - 文字指纹不落盘，每次从 state.json 现算（题干改了自动跟着变）
    - images[].h 是旧版近似图片指纹字段，保留但不再读
*/

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

/* ---------------- 阈值（集中在这里，想放宽/收紧只改这几行） ----------------
   2026-11-12 调整：停用「近似图片」判重。
   题图基本都是白底黑字，16×16 灰度指纹对版式极敏感、对内容极不敏感，
   实测 82 题里误报 33 对（其中 31 对只是「有点像」），信噪比太低。
   现在图片只保留 sha256 的「字节完全相同」（零误报），
   真正的判重交给题干文字。 */
export const TEXT_MIN_LEN = 20;     // 短于这个字数不参与文字判重（太容易碰巧撞上）
export const TEXT_SHORT_MIN = 40;   // 短题干（20~39 字）用更严的阈值，防巧合
export const TEXT_WEAK = 0.72;      // 3-gram Jaccard
export const TEXT_SHORT_WEAK = 0.82;
export const TEXT_STRONG = 0.92;
function textThreshold(normLen) { return normLen < TEXT_SHORT_MIN ? TEXT_SHORT_WEAK : TEXT_WEAK; }

/* ---------------- 图片哈希 ---------------- */
export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
export function isHex256(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}
const POP = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP[i] = POP[i >> 1] + (i & 1);
/* 下面两个哈希辅助函数随「近似图片」判重一起停用（2026-11-12），
   保留只是留个实现参考；判重流程已不再调用。 */
export function hamming(a, b) {
  if (!isHex256(a) || !isHex256(b)) return 256;
  let d = 0;
  for (let i = 0; i < 64; i += 2) {
    const x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16);
    d += POP[x];
  }
  return d;
}
export function imgSimilarity(a, b) {
  const d = hamming(a, b);
  return { d, score: 1 - d / 256 };
}

/* 服务端读文件算 sha，带内存缓存；图片不会被原地改写，缓存永不失效 */
const shaCache = new Map();     // rel -> sha
export async function shaOfFile(baseDirs, rel) {
  if (!rel) return '';
  if (shaCache.has(rel)) return shaCache.get(rel);
  for (const base of baseDirs) {
    try {
      const buf = await fsp.readFile(path.join(base, rel));
      const h = sha256(buf);
      shaCache.set(rel, h);
      return h;
    } catch { /* 换下一个目录找 */ }
  }
  shaCache.set(rel, '');
  return '';
}
export function forgetSha(rel) {
  shaCache.delete(rel);
}

/* ---------------- 文字指纹 ---------------- */
export function textOfQuestion(q) {
  const c = (q && q.custom) || {};
  const blocks = (c.transcript && Array.isArray(c.transcript.blocks)) ? c.transcript.blocks : [];
  const parts = [];
  for (const b of blocks) {
    if (!b) continue;
    if (typeof b.text === 'string') parts.push(b.text);
    else if (typeof b.src === 'string') parts.push(b.src);
  }
  if (!parts.length && typeof c.transcriptText === 'string') parts.push(c.transcriptText);
  return parts.join('\n');
}

/* 全角转半角、去空白与标点、统一小写；公式源码里的 \frac(a)(b) 会退化成 fracab，
   两边都同样退化，不影响相似度比较 */
export function normText(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\\[a-z]+/g, ' ')                       // 去掉 \frac \sqrt 之类的命令名
    .replace(/[^0-9a-z\u4e00-\u9fff\u0370-\u03ff]+/g, '');  // 只留字母数字汉字希腊字母
}

export function shingles(norm, n = 3) {
  const set = new Set();
  const L = norm.length;
  if (L < n) { if (L) set.add(norm); return set; }
  for (let i = 0; i + n <= L; i++) set.add(norm.slice(i, i + n));
  return set;
}

function docOf(q) {
  const norm = normText(textOfQuestion(q));
  if (norm.length < TEXT_MIN_LEN) return null;
  const set = shingles(norm);
  return { id: q.id, set, size: set.size, len: norm.length };
}

/* 全库文字两两比对。
   两段式：
     ① 倒排粗筛 —— 高频 3-gram（"如图所示""求"这类跨题都有的）没有区分力，
        直接丢掉能把候选压到极低；代价是算出来的相似度偏低，
        所以这一步只用来「找候选」，判分不算它。
     ② 精确比对 —— 只对候选算真正的 Jaccard，几十对的事，可以慢。
   ⇒ 相似度数值是精确值，不会被粗筛污染。 */
export function textPairs(st) {
  const docs = [];
  for (const q of (st.questions || [])) {
    const d = docOf(q);
    if (d) { d.size = d.set.size; docs.push(d); }
  }
  const out = [];
  if (docs.length < 2) return out;

  const dfCap = Math.max(24, Math.floor(docs.length * 0.35));   // 出现在超过 35% 题里的 3-gram
  const post = new Map();
  for (const d of docs) {
    for (const g of d.set) {
      let a = post.get(g);
      if (!a) { a = []; post.set(g, a); }
      a.push(d.id);
    }
  }
  const byId = new Map(docs.map((d) => [d.id, d]));
  const cand = new Set();                       // "a\u0000b"
  for (const d of docs) {
    const hit = new Map();
    for (const g of d.set) {
      const a = post.get(g);
      if (!a || a.length > dfCap) continue;
      for (const id of a) if (id !== d.id) hit.set(id, (hit.get(id) || 0) + 1);
    }
    for (const [id, inter] of hit) {
      if (d.id > id) continue;
      const other = byId.get(id);
      const small = Math.min(d.size, other ? other.size : 0);
      if (inter < Math.max(3, small * 0.25)) continue;   // 粗筛下限放得很松，只求不漏
      cand.add(d.id + '\u0000' + id);
    }
  }

  for (const key of cand) {
    const [a, b] = key.split('\u0000');
    const A = byId.get(a).set, B = byId.get(b).set;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    const union = A.size + B.size - inter;
    if (!union) continue;
    const score = inter / union;
    const dA = byId.get(a), dB = byId.get(b);
    if (score >= Math.max(textThreshold(dA.len), textThreshold(dB.len))) {
      out.push({ kind: 'text', a, b, score: Math.round(score * 1000) / 1000 });
    }
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}

/* 单题与全库的文字相似度（新增题以后想复查时用） */
export function textNeighbors(st, qid) {
  const target = (st.questions || []).find((q) => q.id === qid);
  if (!target) return [];
  const d0 = docOf(target);
  if (!d0) return [];
  const out = [];
  for (const q of st.questions) {
    if (q.id === qid) continue;
    const d = docOf(q);
    if (!d) continue;
    let inter = 0;
    const small = d0.size <= d.set.size ? d0.set : d.set;
    const big = small === d0.set ? d.set : d0.set;
    for (const g of small) if (big.has(g)) inter++;
    const union = d0.size + d.size - inter;
    const score = union ? inter / union : 0;
    if (score >= Math.max(textThreshold(d0.len), textThreshold(d.len))) {
      out.push({ kind: 'text', a: qid, b: q.id, score: Math.round(score * 1000) / 1000 });
    }
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}

/* ---------------- 图片层：只判「字节完全相同」 ----------------
   近似图片（16×16 灰度块均值）已停用，见文件顶部阈值注释。
   sha256 完全一致不会误报：同一张图被重复导入，本来就该提醒一次。 */
export function imagePairs(items) {
  const out = [];
  const bySha = new Map();
  for (const it of items) {
    if (!it.sha) continue;
    let a = bySha.get(it.sha);
    if (!a) { a = []; bySha.set(it.sha, a); }
    a.push(it);
  }
  for (const a of bySha.values()) {
    for (let i = 0; i < a.length; i++) {
      for (let j = i + 1; j < a.length; j++) {
        if (a[i].qid === a[j].qid) continue;
        out.push({ kind: 'image', a: a[i].qid, b: a[j].qid, score: 1, exact: true, ai: a[i].idx, bi: a[j].idx });
      }
    }
  }
  return out;
}

/* 从 state 里把图片摊平成比对清单。sha 由服务端按原图字节算（内存缓存，不落盘）。 */
export async function collectImages(st, baseDirs) {
  const items = [];
  for (const q of (st.questions || [])) {
    (q.images || []).forEach((im, idx) => {
      if (!im || !im.file) return;
      const sha = isHex256(im.sha) ? im.sha : '';
      items.push({ qid: q.id, rel: im.file, idx, sha });
    });
  }
  if (baseDirs) {
    for (const it of items) if (!it.sha) it.sha = await shaOfFile(baseDirs, it.rel);
  }
  return { items };
}

/* 上传后立刻查：只比 sha，零误报。文字层要等转录写进来才有东西可比。 */
export function quickImageDupes(items, self) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (it.qid === self.qid || seen.has(it.qid)) continue;
    if (self.sha && it.sha && self.sha === it.sha) {
      out.push({ kind: 'image', a: self.qid, b: it.qid, score: 1, exact: true });
      seen.add(it.qid);
    }
  }
  return out;
}

/* 分数 → 人话 */
export function levelOf(pair) {
  if (pair.kind === 'image') return { key: 'exact', text: '同一张图' };
  if (pair.score >= TEXT_STRONG) return { key: 'strong', text: '题干几乎一致' };
  return { key: 'weak', text: '题干有点像' };
}
