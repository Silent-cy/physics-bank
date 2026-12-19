/* 多页解析写页（纯函数，从 wb.mjs 抽出供测试独立 import，行为不变）
   只改目标页，不覆盖其它页；页 id 递增不回收。 */

export function writeAnalysisPage(q, { pageArg, text, at }) {
  const c = q.custom = q.custom || {};
  const arr = Array.isArray(c.analyses) ? c.analyses : (c.analyses = []);
  const trv = Number(c.transcript && c.transcript.version) || 1;
  const nextId = () => {
    let mx = 0;
    for (const pg of arr) {
      const n = Number(String(pg.id || '').replace(/^p/, ''));
      if (Number.isFinite(n) && n > mx) mx = n;
    }
    return 'p' + (mx + 1);
  };
  const blank = () => ({ id: nextId(), text: '', updatedAt: at, basedOn: { version: trv, at } });

  const arg = pageArg === undefined || pageArg === null ? undefined : String(pageArg).trim();
  let idx, page;
  if (arg && arg.toLowerCase() === 'new') {
    page = blank(); page.text = text;
    arr.push(page); idx = arr.length - 1;
  } else {
    if (arg !== undefined && (!/^\d+$/.test(arg) || Number(arg) < 1)) {
      throw new Error('--page 要写正整数页码（如 --page 2）或 new');
    }
    if (arg === undefined) {
      const found = arr.findIndex((pg) => pg.id === c.activeAnalysis);
      idx = found >= 0 ? found : (arr.length ? 0 : -1);
    } else {
      idx = Number(arg) - 1;
      while (arr.length <= idx) arr.push(blank());
    }
    if (idx < 0 || !arr[idx]) { arr.push(blank()); idx = arr.length - 1; }
    page = arr[idx];
    page.text = text;
    page.updatedAt = at;
    page.basedOn = { version: trv, at };
  }
  c.activeAnalysis = page.id;
  q.updatedAt = at;
  return { idx, page, count: arr.length };
}
