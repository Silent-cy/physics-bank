/**
 * 解析流程项校验（规则见 state.json 登记的 analysisFormat.file §5.2–§5.8）
 *
 * 设计约束：
 *  - 纯函数：只吃文本，不读文件、不改题库、不联网。题库数据与页面不新增任何字段。
 *  - 只判「流程有没有走」，不判「物理对不对」。物理正确性靠第二份独立解析 + 差异清单 + 逐题复核。
 *  - 两种模式：
 *      structured —— 页内有【校验】行时，按字段做确定性比对，冲突可判 FAIL（可被 --strict 阻断）；
 *      heuristic  —— 无【校验】行时，用文本模式粗判，只出 WARN，绝不阻断。
 *
 * 调用点（不要重复实现，统一 import 本模块）：
 *  1) agent/wb.mjs analysis  落盘前 → 默认告警；--strict 时 FAIL 拒绝写入；--no-check 跳过
 *  2) agent/analysis-qa.mjs lint --flow  批量巡检（默认不开启，避免存量页面刷屏）
 */

const READ_WORD = /(读数|读得|读作|示数|表盘|截距|刻度)/;
const UNIT_NUM = /\d+(?:\.\d+)?\s*(?:mA|A|V|mV|Ω|kΩ|MΩ|mm|cm|T|mT)(?![A-Za-z])/;
const BACK_WORD = /(代回|回代|与.{0,12}相符|偏差|落在.{0,10}上)/;
const CIRCUIT_WORD = /(接线柱|表头|分流|量程|改装|倍率|滑动变阻器|电阻箱)/;
const JUDGE_RE = /([A-D])\s*(?:选项|项)?\s*[：:]?\s*(不成立|成立|不对|对|错|正确|错误|有误)/g;
const PICK_RE = /(?:故选|答案[：:]|选)\s*([A-D]{1,4})(?![A-Za-z])/;

export function normPick(s) {
  return String(s || '').toUpperCase().replace(/[^A-D]/g, '')
    .split('').sort().filter((v, i, a) => a.indexOf(v) === i).join('');
}

/** 抽取正文里的逐项判定：{ yes: 'AC', no: 'BD' } */
export function extractJudgements(text) {
  const yes = new Set(), no = new Set();
  for (const line of String(text || '').split('\n')) {
    JUDGE_RE.lastIndex = 0;
    let m;
    while ((m = JUDGE_RE.exec(line))) {
      const i = m.index;
      const prev = i > 0 ? line[i - 1] : '';
      const boundaryOk = i === 0 || /[、，,；;（(：:\s]/.test(prev);
      if (!boundaryOk) continue;
      const before = line.slice(Math.max(0, i - 3), i);
      if (/与\s*$/.test(before)) continue; // 「与 A 项同理」不算判定
      const verdict = m[2];
      if (/(不成立|不对|错|错误|有误)/.test(verdict)) no.add(m[1]);
      else yes.add(m[1]);
    }
  }
  const join = (set) => [...set].sort().join('');
  return { yes: join(yes), no: join(no) };
}

/** 抽取【结论】行里的答案集合，返回数组（多小问会有多条） */
export function extractPicks(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/【结论】[^\n]*/g)) {
    const p = m[0].match(PICK_RE);
    if (p) {
      const v = normPick(p[1]);
      if (v) out.push(v);
    }
  }
  return out;
}

function parseVerifyLine(text) {
  const raw = (String(text || '').match(/^【校验】.*$/m) || [])[0];
  if (!raw) return null;
  const kv = {};
  raw.replace(/^【校验】/, '').split(/[;；]/).forEach((seg) => {
    const i = seg.indexOf('=');
    if (i > 0) kv[seg.slice(0, i).trim().toLowerCase()] = seg.slice(i + 1).trim();
  });
  return { raw, kv };
}

