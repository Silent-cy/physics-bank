#!/usr/bin/env node
/*
  按人教版2019版教材目录，补齐每章的「节级考点」（册→章→考点三层，不做「节」层级，
  把教材的「节」作为考点词条挂在各章下）。

  ★ 粒度说明：
    - 现有 52 个「主题型考点」(t01…/xmw…) 全部保留 —— 题库 tags.topics 引用它们
    - 新增「节级考点」用 s<章号>-<节号> 命名（如 s02-01、c10 的第4节 → s10-04），
      与主题考点分开命名空间，不冲突、可追溯
    - 6 个未归纳考点按教材归位：t18/t19→c10, t27→c24, t32→c01, t33→c11, t34→c04

  ★ 幂等：已有 id 不重建；parent/order 已存在不覆盖；无改动不写库。
  ★ 一次 PUT /api/state（一次备份、rev +1、一次广播）。
  ★ UTF-8 收发：Buffer.from(...,'utf8') + Buffer.concat(chunks).toString('utf8')

  预览：node agent/migrate-sections.mjs
  落库：node agent/migrate-sections.mjs --apply
*/
import http from 'node:http';

const APPLY = process.argv.includes('--apply');
const PORT = Number(process.env.WB_PORT || 8788);
const HOST = '127.0.0.1';

/* 人教版2019版各章节目录（与 _sections_dryrun.mjs 一致，逐字） */
const SECTIONS = {
  c01: ['质点 参考系', '时间 位移', '位置变化快慢的描述——速度', '速度变化快慢的描述——加速度'],
  c02: ['实验：探究小车速度随时间变化的规律', '匀变速直线运动的速度与时间的关系', '匀变速直线运动的位移与时间的关系', '自由落体运动'],
  c03: ['重力与弹力', '摩擦力', '牛顿第三定律', '力的合成和分解', '共点力的平衡'],
  c04: ['牛顿第一定律', '实验：探究加速度与力、质量的关系', '牛顿第二定律', '力学单位制', '牛顿运动定律的应用', '超重和失重'],
  c05: ['曲线运动', '运动的合成与分解', '实验：探究平抛运动的特点', '抛体运动的规律'],
  c06: ['圆周运动', '向心力', '向心加速度', '生活中的圆周运动'],
  c07: ['行星的运动', '万有引力定律', '万有引力理论的成就', '宇宙航行', '相对论时空观与牛顿力学的局限性'],
  c08: ['功与功率', '重力势能', '动能和动能定理', '机械能守恒定律', '实验：验证机械能守恒定律'],
  c09: ['电荷', '库仑定律', '电场 电场强度', '静电的防止与利用'],
  c10: ['电势能和电势', '电势差', '电势差与电场强度的关系', '电容器的电容', '带电粒子在电场中的运动'],
  c11: ['电源和电流', '导体的电阻', '实验：导体电阻率的测量', '串联电路和并联电路', '实验：练习使用多用电表'],
  c12: ['电路中的能量转化', '闭合电路的欧姆定律', '实验：电池电动势和内阻的测量', '能源与可持续发展'],
  c13: ['磁场 磁感线', '磁感应强度 磁通量', '电磁感应现象及应用', '电磁波的发现及应用', '能量量子化'],
  c14: ['动量', '动量定理', '动量守恒定律', '实验：验证动量守恒定律', '弹性碰撞和非弹性碰撞', '反冲现象 火箭'],
  c15: ['简谐运动', '简谐运动的描述', '简谐运动的回复力和能量', '单摆', '实验：用单摆测量重力加速度', '受迫振动 共振'],
  c16: ['波的形成', '波的描述', '波的反射、折射和衍射', '波的干涉', '多普勒效应'],
  c17: ['光的折射', '全反射', '光的干涉', '实验：用双缝干涉测量光的波长', '光的衍射', '光的偏振 激光'],
  c19: ['磁场对通电导线的作用力', '磁场对运动电荷的作用力', '带电粒子在匀强磁场中的运动', '质谱仪与回旋加速器'],
  c20: ['楞次定律', '法拉第电磁感应定律', '涡流、电磁阻尼和电磁驱动', '互感和自感'],
  c21: ['交变电流', '交变电流的描述', '变压器', '电能的输送'],
  c22: ['电磁振荡', '电磁场与电磁波', '无线电波的发射和接收', '电磁波谱'],
  c23: ['认识传感器', '常见传感器的工作原理及应用', '利用传感器制作简单的自动控制装置'],
  c24: ['分子动理论的基本内容', '实验：用油膜法估测油酸分子的大小', '分子运动速率分布规律', '分子动能和分子势能'],
  c25: ['温度和温标', '气体的等温变化', '气体的等压变化和等容变化', '固体', '液体'],
  c26: ['功、热和内能的改变', '热力学第一定律', '能量守恒定律', '热力学第二定律'],
  c27: ['普朗克黑体辐射理论', '光电效应', '原子的核式结构模型', '氢原子光谱和玻尔的原子模型', '粒子的波动性和量子力学的建立'],
  c28: ['原子核的组成', '放射性元素的衰变', '核力与结合能', '核裂变与核聚变', '“基本”粒子'],
};

