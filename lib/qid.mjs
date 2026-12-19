/* 题号发放（纯函数，从 server.mjs 抽出供测试独立 import，行为不变）
   题号 = q_<日期戳>_<当天第几题>；序号只增不减，删题也不回收。 */

export function pad2(n) { return String(n).padStart(2, '0'); }
export function dayStamp(d = new Date()) {
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
}

/**
 * nextQid(st, stamp) → qid
 * ★ 会修改传入 st 的 settings.idSeq（水位只增不减），这与 server 原行为一致。
 *   测试可在临时 state 副本上调用。
 */
export function nextQid(st, stamp = dayStamp()) {
  st.settings = st.settings || {};
  const seq = (st.settings.idSeq = st.settings.idSeq || {});
  let max = Math.max(0, Number(seq[stamp]) || 0);
  const re = new RegExp('^q_' + stamp + '_(\\d+)$');
  for (const q of (st.questions || [])) {
    const m = re.exec(String((q && q.id) || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  const n = max + 1;
  seq[stamp] = n;
  return 'q_' + stamp + '_' + String(n).padStart(3, '0');
}
