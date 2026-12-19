#!/usr/bin/env node
/*
  解析质检 · 只读工具（不改 state.json、不碰 wb.mjs）
  用途：批量写解析时，用机器守住当前 analysisFormat.file 的格式约束（字数按 §0.1 分档），并做抽样复核。

  用法（在 physics-bank/ 目录下）：
    node agent/analysis-qa.mjs stats
        覆盖情况：总题数 / 已写解析 / 待写，按题型分。

    node agent/analysis-qa.mjs pending --batch C02
        按 _analysis_plan_147.json 的批次精确列出题号（不受待写池动态变化影响），推荐续跑用。
    node agent/analysis-qa.mjs pending --type 选择题 --size 8 --index 0
        按题型取一批待写题（custom.analyses[] 里没有任何非空页），列出题号/难度/章节。
        注意：这是「当前待写池」的动态切片，写完一批后索引会整体前移。

    node agent/analysis-qa.mjs lint --all
    node agent/analysis-qa.mjs lint --ids q_x,q_y
    node agent/analysis-qa.mjs lint --last 8
        逐题检查格式，输出 PASS / WARN / FAIL。有 FAIL 时退出码 1。

    node agent/analysis-qa.mjs sample --batch C01
        按 data/_analysis_plan_147.json 的批次给 2 张「盲复算卡」（本批最难题 + 可复现哈希抽 1 题）。
        只打印题号与元数据，**不打印已写解析**，供遮住解析独立重做。
    node agent/analysis-qa.mjs sample --plan
        列出 20 批的全部抽样题号总览。
    node agent/analysis-qa.mjs sample --last 20 --size 3
        跨批一致性抽查：从最近写的 20 份里按固定哈希抽 3 题。
    node agent/analysis-qa.mjs sample --ids q_a,q_b
        对指定题直接打印盲复算卡。

  检查项（对应标准 §0 §1 §2 §2.1 §2.2 §3 §5.1）：
    - 四段标签齐全、顺序为 思路→列式→结论（易错/点评可选，须在结论之后）
    - 【生成信息】在最后一行，且为「本解析由 AI 生成；模型大版本：…」新式写法
    - 尾注格式：最后一行须为「【生成信息】本解析由 AI 生成；模型大版本：X。」；代号由写作者据实自填，工具不与台账比对（2026-11-16 改，原按批次校验已取消）
    - 禁用字符：→ ⇒ => \frac ``` $ 行首 # Markdown 表格分割线
    - 角标：中文角标（W弹 / W重 / W克）→ FAIL；连写 WA / EkA → FAIL；LaTeX _{...} / <sub> → FAIL
    - 公式：\sqrt(…) 一对括号、\frac(…)(…) 两组括号；裸 √( ) 建议改 \sqrt（WARN）
    - 「显然 / 易得」→ WARN
    - 字数：按题目复杂度分档（§0.1：A 250/500、B 500/1000、C 800/1600 = 建议上限/可容忍到）；
      **只有超过「可容忍到」才 WARN**，超建议上限一倍以内不判错、不要求压缩。
      统计口径按「中文字符 + 英文/数字词」，不逐 JS 字符累加（后者会把换行、每个 ASCII 符号都算 1，
      明明很短却报超 500）。
    - 选择题【结论】缺少 A/B/C/D 选项字母 → WARN
    - 与 transcript 有 ≥14 字连续重合（疑似复述题干）→ WARN

  流程项校验（2026-12-05 增补，见标准 §5.2–§5.6 与 agent/analysis-check.mjs）：
    - 默认关闭，避免存量 1000 页刷屏；加 --flow 才逐页跑。
    - 页内出现「【校验】」结构化行时，无论是否 --flow 都做确定性比对（不一致判 FAIL）。
    - 无「【校验】」行时只做启发式粗判（只 WARN）：R1 结论 vs 正文判定、R2 读数是否代回、R3 电路是否走线。
    - 纯文本正则召回约五成，WARN 不等于错；要 FAIL 必须让写作者输出结构化行。
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAnalysis, formatIssue } from './analysis-check.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STATE = path.join(ROOT, 'data', 'state.json');

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = (argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--')) ? argv[++i] : true;
      opt[k] = v;
    } else pos.push(a);
  }
  return { pos, opt };
}

const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const questions = st.questions || [];
const tax = st.taxonomy || {};
const termName = (group, id) => {
  const it = ((tax[group] && tax[group].terms) || []).find((x) => x.id === id);
  return it ? it.name : id;
};
const qtypes = (q) => (q.tags && q.tags.qtype ? q.tags.qtype.map((x) => termName('qtype', x)) : []);
const chapters = (q) => (q.tags && q.tags.chapters ? q.tags.chapters.map((x) => termName('chapters', x)) : []);
const rawPages = (q) => (q.custom && Array.isArray(q.custom.analyses)) ? q.custom.analyses : [];
/* 逐页检查用：返回 [{ page, no, text }]，只含有文字的页 */
const analysisPages = (q) => rawPages(q)
  .map((page, i) => ({ page, no: i + 1, text: typeof page.text === 'string' ? page.text.trim() : '' }))
  .filter((x) => x.text.length > 0);
