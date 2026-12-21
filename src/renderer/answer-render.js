/* 统一答案渲染器：把模型输出的 Markdown 约定（公式 / 代码块 / 选项 / 填空 / 普通行）
 * 渲染成安全的 HTML。所有文本一律转义，绝不把模型原文直接塞进 innerHTML。
 * 依赖 window.katex / window.hljs；任一缺失时自动降级，不抛异常。 */
(function (root) {
  'use strict';

  var LANG_RE = /^[A-Za-z0-9+#._-]{1,20}$/;

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---------- 依赖降级 ---------- */

  function getKatex() {
    try {
      return root.katex && typeof root.katex.renderToString === 'function' ? root.katex : null;
    } catch (err) { return null; }
  }

  function getHljs() {
    try {
      return root.hljs && typeof root.hljs.highlight === 'function' ? root.hljs : null;
    } catch (err) { return null; }
  }

  function katexHtml(tex, displayMode) {
    var katex = getKatex();
    if (!katex) return mathFallback(tex, displayMode);
    try {
      return katex.renderToString(tex, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: 'ignore',
        trust: false,
      });
    } catch (err) {
      return mathFallback(tex, displayMode);
    }
  }

  function mathFallback(tex, displayMode) {
    return '<code class="md-math-fallback' + (displayMode ? ' md-math-display' : '')
      + '">' + escapeHtml(tex) + '</code>';
  }

  function codeHtml(code, lang) {
    var hljs = getHljs();
    var known = false;
    if (hljs && lang && LANG_RE.test(lang)) {
      var grammar = hljs.getLanguage ? hljs.getLanguage(lang) : null;
      if (grammar) known = true;
    }
    var cls = 'hljs' + (known ? ' language-' + lang.toLowerCase() : '');
    var inner;
    if (hljs) {
      try {
        if (known) {
          inner = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
        } else if (lang) {
          /* 声明了语言但没收录：按纯文本高亮，避免 highlightAuto 猜错语言。 */
          inner = hljs.highlight(code, { language: '', ignoreIllegals: true }).value;
        } else {
          inner = hljs.highlightAuto(code).value;
        }
      } catch (err) {
        inner = escapeHtml(code);
      }
    } else {
      inner = escapeHtml(code);
    }
    var label = known ? lang : (lang ? lang : '代码');
    return '<div class="md-code-block">'
      + '<span class="md-lang">' + escapeHtml(label) + '</span>'
      + '<pre><code class="' + cls + '">' + inner + '</code></pre>'
      + '</div>';
  }

  /* ---------- 占位符 ---------- */
  /* 解析出的富文本块先换成不含特殊字符的占位符，等文本处理完再还原，
   * 保证占位符不会被行级解析二次转义。 */

  var PLACEHOLDER_PREFIX = '\u0000AR';

  function makeStore() {
    var blocks = [];
    return {
      add: function (html) {
        var token = PLACEHOLDER_PREFIX + blocks.length + '\u0000';
        blocks.push(html);
        return token;
      },
      restore: function (text) {
        return text.replace(/\u0000AR(\d+)\u0000/g, function (_, i) {
          var html = blocks[Number(i)];
          return html == null ? '' : html;
        });
      },
    };
  }

  /* ---------- 第一遍：围栏代码块（含流式未闭合容错） ---------- */

  function extractCodeBlocks(text, store) {
    var src = String(text).replace(/\r/g, '');
    var out = '';
    var pos = 0;
    while (pos < src.length) {
      var idx = src.indexOf('```', pos);
      if (idx === -1) break;
      /* 只认行首的 ``` 围栏，避免正文里的三个反引号被误判。 */
      if (idx !== 0 && src[idx - 1] !== '\n') {
        out += src.slice(pos, idx + 3);
        pos = idx + 3;
        continue;
      }
      var lm = src.slice(idx + 3).match(/^([A-Za-z0-9+#._-]*)[ \t]*\n?/);
      var bodyStart = idx + 3 + lm[0].length;
      /* 找下一个 ``` 结束围栏；找不到就是流式输出中的未闭合块，一直取到文末。 */
      var end = src.indexOf('```', bodyStart);
      var code;
      var consumed;
      if (end === -1) {
        code = src.slice(bodyStart);
        consumed = src.length;
      } else {
        code = src.slice(bodyStart, end);
        consumed = end + 3;
      }
      code = code.replace(/\n$/, '');
      out += src.slice(pos, idx) + store.add(codeHtml(code, lm[1].toLowerCase()));
      pos = consumed;
      if (end === -1) break;
    }
    out += src.slice(pos);
    return out;
  }

  /* ---------- 第二遍：公式 ---------- */

  /* 行内公式 $...$：两侧不能是数字/字母（避免误伤价格、变量名），内容不含换行。 */
  var INLINE_MATH_RE = /(^|[^A-Za-z0-9])\$(?!\s)((?:\\.|[^$\\\n])+?)\$(?![A-Za-z0-9])/g;
  var PAREN_MATH_RE = /\\\((?:\\.|[^\\])*?\\\)/g;

  function extractMath(text, store) {
    var katex = getKatex();
    /* $$...$$ 展示公式：允许跨行 */
    var out = text.replace(/\$\$([\s\S]+?)\$\$/g, function (full, tex) {
      return store.add(katexHtml(tex.trim(), true));
    });
    out = out.replace(PAREN_MATH_RE, function (full) {
      var tex = full.slice(2, -2).trim();
      if (!tex) return full;
      return store.add(katexHtml(tex, false));
    });
    out = out.replace(INLINE_MATH_RE, function (full, prefix, tex) {
      tex = tex.trim();
      if (!tex) return full;
      /* KaTeX 缺失时同样走占位符，回退 HTML 不能被后面的 escapeHtml 二次转义。 */
      return prefix + store.add(katexHtml(tex, false));
    });
    return out;
  }

  /* ---------- 行内代码 `...` ---------- */
  /* 反引号内容不参与任何行级标记，整段转义后放进占位符。
   * 必须先于公式提取执行：`echo $x$` 这类内容不能被当成公式。 */

  function extractInlineCode(text, store) {
    return String(text).replace(/`([^`\n]+?)`/g, function (full, code) {
      return store.add('<code class="md-inline-code">' + escapeHtml(code) + '</code>');
    });
  }

  /* ---------- 答案行：全局提取正确选项集合 ---------- */
  /* 形如「答案：B」「答案：A、B、D」「答案：ABD」；代码块/公式已换成占位符，不会被误伤。 */

  /* 放宽：允许「正确答案：」「**答案：B**」「答案：B。/答案：B，因为…」等常见模型输出。 */
  var ANSWER_LINE_RE = /^(?:\*\*)?\s*(?:正确|最终|参考)?\s*答案\s*[:：]\s*(?:\*\*)?\s*([A-Za-z](?:[A-Za-z、,，./和\s]*[A-Za-z])?)(?=$|[^\u4e00-\u9fa5A-Za-z、,，./和\s])/;

  function collectAnswerKeys(text) {
    var keys = {};
    var lines = String(text).split('\n');
    for (var i = 0; i < lines.length; i += 1) {
      var m = lines[i].trim().match(ANSWER_LINE_RE);
      if (!m) continue;
      var letters = m[1].toUpperCase().match(/[A-Z]/g) || [];
      for (var j = 0; j < letters.length; j += 1) keys[letters[j]] = true;
    }
    return keys;
  }

  /* ---------- 行内标记：填空下划线 / ==高亮== / 加粗 ---------- */

  function inlineMarks(text) {
    var out = text
      /* ==填空高亮== */
      .replace(/==([^=\n]+?)==/g, function (_, inner) {
        return '<span class="md-blank">' + inner + '</span>';
      })
      /* ____ 裸下划线填空 */
      .replace(/_{4,}/g, '<span class="md-blank md-blank-line"></span>')
      /* **加粗** */
      .replace(/\*\*([^*\n]+?)\*\*/g, function (_, inner) {
        return '<strong>' + inner + '</strong>';
      })
      /* *斜体*（加粗已先处理，剩下的单星号按斜体） */
      .replace(/\*([^*\n]+?)\*/g, function (_, inner) {
        return '<em>' + inner + '</em>';
      });
    return out;
  }

  /* ---------- 问答题选项行：A. / B、/ C) 等；兼容全角 ．）： ---------- */

  var OPTION_RE = /^([A-Za-z])[.、．)）:：]\s*/;

  function isOptionLine(line) {
    return OPTION_RE.test(line) && line.length <= 400;
  }

  /* ---------- 标题识别（面试变体用；笔试变体只认 # 号标题） ---------- */

  function headingText(line, inWritten) {
    var m = line.match(/^#{1,6}\s+(.*)$/);
    if (m) return m[1].trim();
    if (inWritten) return null;
    m = line.match(/^【(.+?)】\s*[:：]?\s*(.*)$/);
    if (m) return (m[1] + (m[2] ? '：' + m[2] : '')).trim();
    return null;
  }

  /* ---------- 主流程 ---------- */

  function renderBlocks(text, variant) {
    var lines = text.split('\n');
    var html = [];
    var i = 0;
    var inWritten = variant !== 'interview';
    /* 先全局扫一遍答案行，选项渲染时据此标记正确项。 */
    var answerKeys = collectAnswerKeys(text);

    function flushParagraph(buf) {
      if (!buf.length) return;
      var merged = buf.join('<br />');
      html.push('<p class="md-p">' + merged + '</p>');
    }

    while (i < lines.length) {
      var raw = lines[i];
      var line = raw.trim();

      /* 富文本占位符独占一行：直接输出 */
      if (/^\u0000AR\d+\u0000$/.test(line)) {
        html.push(line);
        i += 1;
        continue;
      }

      if (!line) {
        i += 1;
        continue;
      }

      /* 答案行：单独成行高亮，正确选项字母加粗 */
      if (ANSWER_LINE_RE.test(line)) {
        html.push('<p class="md-p md-answer-line">答案：<strong>'
          + escapeHtml(line.replace(/^答案\s*[:：]\s*/, '')) + '</strong></p>');
        i += 1;
        continue;
      }

      /* 选项组：连续以 A. B. C. 开头的行合成一个选项卡容器；命中答案的加 is-correct */
      if (isOptionLine(line)) {
        var opts = [];
        while (i < lines.length && isOptionLine(lines[i].trim())) {
          var optLine = lines[i].trim();
          var m = optLine.match(OPTION_RE);
          var key = m[1].toUpperCase();
          var cls = 'md-option' + (answerKeys[key] ? ' is-correct' : '');
          opts.push('<div class="' + cls + '"><span class="md-option-key">' + escapeHtml(m[1]) + '</span><span class="md-option-text">' + inlineMarks(escapeHtml(optLine.slice(m[0].length))) + '</span></div>');
          i += 1;
        }
        html.push('<div class="md-options">' + opts.join('') + '</div>');
        continue;
      }

      /* 标题：# 或（面试变体）【】开头 */
      var head = headingText(line, inWritten);
      if (head !== null) {
        html.push('<div class="md-head">' + inlineMarks(escapeHtml(head)) + '</div>');
        i += 1;
        continue;
      }

      /* 列表行 */
      var bullet = line.match(/^[-*•·]\s+(.*)$/);
      if (bullet) {
        var items = [];
        while (i < lines.length) {
          var bl = lines[i].trim();
          var bm = bl.match(/^[-*•·]\s+(.*)$/);
          if (!bm) break;
          items.push('<li>' + inlineMarks(escapeHtml(bm[1])) + '</li>');
          i += 1;
        }
        html.push('<ul class="md-list">' + items.join('') + '</ul>');
        continue;
      }

      /* 有序列表：1. / 1) / 1、 */
      var ordered = line.match(/^\d+[.、．)]\s+(.*)$/);
      if (ordered) {
        var oitems = [];
        while (i < lines.length) {
          var ol = lines[i].trim();
          var om = ol.match(/^\d+[.、．)]\s+(.*)$/);
          if (!om) break;
          oitems.push('<li>' + inlineMarks(escapeHtml(om[1])) + '</li>');
          i += 1;
        }
        html.push('<ol class="md-list">' + oitems.join('') + '</ol>');
        continue;
      }

      /* 引用：连续 > 开头行合并成一段引用 */
      var quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        var qbuf = [];
        while (i < lines.length) {
          var ql = lines[i].trim();
          var qm = ql.match(/^>\s?(.*)$/);
          if (!qm) break;
          qbuf.push(inlineMarks(escapeHtml(qm[1])));
          i += 1;
        }
        html.push('<blockquote class="md-quote">' + qbuf.join('<br />') + '</blockquote>');
        continue;
      }

      /* 普通行：面试变体用绿点，笔试变体聚合成段落 */
      if (inWritten) {
        var buf = [inlineMarks(escapeHtml(line))];
        i += 1;
        while (i < lines.length) {
          var next = lines[i].trim();
          if (!next || /^\u0000AR\d+\u0000$/.test(next) || isOptionLine(next)
            || ANSWER_LINE_RE.test(next) || headingText(next, inWritten) !== null
            || /^[-*•·]\s+/.test(next) || /^\d+[.、．)]\s+/.test(next) || /^>\s?/.test(next)) break;
          buf.push(inlineMarks(escapeHtml(next)));
          i += 1;
        }
        flushParagraph(buf);
      } else {
        html.push('<span class="md-point">' + inlineMarks(escapeHtml(line)) + '</span>');
        i += 1;
      }
    }
    flushParagraph([]);
    return html.join('');
  }

  function renderToHtml(text, options) {
    var opts = options || {};
    var variant = opts.variant === 'interview' ? 'interview' : 'written';
    var source = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (!source.trim()) return '';
    var store = makeStore();
    var stage = extractCodeBlocks(source, store);
    stage = extractInlineCode(stage, store);
    stage = extractMath(stage, store);
    var body = renderBlocks(stage, variant);
    /* 占位符在 escapeHtml 之外单独还原，保证富文本 HTML 原样输出。 */
    return store.restore(body);
  }

  var api = { renderToHtml: renderToHtml, escapeHtml: escapeHtml };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AnswerRender = api;
}(typeof window !== 'undefined' ? window : globalThis));