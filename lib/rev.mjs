/* _rev 冲突判定（纯函数，供测试独立 import）
   server.mjs 多处用：body._rev 给了且 !== 内存 rev → 409。
   未给 _rev 视为不检查（向后兼容）。 */

export function revConflict(bodyRev, currentRev) {
  // 与 server 原行为一致：falsy（0/undefined/null/''）视为「本次不检查」
  if (!bodyRev) return false;
  return Number(bodyRev) !== Number(currentRev);
}