/**
 * @param {string} rawText 一页解析的纯文本
 * @param {{qtype?:string, stem?:string, isCircuit?:boolean}} ctx
 * @returns {{issues:Array<{level:'FAIL'|'WARN',rule:string,msg:string}>, meta:object}}
 */
export function checkAnalysis(rawText, ctx = {}) {
  const issues = [];
  const add = (level, rule, msg) => issues.push({ level, rule, msg });
  const text = String(rawText || '');
  const qtype = String(ctx.qtype || '');
  const stem = String(ctx.stem || '');
  const isChoice = /单选|多选|选择/.test(qtype) || /故选/.test(text);

  /* ---------- 模式 A：作者写了【校验】行，严格按字段判 ---------- */
  const verify = parseVerifyLine(text);
  if (verify) {
    const kv = verify.kv;
    const type = String(kv.type || '').toLowerCase();
    if (isChoice || type === 'single' || type === 'multi') {
      const t = normPick(kv.true || '');
      const a = normPick(kv.answer || '');
      if (!t || !a) add('WARN', 'V', '【校验】行缺 true / answer 字段');
      else if (t !== a) add('FAIL', 'V', `【校验】true=${t} 与 answer=${a} 不一致`);
      if (type === 'single' && a.length > 1) add('FAIL', 'V', `【校验】type=single 但 answer=${a}`);
      if (type === 'multi' && a.length === 1) add('FAIL', 'V', `【校验】type=multi 但 answer 只有 ${a}`);
    }
    if (kv.readings && !kv.readings.includes('@')) add('WARN', 'V', '【校验】readings 未用 @ 标最小分度');
    if (type === 'calc' && String(kv.rebuild || '').toLowerCase() !== 'ok') add('WARN', 'V', '计算题【校验】缺 rebuild=ok');
    return { issues, meta: { mode: 'structured', verify: kv } };
  }

  /* ---------- 模式 B：没有【校验】行，启发式粗判（只出 WARN） ---------- */
  const meta = { mode: 'heuristic', picks: [], judgements: null, reverse: false };

  if (isChoice) {
    const picks = extractPicks(text);
    meta.picks = picks;
    if (!picks.length) {
      add('WARN', 'R1', '未找到「故选 X」形式的结论，无法做集合校验');
    } else if (picks.length > 1) {
      add('WARN', 'R1', `本页有 ${picks.length} 条【结论】，多小问暂不自动校验`);
    } else {
      const j = extractJudgements(text);
      meta.judgements = j;
      if (!j.yes && !j.no) {
        add('WARN', 'R1', '未识别到逐项判定行（形如「A 对 / B 错」），无法做集合校验');
      } else {
        const reverse = /(不正确|错误的|不符合|不可能)/.test(stem);
        meta.reverse = reverse;
        const target = reverse ? j.no : j.yes;
        if (target !== picks[0]) {
          add('WARN', 'R1',
            `结论 ${picks[0]} 与正文判${reverse ? '错' : '对'}的选项 ${target || '（空）'} 不一致`);
        }
      }
    }
  }

  if (READ_WORD.test(text) && UNIT_NUM.test(text) && !BACK_WORD.test(text)) {
    add('WARN', 'R2', '提到图上读数但未见「代回」校验（§5.4 读数两行制）');
  }

  const isCircuit = ctx.isCircuit || CIRCUIT_WORD.test(text);
  if (isCircuit) {
    const hasPath = /(串联|并联)/.test(text) && /(接在|两端|节点|公共端|之间|分流|干路)/.test(text);
    if (!hasPath) add('WARN', 'R3', '电路题未见走线描述（串 / 并 / 接在哪两端，§5.3）');
  }

  return { issues, meta };
}

export function formatIssue(i) {
  return `[${i.level}][${i.rule}] ${i.msg}`;
}

export function summarize(issues) {
  return {
    fail: issues.filter((i) => i.level === 'FAIL').length,
    warn: issues.filter((i) => i.level === 'WARN').length,
  };
}