const hasAnalysis = (q) => analysisPages(q).length > 0;
const analysisText = (q) => analysisPages(q).map((x) => x.text).join('\n');
const lastAnalysisAt = (q) => rawPages(q).reduce((m, p) => {
  const t = String(p.updatedAt || '');
  return t > m ? t : m;
}, '');

/* ---------- stats ---------- */
function cmdStats() {
  const byType = {};
  for (const q of questions) {
    const k = qtypes(q).join('/') || '未标注';
    byType[k] = byType[k] || { total: 0, done: 0 };
    byType[k].total++;
    if (hasAnalysis(q)) byType[k].done++;
  }
  const done = questions.filter(hasAnalysis).length;
  console.log(`题目总数 ${questions.length}`);
  console.log(`已写解析 ${done}｜待写 ${questions.length - done}`);
  console.log('按题型：');
  for (const k of Object.keys(byType)) {
    const { total, done: d } = byType[k];
    console.log(`  ${k.padEnd(8)} 共 ${String(total).padStart(2)}｜已写 ${String(d).padStart(2)}｜待写 ${String(total - d).padStart(2)}`);
  }
}

/* ---------- pending ---------- */
function cmdPending(opt) {
  // 按批次精确取题：题号来自机器计划，不受「已写解析的题会退出待写池」影响
  if (typeof opt.batch === 'string') {
    const plan = readPlan();
    if (!plan) return;
    const key = opt.batch.trim().toUpperCase();
    const b = plan.batches.find((x) => x.id.toUpperCase() === key);
    if (!b) {
      console.log(`计划里没有批次 ${opt.batch}。可用 sample --plan 查看全部批次。`);
      return;
    }
    console.log(`${b.id}｜${b.type} ${b.size} 题｜状态 ${b.status}`);
    b.qids.forEach((id, i) => {
      const q = questions.find((x) => x.id === id);
      if (!q) { console.log(`${String(i + 1).padStart(2)}. ${id}  ← 找不到该题号`); return; }
      console.log(`${String(i + 1).padStart(2)}. ${q.id}  ${String(q.difficulty).padStart(4)}★ q=${q.quality}  ${chapters(q).join(' + ')}  [${hasAnalysis(q) ? '已写解析' : '待写'}]`);
    });
    console.log(`\n本批题号：${b.qids.join(',')}`);
    return;
  }

  const type = typeof opt.type === 'string' ? opt.type : null;
  const size = Number(opt.size) > 0 ? Number(opt.size) : 8;
  const index = Number(opt.index) >= 0 ? Number(opt.index) : 0;

  let pool = questions.filter((q) => !hasAnalysis(q));
  if (type) pool = pool.filter((q) => qtypes(q).includes(type));
  pool.sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const totalBatches = Math.max(1, Math.ceil(pool.length / size));
  const slice = pool.slice(index * size, index * size + size);
  console.log(`待写 ${pool.length} 题${type ? `（${type}）` : ''}｜批大小 ${size}｜共 ${totalBatches} 批｜本批第 ${index + 1} 批`);
  if (!slice.length) {
    console.log('本批为空（index 超出范围）。');
    return;
  }
  slice.forEach((q, i) => {
    console.log(`${String(index * size + i + 1).padStart(3)}. ${q.id}  ${String(q.difficulty).padStart(3)}★ q=${q.quality}  ${chapters(q).join(' + ')}`);
  });
  console.log(`\n本批题号：${slice.map((q) => q.id).join(',')}`);
}

