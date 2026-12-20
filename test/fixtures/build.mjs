/* 生成健康检查夹具（可重复运行，覆盖写）。不复制真实题库图片。 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ★ Windows + 中文目录：必须用 fileURLToPath，不能用 new URL(...).pathname（那是 URL 编码的 %E9...）
const HERE = path.dirname(fileURLToPath(import.meta.url));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/* ---- 最小 1×1 PNG ---- */
let tbl = [];
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); tbl[n] = c >>> 0; }
function crc32(b) { let c = 0xffffffff; for (const x of b) c = tbl[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function makePng() {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const tb = Buffer.from(t); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tb, d])) >>> 0); return Buffer.concat([len, tb, d, crc]); };
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 200, 100, 50]))), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = makePng();
const JPG = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDIzNP/AABEIAAEAAQMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAAwDAQACEQMRAD8A/8A=', 'base64');

function qid(i) { return 'q_20260101_' + String(i).padStart(3, '0'); }
/* 每题一张「不同字节」的图：末尾追加序号注释字节，避免 DUP_SHA 误报 */
function pngFor(i) { return Buffer.concat([PNG, Buffer.from('#' + i)]); }
function makeState(n = 20) {
  const questions = [];
  for (let i = 1; i <= n; i++) {
    const id = qid(i);
    const rel = `${id}/a.png`, trel = `${id}/a_w2.jpg`;
    const img = pngFor(i);
    questions.push({
      id, title: `夹具题 ${i}`, status: 'inbox',
      tags: { topics: ['t01'], chapters: ['c01'] },
      images: [{ file: rel, thumb: trel, role: 'both', addedAt: '2026-01-01T00:00:00.000Z', bytes: img.length, sha: sha256(img) }],
      difficulty: 2.5, quality: 3.0,
      source: '', note: '',
      custom: {
        ratedWith: { version: 'v0.6.3', anchorSet: 'A0', at: '2026-01-01T00:00:00.000Z' },
        qualityDims: { rubric: 'v0.6.3', d: [1, 1, 1, 1, 1, 1, 1], adj: 0 },  // Σ(max)=1+1+1+.75+.5+.5+.25=5, 需 quality=5
        transcript: { version: 1, blocks: [{ type: 'text', text: `这是夹具第 ${i} 题的题干，用于健康检查测试。` }], diagrams: [] },
        analyses: [{ id: 'p1', text: '夹具解析', updatedAt: '2026-01-01T00:00:00.000Z', basedOn: { version: 1, at: '2026-01-01T00:00:00.000Z' } }],
        activeAnalysis: 'p1',
      },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }
  // dims max 之和 = 5，让 quality=5 才对账；这里统一改成 5 分
  for (const q of questions) q.quality = 5;
  return {
    rev: 1,
    questions,
    settings: { idSeq: { 20260101: n }, hideAnswers: false, defaultImageRole: 'both' },
    scoring: {
      difficulty: { label: '难度', min: 1, max: 5, step: 0.5 },
      quality: { label: '质量', min: 0, max: 5, step: 0.1, dims: [
        { key: 'd1', max: 1 }, { key: 'd2', max: 1 }, { key: 'd3', max: 1 },
        { key: 'd4', max: 0.75 }, { key: 'd5', max: 0.5 }, { key: 'd6', max: 0.5 }, { key: 'd7', max: 0.25 },
      ] },
    },
    rubric: { version: 'v0.6.3', anchorSet: 'A0', anchors: {} },
    taxonomy: { topics: { terms: [] }, chapters: { terms: [] } },
  };
}

function writeCase(name, mutate) {
  const root = path.join(HERE, name);
  fs.rmSync(root, { recursive: true, force: true });
  const dir = path.join(root, 'data');   // 与真实库同构：root/data/{images,thumbs,state.json}
  fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  const st = makeState(20);
  for (let i = 1; i <= 20; i++) {
    const id = qid(i);
    fs.mkdirSync(path.join(dir, 'images', id), { recursive: true });
    fs.mkdirSync(path.join(dir, 'thumbs', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'images', id, 'a.png'), pngFor(i));
    fs.writeFileSync(path.join(dir, 'thumbs', id, 'a_w2.jpg'), JPG);
  }
  if (name === 'bad-missing-image') {
    // 第 4 题：保留 file 字段但删掉物理文件 → IMAGE_MISSING（更贴近真实缺图）
    fs.unlinkSync(path.join(dir, 'images', qid(4), 'a.png'));
  }
  if (mutate) mutate(st, root);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st, null, 2));
}

writeCase('normal');
writeCase('bad-missing-image');   // 物理文件已删（见 writeCase 内），IMAGE_MISSING
writeCase('bad-orphan-dir', (st, root) => {
  // 孤儿目录：放一个 .gitkeep 占位，否则 Git 不跟踪空目录，克隆后该夹具会消失、测试失败
  const d = path.join(root, 'data', 'images', 'q_orphan_001');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '.gitkeep'), '');
}); // ORPHAN
writeCase('bad-sha', (st) => { st.questions[5].images[0].sha = '0'.repeat(64); });    // SHA_MISMATCH (deep)
writeCase('bad-difficulty', (st) => { st.questions[7].difficulty = 4.35; });           // BAD_DIFFICULTY
writeCase('bad-dims', (st) => { st.questions[9].quality = 4.0; });                     // DIMS_SUM_OFF (Σ=5)

console.log('夹具已生成：normal + 5 bad cases，共', 20, '题/例');
