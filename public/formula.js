/* 物理题库 · 公式线性语法 → 页面 MathML / Word 高清 PNG
   语法（见 docs/答案解析格式标准-v0.1.1.md §2.2）：
     \sqrt(2gh)  或兼容存量 √(2gh)
     \frac(a+b)(c+d)
     可嵌套：\sqrt(\frac(a+b)(2))
   数据字段仍是纯文本；页面交浏览器原生 MathML Core 渲染，
   复制到 Word 的 text/html 里把每个公式换成 3 倍分辨率 PNG <img>，
   text/plain 保持源码不变。公式图只在复制时临时生成，不落盘、不写 state.json。 */
(function (global) {
  'use strict';

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }
  /* 角标（下角标）的三段式规则：
     - 底：1~3 位拉丁字母或希腊字母（μ_1、ω_P、ρ_月 这类底不是 A-Za-z）
     - 标：1~4 位字母数字（max / min / 2）、1~2 个汉字（月 / 地 / 甲 / 弹）、罗马数字（Ⅰ / Ⅱ）
     - 两侧守卫：紧邻处不能是字母数字下划线或汉字 —— 题号 `q_20261115_029` 这类长串因此不会被误转。
     旧版只认 [A-Za-z]{1,3}_[A-Za-z0-9]{1,2}，于是 v_月 / v_max / μ_1 / T_Ⅰ 全都漏成字面下划线。 */
  var SCRIPT_BASE = '[A-Za-z\\u0391-\\u03c9]{1,3}';
  /* 下标按类型分支，右守卫写在每个分支里（这点很关键）：
     - 纯数字 / 汉字：后面允许直接跟字母 —— `F_1s1`、`GM_月mr²` 这类缺空格的连写也能正确切
     - 字母+数字：`B0`、`N1` 整体当下标
     - 纯字母：必须吃掉整个词（`max`、`spring`），不能截成 `_s` + `pring`
     题号 `q_20261115_029` 靠「纯数字分支最多 2 位 + 后面不能还是数字」挡住。 */
  var SCRIPT_SUB = '(?:' +
    '[0-9]{1,2}(?![0-9_])' +
    '|[\\u4e00-\\u9fa5]{1,2}[0-9]{0,2}(?![0-9_])' +
    '|[A-Za-z]{1,6}[0-9]{1,2}(?![A-Za-z0-9_])' +
    '|[A-Za-z]{1,6}(?![A-Za-z0-9_])' +
    '|[\\u2160-\\u217f]' +
    '|[⊥∥∠△]' +
    ')';
  var SCRIPT_L = '(?<![A-Za-z_\\u4e00-\\u9fa5])';
  var SUB_RE = new RegExp(SCRIPT_L + '(' + SCRIPT_BASE + ')_(' + SCRIPT_SUB + ')', 'g');
  /* 网页正文 13px、Word 正文 11pt，两边基准不同，所以下标样式分开给：
     - 网页用相对字号 smaller（约 83%），保持原来的观感不变；
     - Word 富文本用绝对 9pt（正文 11pt 的 82%）。实测 Word 对 font-size:smaller
       只给到 7.5pt（w:sz=15），明显偏小；写成 9pt 会保留为 w:sz=18。
       mso-text-raise 是 Word 专有属性、浏览器会忽略，用来让下标再多沉 1pt，
       接近网页里「下角标略超出 m 下缘」的样子（导出为 w:position=-2）。 */
  var WEB_SUB_STYLE = 'vertical-align:sub;font-size:smaller';
  var WORD_SUB_STYLE = 'vertical-align:sub;font-size:9pt;mso-text-raise:-1pt';
  /* 上角标：`^2` / `^(3/2)` / `^{−1/2}` / `^n` → 真上标（不再显示字面 ^）。
     Word 里用 mso-text-raise 正值抬升（导出成 w:position 正值），字号与下标一致取绝对 9pt。 */
  var WEB_SUP_STYLE = 'vertical-align:super;font-size:smaller';
  var WORD_SUP_STYLE = 'vertical-align:super;font-size:9pt;mso-text-raise:1pt';
  /* 指数只吃「一个整体」：{…} / (…) 取括号内；否则只吃一个数字串或单字母。
     刻意不贪婪，避免把 `T^2r` 里的 r 也吞进指数。 */
  var SUP_INNER = '\\{[^{}]*\\}|\\([^()]*\\)|[+\\-−]?[0-9]+(?:\\.[0-9]+)?|[A-Za-z]';
  var SUP_RE = new RegExp('\\^(' + SUP_INNER + ')', 'g');
  /* 没写下划线的「字母+单个数字」也当数字下角标：`T1`→T₁、`m2`→m₂、`L1`→L₁。
     刻意收得很紧，避免误伤：
       - 只吃 1 个数字（`sin30`、`cos60` 这类两位角度不会中招）
       - 数字前后不能再接字母数字下划线（`m1g`、`r1T1` 这种缺空格的连写不动）
       - 显式排除 sin / cos / tan / log 等函数名
       - 前面不能是字母（`abc1` 这种半个单词不碰） */
  var NUM_SUB_RE = new RegExp(
    SCRIPT_L + '(?!(?:sin|cos|tan|cot|sec|csc|log|ln|lg|arc)[0-9])' +
    '([A-Za-z]{1,3})([0-9])(?![0-9A-Za-z_.])', 'g');
  /* 斜杠分数的「分子」字符集：字母数字 + 常用希腊字母 + 完整的 ^2 / ^(3/2) 上标。
     旧写法只认 [A-Za-z0-9…]，于是 `3π/(…)` 认不出（π 不在内）、`r^3/(…)` 只把 3 当分子、
     把 ^ 孤零零留在正文里 —— 渲染成上标后这个缺陷会直接露出来。 */
  var MOL_RE = /(?:[A-Za-z0-9²³¹⁰⁴-⁹_πθαβγλμωφΔΩ]|\^\{[^{}]*\}|\^\([^()]*\)|\^[+\-−]?[0-9]+(?:\.[0-9]+)?|\^[A-Za-z])+\s*$/;
  function supInner(g) {
    return String(g).replace(/^[\{(]/, '').replace(/[\)\}]$/, '');
  }
  /* LaTeX 风格的「指数/下标本身就是分数」：^{\frac(3)(2)}、_{\frac(a)(b)}。
     这种写法里 \frac 会被 parse 单独切成分数节点，^ 就落在前一个文字节点末尾成了孤儿字面。
     这里先折成斜杠写法（上标内用 a/b 是排版惯例），再交给上标逻辑。 */
  function foldFracScripts(s) {
    return String(s).replace(/([\^_])\{\\frac\(([^()]*)\)\(([^()]*)\)\}/g, function (_m, mark, a, b) {
      var simple = !/[+\-−\s]/.test(a) && !/[+\-−\s]/.test(b);
      return mark + '{' + (simple ? a + '/' + b : '(' + a + ')/(' + b + ')') + '}';
    });
  }
  /* 上下角标一并处理：先上标、再下标（指数里不会出现下划线，顺序无冲突）。 */
  function scripts(escaped, subStyle, supStyle) {
    var subCss = subStyle || WEB_SUB_STYLE;
    function oneLine(line) {
      var s = line;
      // 顺序：数字下标 → 上标 → 下划线。数字规则必须最先跑（在原始文本上），
      // 否则 `T_1` 先变成 HTML 标签，数字规则会去碰标签里的字符。
      s = s.replace(NUM_SUB_RE, function (_m, base, d) {
        return base + '<sub style="' + subCss + '">' + d + '</sub>';
      });
      s = s.replace(SUP_RE, function (_m, g) {
        return '<sup style="' + (supStyle || WEB_SUP_STYLE) + '">' + supInner(g) + '</sup>';
      });
      return s.replace(SUB_RE, function (_m, base, sub) {
        return base + '<sub style="' + subCss + '">' + sub + '</sub>';
      });
    }
    var lines = String(escaped).split('\n');
    // 【生成信息】尾注是元信息（模型名形如 "DeepSeek V4.1"、"Hy4"、"GLM 5.3"），
    // 里面的字母+数字不是物理量角标：从这一行起到文末整段原样保留。
    // 尾注本身可能换行，所以不能只跳单行。
    var cut = -1;
    for (var i = 0; i < lines.length; i++) {
      if (/^\s*【生成信息】/.test(lines[i])) { cut = i; break; }
    }
    if (cut < 0) return lines.map(oneLine).join('\n');
    var head = lines.slice(0, cut).map(oneLine).join('\n');
    return (head ? head + '\n' : '') + lines.slice(cut).join('\n');
  }
  function subscripts(escaped, style) { return scripts(escaped, style); }
  var FONT = '"Cambria Math", "Times New Roman", "Microsoft YaHei", serif';

  /* ---------- 解析：括号配对，支持嵌套 ---------- */
  function matchParen(s, open) {
    var d = 0;
    for (var j = open; j < s.length; j++) {
      var c = s[j];
      if (c === '(' || c === '（') d++;
      else if (c === ')' || c === '）') { d--; if (d === 0) return j; }
    }
    return -1;
  }

  /* 向前配对括号：给定右括号下标，返回对应左括号下标，找不到返回 -1 */
  function matchOpen(s, close) {
    var d = 0;
    for (var j = close; j >= 0; j--) {
      var c = s.charAt(j);
      if (c === ')' || c === '）') d++;
      else if (c === '(' || c === '（') { d--; if (d === 0) return j; }
    }
    return -1;
  }

  /* 读「一个分母原子」：\sqrt(...) / √(...) / \frac(...)(...) / (...) / 数字串 / 符号串。
     只吃紧邻的一个整体，不贪婪，避免把后面的中文也吞掉。 */
  function readAtom(s, start) {
    var j = start;
    while (j < s.length && /\s/.test(s.charAt(j))) j++;
    if (j >= s.length) return null;
    var at = s.slice(j);
    if (at.indexOf('\\sqrt[') === 0) {
      var rb0 = s.indexOf(']', j + 6);
      if (rb0 > j && s.charAt(rb0 + 1) === '(') {
        var dg0 = s.slice(j + 6, rb0).trim();
        var e0 = matchParen(s, rb0 + 1);
        if (e0 > 0 && /^[1-9][0-9]?$/.test(dg0)) {
          return { nodes: [{ type: 'sqrt', child: parse(s.slice(rb0 + 2, e0)), degree: Number(dg0) !== 2 ? Number(dg0) : undefined }], end: e0 + 1 };
        }
      }
    }
    if (at.indexOf('\\sqrt(') === 0) {
      var e = matchParen(s, j + 5);
      if (e < 0) return null;
      return { nodes: [{ type: 'sqrt', child: parse(s.slice(j + 6, e)) }], end: e + 1 };
    }
    if (s.charAt(j) === '√' && s.charAt(j + 1) === '(') {
      var e2 = matchParen(s, j + 1);
      if (e2 < 0) return null;
      return { nodes: [{ type: 'sqrt', child: parse(s.slice(j + 2, e2)) }], end: e2 + 1 };
    }
    if (at.indexOf('\\frac(') === 0) {
      var e3 = matchParen(s, j + 5);
      if (e3 < 0) return null;
      var k = e3 + 1;
      while (k < s.length && /\s/.test(s.charAt(k))) k++;
      if (s.charAt(k) !== '(' && s.charAt(k) !== '（') return null;
      var e4 = matchParen(s, k);
      if (e4 < 0) return null;
      return { nodes: [{ type: 'frac', num: parse(s.slice(j + 6, e3)), den: parse(s.slice(k + 1, e4)) }], end: e4 + 1 };
    }
    if (s.charAt(j) === '(' || s.charAt(j) === '（') {
      var e5 = matchParen(s, j);
      if (e5 < 0) return null;
      return { nodes: parse(s.slice(j + 1, e5)), end: e5 + 1 };
    }
    var m = /^([0-9]+(?:\.[0-9]+)?)/.exec(at) || /^([A-Za-z]{1,4}(?:_[A-Za-z0-9]{1,2})?)/.exec(at);
    if (m) return { nodes: parse(m[1]), end: j + m[1].length };
    return null;
  }

  /* 把 `X / Y` 识别成竖排分数（分子分母上下叠）。
     只有下面是这三种「左边是整体」的情形才转，其余保持普通斜杠 ——
     避免把 `2gh/2`、`a/b` 这类普通除法误判：
       ① 紧邻的根号 / 分数  √(6gR)/2 、 \frac(a)(b)/2
       ② 末尾的括号组       (a+b)/(c+d)
       ③ 分母是括号组       a/(b+c)、v²/(2g) */
  function tryFraction(s, i, buf, nodes) {
    if (s.charAt(i) !== '/') return null;
    if (!buf.trim() && nodes.length) {
      var prev = nodes[nodes.length - 1];
      if (prev && (prev.type === 'sqrt' || prev.type === 'frac')) {
        var d1 = readAtom(s, i + 1);
        if (d1) {
          nodes.pop();
          return { buf: buf, node: { type: 'frac', num: [prev], den: d1.nodes, raw: (prev.raw || '') + buf + s.slice(i, d1.end) }, end: d1.end };
        }
      }
    }
    var t = buf.replace(/\s+$/, '');
    var last = t.charAt(t.length - 1);
    if (last === ')' || last === '）') {
      var open = matchOpen(t, t.length - 1);
      if (open >= 0) {
        var inner = t.slice(open + 1, t.length - 1);
        // 含中文的括号、或只有单个字符的「（1）」这类序号，都不当作公式分子
        if (!/[\u4e00-\u9fa5]/.test(inner) && inner.replace(/\s+/g, '').length >= 2) {
          var d2 = readAtom(s, i + 1);
          if (d2) {
            return { buf: buf.slice(0, open), node: { type: 'frac', num: parse(inner), den: d2.nodes, raw: buf.slice(open) + s.slice(i, d2.end) }, end: d2.end };
          }
        }
      }
    }
    if (s.charAt(i + 1) === '(' || s.charAt(i + 1) === '（') {
      var m = MOL_RE.exec(buf);
      if (m) {
        var d3 = readAtom(s, i + 1);
        if (d3) {
          return { buf: buf.slice(0, m.index), node: { type: 'frac', num: parse(m[0].trim()), den: d3.nodes, raw: m[0] + s.slice(i, d3.end) }, end: d3.end };
        }
      }
    }
    return null;
  }

  function parse(s) {
    // 先把「^{\frac(a)(b)}」这类写法折成斜杠形式，避免 ^ 与分数被拆到两个节点
    s = foldFracScripts(String(s == null ? '' : s));
    var nodes = [], buf = '', i = 0;
    function flush() { if (buf) { nodes.push({ type: 'text', text: buf }); buf = ''; } }
    while (i < s.length) {
      var kind = null, start = 0, sqrtDeg = 0;
      if (s.indexOf('\\sqrt[', i) === i) {
        var rb = s.indexOf(']', i + 6);
        if (rb > i && s.charAt(rb + 1) === '(') {
          var dg = s.slice(i + 6, rb).trim();
          if (/^[1-9][0-9]?$/.test(dg)) { kind = 'sqrt'; sqrtDeg = Number(dg); start = rb + 2; }
        }
      }
      if (!kind) {
        if (s.indexOf('\\sqrt(', i) === i) { kind = 'sqrt'; start = i + 6; }
        else if (s.indexOf('\\frac(', i) === i) { kind = 'frac'; start = i + 6; }
        else if (s.charAt(i) === '√' && s.charAt(i + 1) === '(') { kind = 'sqrt'; start = i + 2; }
      }
      if (!kind) {
        if (s.charAt(i) === '/') {
          var fr = tryFraction(s, i, buf, nodes);
          if (fr) {
            buf = fr.buf;
            // ⚠ 顺序：先把 buf 里攒下的前文 flush 成节点，再 push 分数。
            // 以前直接 push，前文要等到下一次 flush（往往是段尾）才吐出来，
            // 于是自动识别的分数（vT/(2π) 这种）会整段窜到文字前面 ——
            // 页面表现为「式子堆在段首、r = 后面空着」。显式 \frac() 走下面的 flush 分支，不受影响。
            if (buf && /\S/.test(buf)) flush(); else buf = '';
            if (fr.node) nodes.push(fr.node);
            i = fr.end;
            continue;
          }
        }
        buf += s.charAt(i); i++; continue;
      }
      var open = start - 1, end = matchParen(s, open);
      if (end < 0) { buf += s.charAt(i); i++; continue; }
      var inner = s.slice(start, end);
      if (kind === 'sqrt') {
        flush(); nodes.push({ type: 'sqrt', child: parse(inner), raw: s.slice(i, end + 1), degree: sqrtDeg && sqrtDeg !== 2 ? sqrtDeg : undefined }); i = end + 1; continue;
      }
      var j = end + 1;
      while (j < s.length && /\s/.test(s.charAt(j))) j++;
      if (s.charAt(j) !== '(' && s.charAt(j) !== '（') { buf += s.slice(i, end + 1); i = end + 1; continue; }
      var end2 = matchParen(s, j);
      if (end2 < 0) { buf += s.slice(i, end + 1); i = end + 1; continue; }
      flush();
      nodes.push({ type: 'frac', num: parse(inner), den: parse(s.slice(j + 1, end2)), raw: s.slice(i, end2 + 1) });
      i = end2 + 1;
    }
    flush();
    return nodes;
  }

  function has(s) { return /\\sqrt\s*[\[(]|\\frac\s*\(|√\(/.test(String(s == null ? '' : s)); }

  /* ---------- 页面：MathML ---------- */
  /* 公式内部（分数 / 根号里）的上下角标：下角标用 msub，上角标用 msup。
     msup 的底数是「刚输出的上一个元素」，所以这里改成数组顺序收集，遇 ^ 时弹出栈顶包一层。 */
  function textToMathML(s) {
    var out = [], buf = '';
    function flush() { if (buf) { out.push('<mtext>' + esc(buf) + '</mtext>'); buf = ''; } }
    var re = new RegExp(
      SCRIPT_L + '(' + SCRIPT_BASE + ')_(' + SCRIPT_SUB + ')' +
      '|\\^(' + SUP_INNER + ')' +
      '|([0-9]+(?:\\.[0-9]+)?)' +
      '|([A-Za-z\\u0391-\\u03c9])' +
      '|([+\\-−=×·/])', 'g'), m, last = 0;
    while ((m = re.exec(s)) !== null) {
      buf += s.slice(last, m.index); last = re.lastIndex;
      if (m[1]) {
        flush();
        // 中文下标（M_月）用 mtext，避免被当成斜体变量
        var subTag = /[\u4e00-\u9fa5]/.test(m[2]) ? 'mtext' : 'mi';
        out.push('<msub><mi>' + esc(m[1]) + '</mi><' + subTag + '>' + esc(m[2]) + '</' + subTag + '></msub>');
      }
      else if (m[3]) {
        flush();
        var innerExp = supInner(m[3]);
        var expFr = splitPowFraction(innerExp);
        var expHtml = expFr
          ? '<mfrac><mrow>' + mathNodes(parse(expFr.num)) + '</mrow><mrow>' + mathNodes(parse(expFr.den)) + '</mrow></mfrac>'
          : textToMathML(innerExp);
        var base = out.length ? out.pop() : '';
        // ^ 前面没接住东西（或只接住空白）时不要塞个空底数进去，退化成普通排列
        if (!base || /^<mtext>\s*<\/mtext>$/.test(base)) out.push('<mrow>' + expHtml + '</mrow>');
        else out.push('<msup>' + base + '<mrow>' + expHtml + '</mrow></msup>');
      }
      else if (m[4]) { flush(); out.push('<mn>' + m[4] + '</mn>'); }
      else if (m[5]) { flush(); out.push('<mi>' + m[5] + '</mi>'); }
      else if (m[6]) { flush(); out.push('<mo>' + esc(m[6]) + '</mo>'); }
    }
    buf += s.slice(last); flush();
    return out.join('');
  }

  /* 只生成内部节点；<math> 根由 toMathML 包一次，避免根号 / 分数里嵌套 <math> */
  function mathNodes(nodes) {
    return nodes.map(function (n) {
      if (n.type === 'text') return textToMathML(n.text);
      if (n.type === 'sqrt') {
        if (n.degree && Number(n.degree) > 2) return '<mroot>' + mathNodes(n.child) + '<mn>' + esc(String(n.degree)) + '</mn></mroot>';
        return '<msqrt>' + mathNodes(n.child) + '</msqrt>';
      }
      // mfrac 只接受「分子 / 分母」两个子元素，多元素必须用 mrow 包起来
      if (n.type === 'frac') return '<mfrac><mrow>' + mathNodes(n.num) + '</mrow><mrow>' + mathNodes(n.den) + '</mrow></mfrac>';
      return '';
    }).join('');
  }
  function toMathML(nodes) {
    return '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow>' + mathNodes(nodes) + '</mrow></math>';
  }

  function renderPage(raw) {
    var nodes = parse(raw);
    // 普通文字里也要把 W_A / m_A 渲染成真下标：以前只有公式节点内走了 textToMathML，
    // 结果页面上一直显示 `m_A` 字面，只有复制到 Word 才变下标 —— 两边观感不一致。
    return nodes.map(function (n) {
      return n.type === 'text' ? renderScriptsWithPowFrac(n.text, WEB_SUB_STYLE, WEB_SUP_STYLE, 13) : toMathML([n]);
    }).join('');
  }

  /* ---------- 解析内嵌 SVG 示意图（2026-11-28）----------
     语法：解析纯文本里写一段
       ```svg
       <svg viewBox="0 0 400 240">…</svg>
       ```
     页面渲染成矢量图；文字部分仍走原来的公式渲染。数据仍是纯文本，
     CLI / state.json 都不用改。为了安全，只允许白名单标签与属性，
     去掉 script / foreignObject / 事件属性 / href / style。 */
  var SVG_FENCE = /```svg[ \t]*\r?\n([\s\S]*?)```/g;
  var SVG_TAGS = {
    svg: 1, g: 1, title: 1, desc: 1, defs: 1, marker: 1,
    path: 1, line: 1, polyline: 1, polygon: 1, rect: 1,
    circle: 1, ellipse: 1, text: 1, tspan: 1
  };
  /* 属性名按 XML 原样保留：viewBox / stroke-width 这类大小写敏感。 */
  var SVG_ATTRS = {
    viewBox: 1, x: 1, y: 1, dx: 1, dy: 1, width: 1, height: 1,
    x1: 1, y1: 1, x2: 1, y2: 1, cx: 1, cy: 1, r: 1, rx: 1, ry: 1,
    points: 1, d: 1, transform: 1, 'marker-end': 1, 'marker-start': 1,
    fill: 1, stroke: 1, 'stroke-width': 1, 'stroke-dasharray': 1,
    'stroke-linecap': 1, 'stroke-linejoin': 1, opacity: 1,
    'font-size': 1, 'font-family': 1, 'text-anchor': 1,
    'dominant-baseline': 1, 'markerWidth': 1, 'markerHeight': 1,
    'markerUnits': 1, 'orient': 1, 'refX': 1, 'refY': 1,
    id: 1, class: 1
  };
  function sanitizeSvg(code) {
    if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return '';
    var doc;
    try { doc = new DOMParser().parseFromString(String(code), 'image/svg+xml'); }
    catch (e) { return ''; }
    if (!doc || doc.querySelector('parsererror')) return '';
    var root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg') return '';
    function clean(node) {
      var kids = Array.prototype.slice.call(node.childNodes);
      kids.forEach(function (n) {
        if (n.nodeType === 1) {
          var tag = n.nodeName.toLowerCase().replace(/^svg:/, '');
          if (!SVG_TAGS[tag]) { node.removeChild(n); return; }
          Array.prototype.slice.call(n.attributes).forEach(function (a) {
            var an = a.name;
            if (!SVG_ATTRS[an] && !SVG_ATTRS[an.toLowerCase()]) n.removeAttribute(an);
            else if (/^on/i.test(an) || /javascript:/i.test(a.value) || an.toLowerCase() === 'style') n.removeAttribute(an);
          });
          clean(n);
        } else if (n.nodeType !== 3) {
          node.removeChild(n);
        }
      });
    }
    clean(root);
    root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!root.getAttribute('viewBox')) root.setAttribute('viewBox', '0 0 400 240');
    root.setAttribute('class', 'an-inline-svg');
    return new XMLSerializer().serializeToString(root);
  }
  /* ---------- 跨行大括号（v0.2.0 §2.2.2）----------
     行首连续的 `⎧ / ⎨ / ⎩` 行构成一组 cases：首 ⎧、末 ⎩、中间可 ⎨。
     页面用 MathML `<mo fence stretchy>` + `<mtable>` 渲染成随行数拉伸的左侧大括号；
     Word 用两列表格（左列跨行大括号、右列逐行公式 PNG）。
     标记必须连续成组、位于行首；零散单个当普通字符。 */
  var CASE_LINE_RE = /^[ \t]*(⎧|⎨|⎩)/;
  function splitCases(src) {
    var lines = String(src == null ? '' : src).split('\n');
    var out = [], buf = [];
    function flush() { if (buf.length) { out.push({ t: 'text', s: buf.join('\n') }); buf = []; } }
    var i = 0;
    while (i < lines.length) {
      var first = CASE_LINE_RE.exec(lines[i]);
      if (first && first[1] === '⎧') {
        var rows = [], j = i;
        while (j < lines.length) {
          var mm = CASE_LINE_RE.exec(lines[j]);
          if (!mm) break;
          rows.push({ mark: mm[1], text: lines[j].slice(mm[0].length) });
          j++;
        }
        if (rows.length >= 2 && rows[rows.length - 1].mark === '⎩') {
          flush(); out.push({ t: 'cases', rows: rows }); i = j; continue;
        }
      }
      buf.push(lines[i]); i++;
    }
    flush();
    return out;
  }
  function renderCasesPage(rows) {
    var body = rows.map(function (r) {
      return '<mtr><mtd><mrow>' + mathNodes(parse(r.text)) + '</mrow></mtd></mtr>';
    }).join('');
    return '<math xmlns="http://www.w3.org/1998/Math/MathML" class="an-cases-math"><mrow>'
      + '<mo fence="true" stretchy="true">{</mo><mtable>' + body + '</mtable></mrow></math>';
  }
  function renderBlocks(chunk) {
    return splitCases(chunk).map(function (seg) {
      return seg.t === 'cases' ? renderCasesPage(seg.rows) : renderPage(seg.s);
    }).join('');
  }
  function renderPageWithDiagrams(raw) {
    var src = String(raw == null ? '' : raw);
    var out = '', last = 0, m;
    SVG_FENCE.lastIndex = 0;
    while ((m = SVG_FENCE.exec(src)) !== null) {
      out += renderBlocks(src.slice(last, m.index));
      var svg = sanitizeSvg(m[1]);
      out += svg ? '<figure class="an-svg-fig">' + svg + '</figure>'
                 : '<p class="an-svg-err">［内嵌示意图解析失败：请检查 svg 代码与 ``` 围栏］</p>';
      last = m.index + m[0].length;
    }
    out += renderBlocks(src.slice(last));
    return out;
  }
  function stripSvgFences(raw) {
    return String(raw == null ? '' : raw).replace(new RegExp(SVG_FENCE.source, 'g'), '［内嵌示意图见页面］');
  }

  /* ---------- Word：canvas 3x PNG ---------- */
  /* Word 的公式是 canvas 画成 PNG 的，不走 HTML/MathML，所以这里也得认上下角标。
     text 为空、只有 sup 的片段表示「上标挂在刚刚画出的那个字符的右上角」。 */
  var SCRIPT_RE = new RegExp(SUB_RE.source + '|\\^(' + SUP_INNER + ')', 'g');
  function splitScripts(s) {
    var out = [], last = 0, m;
    SCRIPT_RE.lastIndex = 0;
    while ((m = SCRIPT_RE.exec(s)) !== null) {
      if (m.index > last) out.push({ text: s.slice(last, m.index) });
      if (m[1]) out.push({ text: m[1], sub: m[2] });
      else out.push({ text: '', sup: supInner(m[3]) });
      last = SCRIPT_RE.lastIndex;
    }
    if (last < s.length) out.push({ text: s.slice(last) });
    return out;
  }

  function ctxOf() { return document.createElement('canvas').getContext('2d'); }

  /* ---- 画布公式排版（Word 导出 + 转录区共用）----
     所有度量统一成「相对基线」的 asc（基线以上）/ desc（基线以下），绘制严格用同一套数。
     旧版根号只加了 asc、没算内部内容（如分母）的 desc，PNG 画布底部会把分母裁掉。 */
  function fontCss(px) { return px + 'px ' + FONT; }

  function measureText(ctx, s, fs) {
    var parts = splitScripts(s);
    var w = 0, asc = fs * 0.82, desc = fs * 0.26;
    for (var k = 0; k < parts.length; k++) {
      var p = parts[k];
      if (p.text) {
        ctx.font = fontCss(fs);
        w += ctx.measureText(p.text).width;
      }
      if (p.sub) {
        var sfs = fs * 0.70;
        ctx.font = fontCss(sfs);
        w += ctx.measureText(p.sub).width;
        desc = Math.max(desc, fs * 0.28 + sfs * 0.32);
      }
      if (p.sup) {
        var sfs2 = fs * 0.70;
        ctx.font = fontCss(sfs2);
        w += ctx.measureText(p.sup).width;
        asc = Math.max(asc, fs * 0.42 + sfs2 * 0.88);
      }
    }
    ctx.font = fontCss(fs);
    return { w: w, asc: asc, desc: desc };
  }

  var FRAC_SCALE = 0.84;

  function fracGeom(fs, a, b) {
    var gap = fs * 0.11, axis = fs * 0.26;
    var innerW = Math.max(a.w, b.w);
    var fw = innerW + fs * 0.20;
    return {
      gap: gap, axis: axis, fw: fw,
      width: fw + fs * 0.10,
      asc: axis + gap + a.h,
      desc: gap + b.h - axis
    };
  }

  function sqrtGeom(fs, cm, degree) {
    var shift = fs * 0.04;        // 根号内内容相对外基线略抬高，视觉居中
    var gapTop = fs * 0.13;
    var gapRight = fs * 0.10;
    var tickW = fs * 0.72;
    var contentTop = -shift - cm.asc;
    var contentBottom = -shift + cm.desc;
    var yTop = contentTop - gapTop;
    var yBottom = Math.max(contentBottom + fs * 0.02, fs * 0.10);
    var deg = (degree && Number(degree) > 2) ? String(degree) : '';
    var degFs = fs * 0.52;
    var degW = deg ? (deg.length * degFs * 0.62 + fs * 0.04) : 0;
    var degBaseline = yTop + degFs * 0.50;
    var degTop = degBaseline - degFs * 0.86;
    return {
      shift: shift, gapTop: gapTop, gapRight: gapRight, tickW: tickW,
      contentTop: contentTop, yTop: yTop, yBottom: yBottom,
      deg: deg, degFs: degFs, degW: degW, degBaseline: degBaseline,
      width: degW + tickW + fs * 0.03 + cm.w + gapRight,
      asc: Math.max(-yTop, deg ? (-degTop + fs * 0.02) : 0),
      desc: yBottom
    };
  }

  function layoutNodes(ctx, nodes, fs) {
    var w = 0, asc = fs * 0.82, desc = fs * 0.26;
    ctx.font = fontCss(fs);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.type === 'text') {
        var tm = measureText(ctx, n.text, fs);
        w += tm.w;
        asc = Math.max(asc, tm.asc);
        desc = Math.max(desc, tm.desc);
      } else if (n.type === 'sqrt') {
        var cm = layoutNodes(ctx, n.child, fs);
        var sg = sqrtGeom(fs, cm, n.degree);
        w += sg.width;
        asc = Math.max(asc, sg.asc);
        desc = Math.max(desc, sg.desc);
      } else if (n.type === 'frac') {
        var cfs = fs * FRAC_SCALE;
        var a = layoutNodes(ctx, n.num, cfs), b = layoutNodes(ctx, n.den, cfs);
        var fg = fracGeom(fs, a, b);
        w += fg.width;
        asc = Math.max(asc, fg.asc);
        desc = Math.max(desc, fg.desc);
      }
    }
    asc += fs * 0.03; desc += fs * 0.03;   // 抗锯齿 / 笔画宽度余量
    return { w: w, asc: asc, desc: desc, h: asc + desc };
  }

  function draw(ctx, nodes, x, top, fs, m) {
    var base = top + m.asc, cx = x;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#222';
    ctx.strokeStyle = '#222';
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.type === 'text') {
        var parts = splitScripts(n.text);
        for (var k = 0; k < parts.length; k++) {
          var p = parts[k];
          ctx.font = fontCss(fs);
          if (p.text) {
            ctx.fillText(p.text, cx, base);
            cx += ctx.measureText(p.text).width;
          }
          if (p.sub) {
            var sfs = fs * 0.70;
            ctx.font = fontCss(sfs);
            ctx.fillText(p.sub, cx, base + fs * 0.28);
            cx += ctx.measureText(p.sub).width;
          }
          if (p.sup) {
            var sfs2 = fs * 0.70;
            ctx.font = fontCss(sfs2);
            cx -= fs * 0.03;
            ctx.fillText(p.sup, cx, base - fs * 0.42);
            cx += ctx.measureText(p.sup).width + fs * 0.03;
          }
        }
      } else if (n.type === 'sqrt') {
        var cm = layoutNodes(ctx, n.child, fs);
        var sg = sqrtGeom(fs, cm, n.degree);
        var yTop = base + sg.yTop, yBottom = base + sg.yBottom;
        var H = yBottom - yTop;
        var rx = cx + sg.degW;
        var x0 = rx + fs * 0.02;
        var childX = rx + sg.tickW + fs * 0.03;
        var overEnd = childX + cm.w + fs * 0.03;
        if (sg.deg) {
          ctx.font = fontCss(sg.degFs);
          ctx.fillText(sg.deg, cx + fs * 0.02, base + sg.degBaseline);
        }
        // 自绘印刷体根号：小勾 → 斜下 → 长斜上 → 顶部横线（随内容高度拉伸，不依赖字体字形）
        ctx.lineWidth = Math.max(1, fs * 0.062);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x0, yBottom - H * 0.26);
        ctx.lineTo(rx + sg.tickW * 0.20, yBottom - H * 0.36);
        ctx.lineTo(rx + sg.tickW * 0.44, yBottom);
        ctx.lineTo(rx + sg.tickW, yTop);
        ctx.lineTo(overEnd, yTop);
        ctx.stroke();
        draw(ctx, n.child, childX, base + sg.contentTop, fs, cm);
        cx += sg.width;
      } else if (n.type === 'frac') {
        var cfs = fs * FRAC_SCALE;
        var a = layoutNodes(ctx, n.num, cfs), b = layoutNodes(ctx, n.den, cfs);
        var fg = fracGeom(fs, a, b);
        var barY = base - fg.axis;
        draw(ctx, n.num, cx + (fg.fw - a.w) / 2, barY - fg.gap - a.h, cfs, a);
        draw(ctx, n.den, cx + (fg.fw - b.w) / 2, barY + fg.gap, cfs, b);
        ctx.lineWidth = Math.max(1, fs * 0.055);
        ctx.lineCap = 'butt';
        ctx.beginPath();
        ctx.moveTo(cx + fs * 0.04, barY);
        ctx.lineTo(cx + fg.fw - fs * 0.04, barY);
        ctx.stroke();
        cx += fg.width;
      }
    }
  }

  /* 画成 3 倍 PNG。forWeb=true 时按基线对齐（vertical-align 负偏移），供转录区与 Word 同款显示 */
  function pngImg(nodes, fs, forWeb) {
    fs = fs || 15;
    var scale = 3;
    var measureCtx = ctxOf();
    var m = layoutNodes(measureCtx, nodes, fs);
    var pad = 4;
    var w = Math.max(2, Math.ceil(m.w) + pad * 2), h = Math.max(2, Math.ceil(m.h) + pad * 2);
    var c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    var ctx = c.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    draw(ctx, nodes, pad, pad, fs, m);
    var src;
    try { src = c.toDataURL('image/png'); }
    catch (e) { return ''; }
    var vAlign = forWeb ? ('-' + (m.desc + pad).toFixed(1) + 'px') : 'middle';
    return '<img class="mf-img" src="' + src + '" width="' + w + '" height="' + h + '" ' +
      'style="width:' + w + 'px;height:' + h + 'px;vertical-align:' + vAlign + ';border:0" ' +
      'draggable="false" alt="公式">';
  }

  /* ---------- 分数指数（如 39^{3/2}、m^{1/3}）打印体 ----------
     线性源码里的 ^{\frac(a)(b)} 会被折成 ^{a/b}。这里把它单独画成一张
     「基线归一」的小 PNG：图片底边 = 正文基线，分数内容整体抬高到上标位置，
     网页（vertical-align:baseline）和 Word（内嵌图底边贴基线）都对齐一致。 */
  function splitPowFraction(exp) {
    var str = String(exp == null ? '' : exp).trim();
    var depth = 0, pos = -1;
    for (var i = 0; i < str.length; i++) {
      var c = str.charAt(i);
      if (c === '(' || c === '（') depth++;
      else if (c === ')' || c === '）') depth--;
      else if (c === '/' && depth === 0) { pos = i; break; }
    }
    if (pos < 0) return null;
    function stripPair(x) {
      x = String(x || '').trim();
      if (x.length < 2) return x;
      var first = x.charAt(0), last = x.charAt(x.length - 1);
      if (!((first === '(' || first === '（') && (last === ')' || last === '）'))) return x;
      var d = 0;
      for (var j = 0; j < x.length; j++) {
        var ch = x.charAt(j);
        if (ch === '(' || ch === '（') d++;
        else if (ch === ')' || ch === '）') { d--; if (d === 0 && j < x.length - 1) return x; }
      }
      return x.slice(1, -1).trim();
    }
    var num = stripPair(str.slice(0, pos)), den = stripPair(str.slice(pos + 1));
    if (!num || !den) return null;
    return { num: num, den: den };
  }
  var POW_FRAC_RE = /\^\{([^{}]*\/[^{}]*)\}|\^\(([^()]*\/[^()]*)\)/g;

  function powFracImg(fr, fs) {
    var mainFs = fs || 13;
    var pfs = mainFs * 0.66;            // 指数里的小分数整体字号
    var ctx0 = ctxOf();
    var node = { type: 'frac', num: parse(fr.num), den: parse(fr.den) };
    var m = layoutNodes(ctx0, [node], pfs);
    var scale = 3;
    var padX = 2, padTop = 2;
    var baseGap = Math.max(1, Math.round(mainFs * 0.24));   // 分数底边抬到基线上方
    var w = Math.max(4, Math.ceil(m.w) + padX * 2);
    var h = Math.max(6, Math.ceil(padTop + m.h + baseGap));
    var c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    var ctx = c.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    draw(ctx, [node], padX, padTop, pfs, m);
    var src;
    try { src = c.toDataURL('image/png'); } catch (e) { return esc('^' + fr.num + '/' + fr.den); }
    return '<img class="mf-img mf-pow" src="' + src + '" width="' + w + '" height="' + h + '" ' +
      'style="width:' + w + 'px;height:' + h + 'px;vertical-align:baseline;border:0" ' +
      'draggable="false" alt="分数指数">';
  }

  /* 普通文字里遇到 ^分数 时替换成 PNG，其余仍走 HTML 上下角标 */
  function renderScriptsWithPowFrac(s, subStyle, supStyle, fs) {
    var out = '', last = 0, m;
    POW_FRAC_RE.lastIndex = 0;
    while ((m = POW_FRAC_RE.exec(s)) !== null) {
      var inner = m[1] != null ? m[1] : m[2];
      var fr = splitPowFraction(inner);
      if (!fr) continue;
      if (m.index > last) out += scripts(esc(s.slice(last, m.index)), subStyle, supStyle);
      out += powFracImg(fr, fs);
      last = POW_FRAC_RE.lastIndex;
    }
    if (last < s.length) out += scripts(esc(s.slice(last)), subStyle, supStyle);
    return out;
  }

  function renderWordPlain(raw, fs) {
    // 内嵌 SVG 是网页专用：复制到 Word 时换成一行占位说明，不把源码倒给用户。
    return parse(stripSvgFences(raw)).map(function (n) {
      return n.type === 'text'
        ? renderScriptsWithPowFrac(n.text, WORD_SUB_STYLE, WORD_SUP_STYLE, fs || 15).replace(/\n/g, '<br>')
        : pngImg([n], fs);
    }).join('');
  }
  function renderCasesWord(rows, fs) {
    // Word 富文本：左列跨行大括号（字号按行数放大）、右列逐行走正常公式渲染。
    var n = rows.length;
    var braceFs = Math.round((fs || 15) * (1.35 + 0.55 * n));
    var html = '<table class="an-cases-word" style="border-collapse:collapse;display:inline-table;vertical-align:middle;margin:4px 0"><tbody>';
    for (var i = 0; i < n; i++) {
      html += '<tr>';
      if (i === 0) {
        html += '<td rowspan="' + n + '" style="vertical-align:middle;text-align:center;font-size:'
          + braceFs + 'px;line-height:1;padding-right:6px">{</td>';
      }
      html += '<td style="vertical-align:middle;padding:1px 0">' + renderWordPlain(rows[i].text, fs) + '</td>';
      html += '</tr>';
    }
    return html + '</tbody></table>';
  }
  /* 转录区（网页）公式：文字仍走 HTML（可选中），根号/分数等公式节点用与 Word 导出相同的
     画布 PNG 渲染，保证网页上看到的印刷体根号就是最终导出 Word 的样子。 */
  function renderTranscript(raw, fs) {
    fs = fs || 13;
    var fi = 0;
    return parse(String(raw == null ? '' : raw)).map(function (n) {
      if (n.type === 'text') return renderScriptsWithPowFrac(n.text, WEB_SUB_STYLE, WEB_SUP_STYLE, fs);
      var html = pngImg([n], fs, true);
      var fsrc = n.raw != null ? String(n.raw) : '';
      if (fsrc && html) {
        // 把源码片段挂在图片上：双击图片打开可视化公式编辑框（app.js 负责替换回对应段落）
        html = html.replace('<img ', '<img data-fsrc="' + esc(fsrc) + '" data-fi="' + (fi++) + '" title="双击修改公式" ');
        html = '<span class="mf-f">' + html + '</span>';
      }
      return html;
    }).join('');
  }
  function renderWord(raw, fs) {
    return splitCases(stripSvgFences(raw)).map(function (seg) {
      return seg.t === 'cases' ? renderCasesWord(seg.rows, fs) : renderWordPlain(seg.s, fs);
    }).join('');
  }

  global.Formula = {
    has: has, parse: parse, textSegments: splitScripts, toMathML: toMathML,
    renderPage: renderPage, renderWord: renderWord,
    renderPageWithDiagrams: renderPageWithDiagrams,
    renderTranscript: renderTranscript,
    splitCases: splitCases,
    _pngImg: pngImg
  };
})(window);
