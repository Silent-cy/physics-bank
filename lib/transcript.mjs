/* 转录结构校验 + 规范化（纯函数，从 wb.mjs 抽出供测试独立 import）
   非法结构抛错；合法时把 diagrams 补成数组、规范化 id/image/width。
   块类型：text / sub / options / figures（行内图组，items 引用 diagrams 的 id）。 */

export function normalizeTranscript(data) {
  if (!data || !Array.isArray(data.blocks)) throw new Error('转录 JSON 必须有 blocks 数组');
  data.diagrams = Array.isArray(data.diagrams) ? data.diagrams : [];
  for (const dg of data.diagrams) {
    if (!dg || typeof dg !== 'object') throw new Error('示意图必须是对象');
    const r = dg.rect || {};
    for (const k of ['x', 'y', 'w', 'h']) if (!Number.isFinite(Number(r[k]))) throw new Error('示意图 rect 需要 x/y/w/h 数值');
    dg.id = dg.id || 'dg1';
    dg.image = Number.isFinite(Number(dg.image)) ? Number(dg.image) : 0;
    dg.width = Number(dg.width || 0.26);
    dg.label = dg.label || '示意图';
    const p = dg.pos;   // 保留 unit:'px'，否则前端会把像素坐标当比例坐标放大
    dg.pos = (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
      ? Object.assign({ x: Number(p.x), y: Number(p.y) }, p.unit === 'px' ? { unit: 'px' } : {})
      : { x: 0.6, y: 0.12 };
  }
  const dgIds = new Set(data.diagrams.map((d) => d.id));
  const okTypes = new Set(['text', 'sub', 'options', 'figures']);
  for (const b of data.blocks) {
    if (!b || !okTypes.has(b.type)) throw new Error('未知块类型：' + (b && b.type));
    if (b.type === 'options' && !Array.isArray(b.items)) throw new Error('options 块需要 items 数组');
    if ((b.type === 'text' || b.type === 'sub') && typeof b.text !== 'string') throw new Error('text / sub 块需要 text 字符串');
    if (b.type === 'figures') {
      if (!Array.isArray(b.items)) throw new Error('figures 块需要 items 数组');
      b.align = ['left', 'center', 'right'].includes(b.align) ? b.align : 'center';
      for (const it of b.items) {
        if (!it || typeof it !== 'object' || typeof it.dg !== 'string' || !it.dg) {
          throw new Error('figures 块的 items 每项需要 dg（示意图 id）');
        }
        if (!dgIds.has(it.dg)) throw new Error('figures 块引用了不存在的示意图：' + it.dg);
        if (it.w != null) {
          const w = Number(it.w);
          if (!Number.isFinite(w) || w <= 0) throw new Error('figures 项的 w 需要正数');
          it.w = w;
        }
        if (it.caption != null && typeof it.caption !== 'string') throw new Error('figures 项的 caption 需要字符串');
      }
    }
  }
  return data;
}
