/* 备份计划（纯函数，从 wb.mjs write() 抽出供测试独立 import）
   wb.mjs 行为：写 1 份 state-<stamp>-<hex>.json，再把超过 SNAP_KEEP 的旧备份删掉。
   这里只算「会新增几份、会删哪些」，不碰文件。 */

export function backupPlan(stamp, hex, existingNames, keep = 100) {
  const name = `state-${stamp}-${hex}.json`;
  const kept = existingNames.filter((f) => f.startsWith('state-')).sort();
  const wouldRemove = kept.slice(0, Math.max(0, kept.length + 1 - keep));
  return { name, added: 1, wouldRemove, totalAfter: kept.length + 1 - wouldRemove.length };
}
