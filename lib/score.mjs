/* 分数归一化（纯函数，从 wb.mjs 抽出供测试独立 import，行为不变） */
export function normScore(st, key, raw) {
  const cfg = (st.scoring || {})[key];
  if (!cfg) throw new Error(`没有这条评分轴：${key}`);
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`${cfg.label} 必须是数字`);
  const step = Number(cfg.step), min = Number(cfg.min ?? 0), max = Number(cfg.max ?? 5);
  if (v < min || v > max) throw new Error(`${cfg.label} 必须在 ${min}–${max}`);
  const n = Math.round(v / step);
  if (Math.abs(n * step - v) > 1e-6) throw new Error(`${cfg.label} 必须以 ${step} 为分度值（你给的是 ${v}）`);
  return Number((n * step).toFixed(2));
}