/* 6 个未归纳考点按教材归位 */
const ORPHAN_FIX = {
  t18: 'c10',   // 电容器的电容 → 必修三第十章
  t19: 'c10',   // 带电粒子在电场中的运动 → 必修三第十章
  t27: 'c24',   // 分子动理论 → 选必三第一章
  t32: 'c01',   // 力学实验与数据处理 → 必修一第一章（通识挂靠）
  t33: 'c11',   // 电学实验 → 必修三第十一章
  t34: 'c04',   // 单位制、估测与物理学史 → 必修一第四章（教材第4节力学单位制）
};

function req(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const r = http.request({ host: HOST, port: PORT, path, method,
      headers: data ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length } : {} },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let j; try { j = JSON.parse(text); } catch { j = text; }
          resolve({ status: res.statusCode, body: j });
        });
      });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const st = (await req('/api/state')).body;
if (!st || !st.questions) { console.error('读 state 失败'); process.exit(1); }
const topics = st.taxonomy.topics.terms;
const existing = new Set(topics.map(t => t.id));
const log = { added: [], fixed: [], skipped: 0 };

/* 1. 6 个未归纳考点归位（只填空 parent） */
for (const t of topics) {
  if (t.parent || !ORPHAN_FIX[t.id]) { log.skipped++; continue; }
  t.parent = ORPHAN_FIX[t.id];
  if (t.order == null) t.order = 90;   // 主题考点排在节级考点后面
  log.fixed.push(`${t.id} → ${t.parent}`);
}

/* 2. 按教材节新增考点（s<章号>-<两位节号>），已有 id 跳过 */
for (const [cid, secs] of Object.entries(SECTIONS)) {
  const chapNo = cid.slice(1);   // c10 → '10'
  secs.forEach((name, i) => {
    const id = `s${chapNo}-${String(i + 1).padStart(2, '0')}`;
    if (existing.has(id)) { log.skipped++; return; }
    topics.push({ id, name, parent: cid, order: i + 1, kind: 'section' });
    log.added.push(`${id} ${name} → ${cid}`);
  });
}

console.log(`\n【教材节级考点补齐 ${APPLY ? '· 落库' : '· 预览'}】`);
console.log(`未归纳考点归位: ${log.fixed.length}  ${log.fixed.join(' ; ')}`);
console.log(`新增节级考点: ${log.added.length}`);
const perChap = {};
for (const a of log.added) { const cid = a.split('→')[1].trim(); perChap[cid] = (perChap[cid] || 0) + 1; }
console.log(`每章新增: ${Object.entries(perChap).map(([k, v]) => k + ':' + v).join(' ')}`);
console.log(`跳过（已存在）: ${log.skipped}`);
console.log(`考点总数: ${topics.length - log.added.length} + ${log.added.length} = ${topics.length}`);
console.log(`含未归纳父节点为空: ${topics.filter(t => !t.parent).length}`);

if (!APPLY) { console.log('\n（预览，未写库）'); process.exit(0); }
const actual = log.fixed.length + log.added.length;
if (!actual) { console.log('\n（无改动，不写库）'); process.exit(0); }
const res = await req('/api/state', 'PUT', Object.assign({}, st, { _rev: st.rev }));
if (res.status !== 200) { console.error(`写入失败 ${res.status}`, JSON.stringify(res.body).slice(0, 300)); process.exit(1); }
console.log(`\n✅ 一次写入：rev ${st.rev} → ${res.body.rev}`);