/* ---------- lint ---------- */
const FORBIDDEN = [
  { re: /→/, msg: '出现箭头 →（推导须换行，不能连成一行）' },
  { re: /⇒/, msg: '出现箭头 ⇒' },
  { re: /=>/, msg: '出现 =>' },
  { re: /\\(left|right|times|cdot|div|text|mathrm|begin|end|\[|\])/, msg: '出现 \\sqrt / \\frac 之外的 LaTeX 命令' },
  { re: /```/, msg: '出现代码块 ```' },
  { re: /\$\$|\$[^$\n]+\$/, msg: '出现 LaTeX 美元符' },
  { re: /^\s*#{1,6}\s/m, msg: '出现 Markdown 标题 #' },
  { re: /^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|/m, msg: '疑似 Markdown 表格' },
];
const FOOTER_RE = /^【生成信息】本解析由 AI 生成；模型大版本：.+。$/;
const OLD_FOOTER_RE = /【生成信息】.*(模型：|版本：)/;

/* 尾注代号校验（方案 B，2026-11-16）：写作者不自填代号，批末由用户确认后
   经 stamp-final 统一盖章并同步 batch.model；lint 按 batch.model 校验，形成闭环。
   没有确认过的批次（batch.model 为空）不校验代号，只查格式。 */
let _planCache;
function generationPlan() {
  if (_planCache === undefined) {
    try { _planCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', '_analysis_plan_147.json'), 'utf8')); }
    catch (e) { _planCache = null; }
  }
  return _planCache;
}

/* ---------- 字数：§0.1 按复杂度分档 ----------
   统计口径对齐 Word 里的「字数」观感：中文每字 1，连续英文/数字串按 1 个词，
   空白、标点、括号、公式符号都不计。旧写法 body.length 逐 JS 字符累加，
   换行、每个 ASCII 字母/符号都算 1，所以看着不到 300 字却报超 500。 */
const WORD_BUDGET = {
  A: { name: '基础', suggest: 250, allow: 500 },
  B: { name: '综合', suggest: 500, allow: 1000 },
  C: { name: '复杂', suggest: 800, allow: 1600 }
};
function humanWordCount(s) {
  const t = String(s).replace(/\s+/g, '');
  const cn = (t.match(/[\u3400-\u9fff]/g) || []).length;
  const en = (t.match(/[A-Za-z0-9]+/g) || []).length;
  return cn + en;
}
/* 看复杂度不看题型字面；拿不准往高一档靠（§0.1）。
   可用信号：题型词条、小问数、含等号的列式行数。 */
function complexityBudget(q, text) {
  const typeStr = qtypes(q).join(' ');
  const subQs = new Set((String(text).match(/\([1-9]\)|（[1-9]）/g) || [])
    .map((s) => s.replace(/[()（）]/g, ''))).size;
  const eqLines = String(text).split('\n').filter((l) => l.includes('=')).length;
  if (subQs >= 3 || eqLines >= 8 || /分类讨论|压轴/.test(typeStr)) return WORD_BUDGET.C;
  if (/计算|解答|实验|多选/.test(typeStr) || subQs >= 2 || eqLines >= 4) return WORD_BUDGET.B;
  if (/选择|填空|简答|作图/.test(typeStr)) return WORD_BUDGET.A;
  return WORD_BUDGET.B;
}

function lintPageText(q, rawText0) {
  const issues = []; // {level:'FAIL'|'WARN', msg}
  const add = (level, msg) => issues.push({ level, msg });

  /* 内嵌 SVG（格式标准 §2.3）：先单独校验围栏，再从正文里摘掉，
     让字数 / 箭头 / 角标 / 公式这些检查只看真正的解析文字。 */
  const rawText = String(rawText0 || '');
  const SVG_OPEN = /```svg[ \t]*\r?\n/g;
  const opens = (rawText.match(SVG_OPEN) || []).length;
  const fences = (rawText.match(/```/g) || []).length;
  if (fences !== opens * 2) add('FAIL', '内嵌 SVG 的 ```svg / ``` 围栏不成对');
  const svgBlocks = rawText.match(/```svg[ \t]*\r?\n[\s\S]*?```/g) || [];
  svgBlocks.forEach((blk, i) => {
    const code = blk.replace(/^```svg[ \t]*\r?\n/, '').replace(/```$/, '');
    if (!/<svg[\s>]/.test(code)) add('FAIL', `第 ${i + 1} 段内嵌示意图缺少 <svg> 根元素`);
    if (!/viewBox\s*=/.test(code)) add('WARN', `第 ${i + 1} 段内嵌示意图缺 viewBox（页面会补默认值，但建议显式写）`);
    if (/<script|foreignObject|<\/?image|on[a-z]+\s*=|javascript:/i.test(code)) add('FAIL', `第 ${i + 1} 段内嵌示意图含会被浏览器过滤的危险标签 / 属性`);
  });
  const text = rawText.replace(/```svg[ \t]*\r?\n[\s\S]*?```/g, '［内嵌示意图］');

  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (!lines.length) {
    add('FAIL', '解析为空');
    return issues;
  }

  // 尾注
  const last = lines[lines.length - 1];
  if (!last.startsWith('【生成信息】')) add('FAIL', '最后一行不是【生成信息】尾注');
  else if (OLD_FOOTER_RE.test(last) && !FOOTER_RE.test(last)) add('FAIL', '尾注仍是旧式「模型/版本」写法');
  else if (!FOOTER_RE.test(last)) add('WARN', '尾注格式与 §5.1 模板不完全一致');

  // 方案 B（2026-11-16 改）：写完后由用户确认模型、同步 batch.model，lint 按它校验。
  // 2026-11-16 扩展：一题多页可能由不同模型各写一份（如 D01–D04 的 p1=Hy4 flash、p2=DeepSeek V4.1），
  // 批次可登记 models: ["…","…"] 作为该批允许的模型集合，每页尾注落在集合内即 PASS。
  // 集合缺省时退回单值 batch.model（老台账不受影响）。
  const gp = generationPlan();
  if (gp && FOOTER_RE.test(last)) {
    const batch = (gp.batches || []).find((b) => Array.isArray(b.qids) && b.qids.includes(q.id));
    const override = (gp.questionModelOverrides || {})[q.id];
    const list = Array.isArray(batch && batch.models) && batch.models.length
      ? batch.models.slice()
      : (batch && batch.model ? [batch.model] : []);
    const expectList = override ? [override] : list;
    const got = (last.match(/模型大版本：(.+)。/) || [])[1];
    if (expectList.length && got && !expectList.includes(got)) {
      add('FAIL', `尾注代号「${got}」不在本批确认模型「${expectList.join(' / ')}」之内（方案 B：请先向用户确认模型，再同步台账 model / models 后重跑 lint）`);
    }
  }

  // 四段顺序（【点评】段已取消，不再参与段序；存量页保留不报错）
  const idx = {};
  for (const lab of ['【思路】', '【列式】', '【结论】', '【易错】']) {
    const i = text.indexOf(lab);
    if (i >= 0) idx[lab] = i;
  }
  for (const lab of ['【思路】', '【列式】', '【结论】']) {
    if (idx[lab] === undefined) add('FAIL', `缺少 ${lab}`);
  }
  if (idx['【思路】'] !== undefined && idx['【列式】'] !== undefined && idx['【思路】'] > idx['【列式】']) add('FAIL', '【思路】在【列式】之后');
  if (idx['【列式】'] !== undefined && idx['【结论】'] !== undefined && idx['【列式】'] > idx['【结论】']) add('FAIL', '【列式】在【结论】之后');
  if (idx['【易错】'] !== undefined && idx['【结论】'] !== undefined && idx['【易错】'] < idx['【结论】']) add('FAIL', '【易错】位置在【结论】之前');

  // §2.4：讲解辅助段取代旧的行内讲法标记。
  // 〔拆题〕/〔板书〕/〔巧解〕全部作废——出现即告警，不再计字。
  const OLD_MARKS = text.match(/〔(?:拆题|板书|巧解)〕/g) || [];
  if (OLD_MARKS.length) add('WARN', `用了 v0.2.0 已作废的行内讲法标记：${[...new Set(OLD_MARKS)].join(' ')}（改用 §2.4 讲解辅助段，写在解析最前）`);

  /* v0.2.0 §2.4 讲解辅助段：位于正文最前的独立段，全篇至多一次，字数按 A/B/C 三档单列。
     形态：可选一段 `【结构定位段】…` + 至多两条 `1./2.` 展开，其后才允许出现【思路】。 */
  const CASE_LIMIT = { A: 120, B: 180, C: 240 };
  const siStart = text.indexOf('【结构定位段】');
  const siEnd = text.indexOf('【思路】');
  if (siStart >= 0) {
    const times = (text.match(/【结构定位段】/g) || []).length;
    if (times > 1) add('WARN', `【结构定位段】出现 ${times} 次，§2.4.1 要求全篇仅 1 次`);
    if (siEnd >= 0 && siStart > siEnd) add('FAIL', '【结构定位段】在【思路】之后，§2.4.1 要求写在解析最前');
    // 取从结构段起到【思路】之前的全部文字计字
    const seg = text.slice(siStart, siEnd >= 0 && siEnd > siStart ? siEnd : undefined);
    const budgetName = complexityBudget(q, text).name;
    const lim = CASE_LIMIT[budgetName] || CASE_LIMIT.B;
    const n = humanWordCount(seg.replace(/【结构定位段】/g, ''));
    if (n > lim) add('WARN', `讲解辅助段约 ${n} 字，超过${budgetName}档上限 ${lim}（§2.4.2；上限是天花板不是配额，禁止注水）`);
    // 展开条数：数 `1.` `2.` 这类编号行，>2 告警
    const expCount = seg.split('\n').filter((l) => /^\s*[1-9]\s*[.．、]/.test(l)).length;
    if (expCount > 2) add('WARN', `讲解辅助段展开 ${expCount} 条，§2.4.2/§2.4.5 要求 ≤2 条`);
    // §2.4.9 黑名单：元话语 / 预告句（机械可判定的两项）
    if (/本题考查|关键在于|值得注意|下面将|接下来/.test(seg)) add('WARN', '讲解辅助段命中 §2.4.9 黑名单：元话语 / 预告句');
  }

  // v0.2.0 §2.2.2：跨行大括号行首标记 ⎧/⎨/⎩ 必须连续成组、⎧ 起 ⎩ 止。
  const caseMarkLines = text.split('\n').filter((l) => /^\s*[⎧⎨⎩]/.test(l));
  if (caseMarkLines.length) {
    // 逐行核对标记顺序：不能 ⎨/⎩ 打头，且 ⎨ 不能是最后一行
    const marksSeq = text.split('\n').map((l) => (l.match(/^\s*([⎧⎨⎩])/) || [])[1]).filter(Boolean);
    if (marksSeq[0] !== '⎧') add('WARN', '跨行大括号应以行首 ⎧ 起（§2.2.2）');
    if (marksSeq[marksSeq.length - 1] !== '⎩') add('WARN', '跨行大括号应以行首 ⎩ 收尾，当前不成组（§2.2.2）');
    if (marksSeq.includes('⎨') && marksSeq.indexOf('⎨') === marksSeq.length - 1) add('WARN', '跨行大括号的 ⎨ 不能是末行（§2.2.2）');
  }

  // 禁用写法
  for (const { re, msg } of FORBIDDEN) if (re.test(text)) add('FAIL', msg);
  if (/显然|易得/.test(text)) add('WARN', '出现「显然/易得」');

  // §2.1 角标
  const cnSub = text.match(/[A-Za-z](弹|重|克|摩|支|压|合|总|初|末|内|外|电|阻|浮)/g);
  if (cnSub) add('FAIL', `中文角标：${[...new Set(cnSub)].join(' ')}（应为 W_A 形式，或干脆不加角标）`);
  const glued = text.match(/(?:^|[^A-Za-z_\u4e00-\u9fa5])((?:W|Ek|Ep)[A-D])(?![A-Za-z_0-9])/g);
  if (glued) add('FAIL', `角标连写：${[...new Set(glued.map((s) => s.trim()))].join(' ')}（应写 W_A）`);
  if (/<sub>|<sup>|_\{/.test(text)) add('FAIL', '角标用了 HTML / LaTeX 写法');

  // §2.2 公式线性语法
  let unbalanced = false, badSqrt = 0, badFrac = 0;
  for (let i = 0; i < text.length; i++) {
    const isSqrt = text.startsWith('\\sqrt', i);
    const isFrac = text.startsWith('\\frac', i);
    if (!isSqrt && !isFrac) continue;
    let j = i + 5;
    const groups = [];
    while (text[j] === '(') {
      let depth = 0, k = j;
      for (; k < text.length; k++) {
        if (text[k] === '(') depth++;
        else if (text[k] === ')') { depth--; if (depth === 0) break; }
      }
      if (k >= text.length) { unbalanced = true; break; }
      groups.push(text.slice(j, k + 1));
      j = k + 1;
    }
    if (unbalanced) break;
    if (isSqrt && groups.length !== 1) badSqrt++;
    if (isFrac && groups.length !== 2) badFrac++;
    i = j - 1;
  }
  if (unbalanced) add('FAIL', '\\sqrt / \\frac 的括号不成对');
  if (badSqrt) add('FAIL', `\\sqrt 后应接一对括号（${badSqrt} 处）`);
  if (badFrac) add('FAIL', `\\frac 后应接两组括号（${badFrac} 处）`);
  if (/√\s*\(/.test(text)) add('WARN', '用的是 √( ) 旧写法，建议改 \\sqrt( )');

  // 字数（不含尾注行）：只有超过该档「可容忍到」才提示，超建议上限不判错
  // v0.2.0：讲解辅助段（【结构定位段】起到【思路】前）单独计字（§2.4.2），不计入正文分档。
  const siCut = text.indexOf('【结构定位段】');
  const siCutEnd = text.indexOf('【思路】');
  const bodyText = (siCut >= 0 && siCutEnd > siCut) ? text.slice(siCutEnd) : text;
  const bodyLines = bodyText.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const body = bodyLines.filter((l) => !l.startsWith('【生成信息】')).join('');
  const budget = complexityBudget(q, text);
  const wordCount = humanWordCount(body);
  if (wordCount > budget.allow) {
    add('WARN', `正文约 ${wordCount} 字，超过${budget.name}档可容忍值 ${budget.allow}（建议 ${budget.suggest}）；`
      + '检查是否复述题干 / 事无巨细，别删关键方程');
  }

  // 列式是否成段（只对计算题有意义；选择题逐项判断、填空/简答常无方程）
  const isCalc = qtypes(q).some((t) => t.includes('计算') || t.includes('解答'));
  const lieShiStart = idx['【列式】'];
  const jieLunStart = idx['【结论】'];
  if (isCalc && lieShiStart !== undefined && jieLunStart !== undefined && jieLunStart > lieShiStart) {
    const seg = text.slice(lieShiStart, jieLunStart);
    const eqLines = seg.split('\n').filter((l) => l.includes('=')).length;
    if (eqLines < 2) add('WARN', '【列式】里含等号的步骤少于 2 行');
  }

  // 选择题 / 多选题要落到选项（多选题已单独标为 qt02，名字里没有「选择」二字，需兼容）
  if (qtypes(q).some((t) => t.includes('选择') || t.includes('多选'))) {
    const jl = idx['【结论】'] !== undefined ? text.slice(idx['【结论】']) : '';
    if (!/[ABCD][\s．.、:：]|选\s*[ABCD]|[ABCD]\s*项|答案\s*[ABCD]/.test(jl)) add('WARN', '选择题【结论】未点明选项字母');
  }

  // 复述题干（与 transcript 连续 14 字重合）
  const tb = (q.custom && q.custom.transcript && q.custom.transcript.blocks) || [];
  const src = tb.filter((b) => b.type === 'text' || b.type === 'sub').map((b) => b.text || '').join('');
  const flat = src.replace(/\s+/g, '');
  if (flat.length >= 14) {
    const bodyFlat = body.replace(/\s+/g, '');
    for (let i = 0; i + 14 <= flat.length; i++) {
      const win = flat.slice(i, i + 14);
      if (bodyFlat.includes(win)) { add('WARN', `疑似复述题干：「${win}」`); break; }
    }
  }

  return issues;
}

/* 多页逐页检查：超过 1 页时在每条问题前标页码，避免分不清是哪一页 */
function lintOne(q, flow) {
  const pages = analysisPages(q);
  const issues = [];
  if (!pages.length) { issues.push({ level: 'FAIL', msg: '解析为空' }); return issues; }
  const tb = ((q.custom || {}).transcript || {}).blocks || [];
  const stem = tb.filter((b) => b.type === 'text').map((b) => b.text || '').join(' ').slice(0, 300);
  const ctx = { qtype: qtypes(q).join(','), stem };
  for (const { no, text } of pages) {
    for (const i of lintPageText(q, text)) {
      issues.push({ level: i.level, msg: pages.length > 1 ? `第 ${no} 页：${i.msg}` : i.msg });
    }
    // 流程项校验：--flow 时逐页跑；页内有【校验】结构化行时始终跑（确定性比对）
    if (flow || /^【校验】/m.test(text)) {
      for (const i of checkAnalysis(text, ctx).issues) {
        const msg = formatIssue(i);
        issues.push({ level: i.level, msg: pages.length > 1 ? `第 ${no} 页：${msg}` : msg });
      }
    }
  }
  return issues;
}

function cmdLint(opt) {
  let targets = [];
  if (typeof opt.ids === 'string') {
    const ids = opt.ids.split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
      const q = questions.find((x) => x.id === id);
      if (q) targets.push(q);
      else console.log(`${id}  ← 找不到该题号`);
    }
  } else if (opt.last !== undefined) {
    const n = Number(opt.last) > 0 ? Number(opt.last) : 8;
    const done = questions.filter(hasAnalysis).sort((a, b) => lastAnalysisAt(b).localeCompare(lastAnalysisAt(a)));
    targets = done.slice(0, n);
  } else {
    targets = questions.filter(hasAnalysis).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  if (!targets.length) {
    console.log('没有可检查的解析。');
    return;
  }

  let pass = 0, warn = 0, fail = 0;
  for (const q of targets) {
    const issues = lintOne(q, opt.flow);
    const f = issues.filter((i) => i.level === 'FAIL');
    const w = issues.filter((i) => i.level === 'WARN');
    const tag = f.length ? 'FAIL' : (w.length ? 'WARN' : 'PASS');
    if (tag === 'FAIL') fail++;
    else if (tag === 'WARN') warn++;
    else pass++;
    const pgs = analysisPages(q);
    const len = pgs.reduce((a, x) => a + humanWordCount(x.text), 0);
    console.log(`${tag}  ${q.id}  (${pgs.length} 页 / ${len} 字)`);
    for (const i of f) console.log(`      ✗ ${i.msg}`);
    for (const i of w) console.log(`      · ${i.msg}`);
  }
  console.log(`\n合计 ${targets.length} 题：PASS ${pass}｜WARN ${warn}｜FAIL ${fail}`);
  if (fail) process.exitCode = 1;
}

/* ---------- sample（抽样复核 · 只读，绝不打印已写解析） ---------- */
const PLAN = path.join(ROOT, 'data', '_analysis_plan_147.json');

function readPlan() {
  if (!fs.existsSync(PLAN)) {
    console.log(`找不到批次计划：${PLAN}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  } catch (e) {
    console.log(`批次计划读取失败：${e.message}`);
    return null;
  }
}

function hashPick(ids, seed) {
  if (!ids.length) return null;
  let h = (Number(seed) || 1) * 7919;
  for (const ch of ids.join('')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ids[h % ids.length];
}

function sampleCard(p, n) {
  const q = p.q;
  const tp = qtypes(q).join('/') || '未标注';
  const done = hasAnalysis(q) ? '已写解析' : '尚未写解析';
  console.log(`  ${n}. ${q.id}  ${String(q.difficulty).padStart(4)}★ q=${q.quality}  ${tp}  ${chapters(q).join(' + ')}  [${done}]`);
  console.log(`     ${p.reason}`);
  console.log(`     题面图 data/images/${q.id}/  ｜ 转录 node agent/wb.mjs show ${q.id}`);
  if (p.extra) console.log(`     ${p.extra}`);
}

function cmdSample(opt) {
  const RULES = '规则：遮住 custom.analyses[] 各页的解析文字，只看题面图 + 转录独立重做，比对结论与关键数值。';
  const ESC = '升级：1 处实质错误 → 该批 100% 复核；连续 2 批出错 → 暂停改策略；图读错 → 回看同专题全部题。结论记入 docs/解析进度.md。';

  if (opt.plan !== undefined) {
    const plan = readPlan();
    if (!plan) return;
    console.log(`抽样总览｜${plan.batches.length} 批 / 可写 ${plan.writable} 题｜每批 2 题（本批最难题 + 哈希抽 1 题）`);
    for (const b of plan.batches) {
      console.log(`  ${b.id}  ${b.type} ${String(b.size).padStart(2)} 题  ${b.sampleQids.map((s) => s.slice(-6)).join(' , ')}`);
    }
    console.log(`\n${RULES}\n${ESC}`);
    return;
  }

  let picked = [];
  let title = '';

  if (typeof opt.ids === 'string') {
    const ids = opt.ids.split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
      const q = questions.find((x) => x.id === id);
      if (q) picked.push({ q, reason: '指定题', extra: '' });
      else console.log(`${id}  ← 找不到该题号`);
    }
    title = `指定 ${picked.length} 题 · 盲复算卡`;
  } else if (typeof opt.batch === 'string') {
    const plan = readPlan();
    if (!plan) return;
    const key = opt.batch.trim().toUpperCase();
    const b = plan.batches.find((x) => x.id.toUpperCase() === key);
    if (!b) {
      console.log(`计划里没有批次 ${opt.batch}。可用 sample --plan 查看全部批次。`);
      return;
    }
    picked = b.sampleQids.map((id, i) => {
      const flag = b.flagged.find((f) => f.id === id);
      return {
        q: questions.find((x) => x.id === id),
        reason: i === 0 ? '本批最难题' : '可复现哈希抽样',
        extra: flag ? `⚠ 该题标记：${flag.flags.join('、')}` : '',
      };
    }).filter((p) => !!p.q);
    title = `${b.id}｜${b.type} ${b.size} 题，抽 ${picked.length} 题（${Math.round(picked.length / b.size * 100)}%）`;
  } else {
    const n = Number(opt.last) > 0 ? Number(opt.last) : 20;
    const m = Number(opt.size) > 0 ? Number(opt.size) : 3;
    const recent = questions.filter(hasAnalysis)
      .sort((a, b) => lastAnalysisAt(b).localeCompare(lastAnalysisAt(a)))
      .slice(0, n);
    if (!recent.length) {
      console.log('没有已写解析，无法做跨批抽查。');
      return;
    }
    const pool = recent.map((q) => q.id).sort();
    const chosen = new Set();
    for (let i = 1; i <= Math.min(m, pool.length); i++) {
      let guard = 0;
      let c = hashPick(pool, i);
      while (chosen.has(c) && guard++ < pool.length) c = hashPick(pool, i + guard);
      if (c) chosen.add(c);
    }
    picked = [...chosen].map((id) => ({
      q: questions.find((x) => x.id === id),
      reason: '跨批一致性抽查（固定哈希，可复现）',
      extra: '另查：风格漂移 / 角标公式与转录一致 / 尾注代号统一',
    }));
    title = `近 ${recent.length} 份解析中抽 ${picked.length} 题 · 跨批一致性`;
  }

  if (!picked.length) {
    console.log('没有可抽的题。');
    return;
  }
  console.log(title);
  picked.forEach((p, i) => sampleCard(p, i + 1));
  console.log(`\n${RULES}\n${ESC}`);
}

/* ---------- main ---------- */
const { pos, opt } = parseArgs(process.argv.slice(2));
const cmd = pos[0];
if (cmd === 'stats') cmdStats();
else if (cmd === 'pending') cmdPending(opt);
else if (cmd === 'lint') cmdLint(opt);
else if (cmd === 'sample') cmdSample(opt);
else {
  console.log('用法：');
  console.log('  node agent/analysis-qa.mjs stats');
  console.log('  node agent/analysis-qa.mjs pending --batch C02  ｜或 --type 选择题 --size 8 --index 0');
  console.log('  node agent/analysis-qa.mjs lint [--all | --ids q_a,q_b | --last 8]');
  console.log('  node agent/analysis-qa.mjs sample --batch C01 | --plan | --last 20 --size 3 | --ids q_a,q_b');
}
