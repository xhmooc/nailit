/* 简历 / 大纲优化：导入清洗、规则摘要、按题检索。
 *
 * 目标：原文完整保留在本地，每次问答只发送精简版 + 与当前问题最相关的少量片段，
 * 避免把整份简历/大纲在每道题里重复发送。全部是确定性纯函数，零网络、可单测。
 */
const crypto = require('crypto');

const MAX_RAW_CHARS = 20000;
const RESUME_BRIEF_MAX = 1100;
const SYLLABUS_BRIEF_MAX = 700;
const SNIPPET_BUDGET = 500;

/* ---------- 导入清洗 ---------- */

function isHeadingLine(line) {
  const text = String(line || '').trim();
  if (!text) return false;
  if (/^#{1,4}\s/.test(text)) return true;
  if (/^(第[一二三四五六七八九十\d]+[章节讲部分篇]|[一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+[、.．]\s*[^\d])/.test(text)) return true;
  if (/^[【\[][^】\]]{2,16}[】\]]$/.test(text)) return true;
  return /^[^\s，。！？；：,.!?;:]{2,14}$/.test(text) && !/[，。；：,.!?;:]/.test(text);
}

function isBulletLine(line) {
  return /^([•·●▪◦*\-–—]|[（(]\d{1,2}[)）]|\d{1,2}[、)）]|\d{1,2}\.(?!\d))\s*/.test(String(line || ''));
}

/* 清洗导入文本：统一字符、去页眉页脚/页码、合并 PDF 断行、压缩空行。
 * 不删正文语义，只去掉明显的噪声与排版痕迹。 */
function normalizeImportText(raw) {
  let text = String(raw || '');
  text = text.normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\uFEFF\u200B\u200C\u200D]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\u00A0/g, ' ');

  let lines = text.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim());

  // 去掉重复页眉/页脚/页码：同一条短行出现 >=3 次，或匹配页码
  const freq = new Map();
  for (const line of lines) {
    if (line && line.length <= 40) freq.set(line, (freq.get(line) || 0) + 1);
  }
  lines = lines.filter((line) => {
    if (!line) return true;
    if (/^第?\s*\d+\s*页(\s*[/／]\s*共?\s*\d+\s*页)?$/.test(line)) return false;
    if (/^[-—–]?\s*\d+\s*[-—–]?$/.test(line)) return false;
    // 重复页眉/页脚通常是普通短行；标题和列表项即使重复（如重复页）也不能整行删掉
    if (line.length <= 40 && (freq.get(line) || 0) >= 3 && !isHeadingLine(line) && !isBulletLine(line)) return false;
    return true;
  });

  // 合并被 PDF 切开的断行（保守策略；例题/解析/答案等新段落不并入上一行）
  const NO_MERGE_START = /^(例题|解析|答案|参考|习题|真题|详解|补充|说明|注意|注[:：]|例[:：])/;
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let cur = lines[i];
    if (!cur) { out.push(''); continue; }
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (!next) break;
      const commaEnd = /[，、,;；/]$/.test(cur);
      const nextLooksHeader = /\d{4}[-./年]/.test(next) || /[|｜]/.test(next) || /^[A-Za-z]+\s*[：:]/.test(next);
      const endsOpen = !isBulletLine(next) && !isHeadingLine(next) && !NO_MERGE_START.test(next)
        && !(nextLooksHeader && !commaEnd)
        && (
          commaEnd
          || (!/[。！？!?.：:]$/.test(cur) && cur.length >= 18 && !isHeadingLine(cur) && !isBulletLine(cur))
        );
      if (!endsOpen) break;
      const asciiJoin = /[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(next);
      cur = cur + (asciiJoin ? ' ' : '') + next;
      i += 1;
    }
    out.push(cur);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* ---------- 规则版摘要 ---------- */

const RESUME_SECTIONS = [
  { key: 'basic', label: '基本信息', max: 120, aliases: ['基本信息', '个人信息', '个人资料', '联系方式', '基础信息'] },
  { key: 'intent', label: '求职意向', max: 100, aliases: ['求职意向', '应聘岗位', '求职目标', '期望职位', '意向岗位'] },
  { key: 'edu', label: '教育经历', max: 120, aliases: ['教育经历', '教育背景', '学历背景', '学历'] },
  { key: 'work', label: '工作经历', max: 420, aliases: ['工作经历', '工作经验', '实习经历', '职业经历', '工作履历'] },
  { key: 'project', label: '项目经历', max: 380, aliases: ['项目经历', '项目经验', '主要项目', '代表项目', '项目实践'] },
  { key: 'skill', label: '技能', max: 120, aliases: ['专业技能', '技能特长', '技能清单', '技术栈', '技能', '技术能力'] },
  { key: 'cert', label: '证书', max: 80, aliases: ['证书', '获奖经历', '荣誉奖项', '资格证书', '奖项荣誉', '获奖情况'] },
];
const DROP_SECTIONS = ['自我评价', '个人总结', '兴趣爱好', '特长爱好', '求职信', '简历模板', '照片', '个人评价'];

const CONTACT_RE = /(1[3-9]\d{9}|[\w.+-]+@[\w-]+\.[\w.-]+|微信|电话|手机号?|邮箱|地址|身份证|出生|性别|民族|年龄|照片|现居)/;
const GENERIC_RE = /^(认真负责|吃苦耐劳|抗压能力强?|性格开朗|沟通能力强|学习能力强|团队合作(精神|能力强)?|有责任心.*|工作认真.*|积极主动.*|乐观向上.*|执行力强.*)$/;

function normalizeHeading(line) {
  return String(line || '')
    .replace(/^#{1,4}\s*/, '')
    .replace(/^[【\[]|[】\]]$/g, '')
    .replace(/^[一二三四五六七八九十\d]+[、.．]\s*/, '')
    .replace(/[：:]\s*$/, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function matchSection(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.length > 30) return null;
  const looksHeading = isHeadingLine(raw) || /^#{1,4}\s/.test(raw) || /^[【\[]/.test(raw);
  if (!looksHeading) return null;
  const key = normalizeHeading(raw);
  if (!key) return null;
  for (const section of RESUME_SECTIONS) {
    if (section.aliases.some((alias) => key === alias || key.startsWith(alias) || key.includes(alias))) {
      return section;
    }
  }
  if (DROP_SECTIONS.some((name) => key.includes(name))) return { key: '__drop__' };
  return null;
}

function stripBullet(line) {
  return String(line || '')
    .replace(/^([•·●▪◦*\-–—]|[（(]\d{1,2}[)）]|\d{1,2}[、)）]|\d{1,2}\.(?!\d))\s*/, '')
    .trim();
}

function splitEntries(lines, maxEntries, maxBullets) {
  const entries = [];
  const seenHeaders = new Set();
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const bullet = isBulletLine(line);
    const text = stripBullet(line);
    if (!text || text.length < 2) continue;
    if (!bullet) {
      const headerLike = /[|｜]/.test(text) || /\d{4}[-./年]/.test(text)
        || /\b(19|20)\d{2}\b/.test(text) || text.length <= 40;
      if (headerLike || !current) {
        if (seenHeaders.has(text.slice(0, 100))) {
          current = entries.find((entry) => entry.header === text.slice(0, 100)) || current;
          continue;
        }
        if (entries.length >= maxEntries) break;
        seenHeaders.add(text.slice(0, 100));
        current = { header: text.slice(0, 100), bullets: [] };
        entries.push(current);
        continue;
      }
    }
    if (!current) {
      if (entries.length >= maxEntries) break;
      current = { header: '', bullets: [] };
      entries.push(current);
    }
    if (current.bullets.length >= maxBullets) continue;
    if (text.length < 4 && !/\d/.test(text)) continue;
    if (GENERIC_RE.test(text)) continue;
    current.bullets.push(text.slice(0, 80));
  }
  return entries;
}

function pickImportantBullets(bullets, limit) {
  // 带数字/技术栈/动作结果的要点优先，保持原有顺序
  const scored = bullets.map((text, index) => {
    let score = 0;
    if (/\d/.test(text)) score += 3;
    if (/[A-Za-z][A-Za-z0-9_+#.-]+/.test(text)) score += 2;
    if (/负责|主导|设计|实现|优化|重构|搭建|提升|降低|支撑|推动|解决/.test(text)) score += 2;
    return { text, index, score };
  });
  return scored
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map((item) => item.text);
}

function cleanBasic(lines) {
  const kept = [];
  for (const raw of lines) {
    const text = stripBullet(raw);
    if (!text || CONTACT_RE.test(text)) continue;
    if (GENERIC_RE.test(text)) continue;
    kept.push(text);
  }
  if (!kept.length) {
    // 没有标准标签时保留第一行（通常是姓名/标题），去掉联系方式
    const first = lines.map(stripBullet).find((line) => line && !CONTACT_RE.test(line));
    if (first) kept.push(first);
  }
  return kept.join('｜').slice(0, 120);
}

function cleanIntent(lines) {
  const kept = lines.map(stripBullet).filter((text) => (
    text && !CONTACT_RE.test(text) && !/有发展空间|平台|氛围|认真负责|抗压|学习能力强|挑战自我/.test(text)
  ));
  return kept.join('；').slice(0, 100);
}

function cleanEdu(lines) {
  const kept = lines.map(stripBullet).filter((text) => text && !CONTACT_RE.test(text));
  return kept.slice(0, 4).join('；').slice(0, 120);
}

function cleanSkill(lines) {
  const seen = new Set();
  const words = [];
  for (const raw of lines) {
    const text = stripBullet(raw);
    if (!text) continue;
    for (const part of text.split(/[、,，;；|｜/]+/)) {
      const word = part.trim();
      if (!word || word.length > 30) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      words.push(word);
    }
  }
  let out = '';
  for (const word of words) {
    const next = out ? `${out}、${word}` : word;
    if (next.length > 120) break;
    out = next;
  }
  return out;
}

function cleanCert(lines) {
  return lines.map(stripBullet).filter((text) => text && !GENERIC_RE.test(text)).slice(0, 3).join('；').slice(0, 80);
}

function truncateAtLine(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const index = cut.lastIndexOf('\n');
  return (index > max * 0.5 ? cut.slice(0, index) : cut).trim();
}

function fallbackBrief(cleanText, max) {
  const lines = cleanText.split('\n').filter((line) => {
    const text = stripBullet(line);
    if (!text) return false;
    if (CONTACT_RE.test(text)) return false;
    if (DROP_SECTIONS.some((name) => text.includes(name))) return false;
    return true;
  });
  let out = '';
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > max) break;
    out = next;
  }
  return out || truncateAtLine(cleanText, max);
}

function buildResumeBrief(rawText) {
  const cleanText = normalizeImportText(rawText).slice(0, MAX_RAW_CHARS);
  if (!cleanText) return { text: '', fallback: false };
  if (cleanText.length < 1200) {
    return { text: truncateAtLine(cleanText, RESUME_BRIEF_MAX), fallback: false };
  }

  const sections = new Map();
  let current = null;
  let recognized = 0;
  for (const line of cleanText.split('\n')) {
    const matched = matchSection(line);
    if (matched) {
      if (matched.key === '__drop__') {
        current = '__drop__';
      } else {
        current = matched.key;
        recognized += 1;
        if (!sections.has(current)) sections.set(current, []);
      }
      continue;
    }
    if (!current || current === '__drop__') continue;
    if (!line.trim()) continue;
    sections.get(current).push(line);
  }

  if (!recognized) {
    return { text: fallbackBrief(cleanText, RESUME_BRIEF_MAX), fallback: true };
  }

  const built = {};
  const uniqueLines = (key) => Array.from(new Set(sections.get(key).map((line) => line.trim()).filter(Boolean)));
  if (sections.has('basic')) built.basic = cleanBasic(uniqueLines('basic'));
  if (sections.has('intent')) built.intent = cleanIntent(uniqueLines('intent'));
  if (sections.has('edu')) built.edu = cleanEdu(uniqueLines('edu'));
  if (sections.has('work')) {
    const entries = splitEntries(uniqueLines('work'), 3, 4);
    built.work = entries.map((entry) => {
      const bullets = pickImportantBullets(entry.bullets, 4);
      return [entry.header, ...bullets.map((text) => `- ${text}`)].filter(Boolean).join('\n');
    }).join('\n');
  }
  if (sections.has('project')) {
    const entries = splitEntries(uniqueLines('project'), 2, 3);
    built.project = entries.map((entry) => {
      const bullets = pickImportantBullets(entry.bullets, 3);
      return [entry.header, ...bullets.map((text) => `- ${text}`)].filter(Boolean).join('\n');
    }).join('\n');
  }
  if (sections.has('skill')) built.skill = cleanSkill(uniqueLines('skill'));
  if (sections.has('cert')) built.cert = cleanCert(uniqueLines('cert'));

  const blocks = [];
  const order = ['basic', 'intent', 'edu', 'work', 'project', 'skill', 'cert'];
  const labels = {};
  for (const section of RESUME_SECTIONS) labels[section.key] = section.label;
  for (const key of order) {
    const value = built[key];
    if (!value) continue;
    if (key === 'work' || key === 'project') {
      blocks.push({ key, text: `【${labels[key]}】\n${value}`, editable: true });
    } else {
      blocks.push({ key, text: `【${labels[key]}】${value}`, editable: false });
    }
  }
  if (!blocks.length) {
    return { text: fallbackBrief(cleanText, RESUME_BRIEF_MAX), fallback: true };
  }

  // 合计超预算时从最长的正文块（工作/项目）逐行收缩，优先保留技能/证书等短块
  const total = () => blocks.reduce((sum, block) => sum + block.text.length + 1, 0);
  let guard = 0;
  while (total() > RESUME_BRIEF_MAX && guard < 200) {
    guard += 1;
    const editable = blocks.filter((block) => block.editable && block.text.includes('\n'));
    if (!editable.length) break;
    const longest = editable.reduce((a, b) => (a.text.length >= b.text.length ? a : b));
    const lines = longest.text.split('\n');
    if (lines.length <= 2) break;
    lines.pop();
    longest.text = lines.join('\n');
  }
  let out = blocks.map((block) => block.text).join('\n');
  if (out.length > RESUME_BRIEF_MAX) out = truncateAtLine(out, RESUME_BRIEF_MAX);
  return { text: out, fallback: false };
}

const SYLLABUS_DETAIL_SKIP = /^(例|例题|解析|答案|参考|习题|真题|详解|补充说明|【例|【解析|【答案)/;

function isSyllabusStructure(line) {
  const text = String(line || '').trim();
  if (!text) return false;
  if (/^#{1,4}\s/.test(text)) return true;
  if (/^(第[一二三四五六七八九十\d]+[章节讲部分篇]|[一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+\.\d+|\d+[、.．]\s*\S)/.test(text)) return true;
  return text.length <= 20 && !/[，。！？；：,.!?;:]/.test(text);
}

function buildSyllabusBrief(rawText) {
  const cleanText = normalizeImportText(rawText).slice(0, MAX_RAW_CHARS);
  if (!cleanText) return { text: '', fallback: false };
  const lines = cleanText.split('\n').map((line) => line.trim()).filter(Boolean);
  let hasStructure = false;
  for (const line of lines) {
    if (isSyllabusStructure(line)) { hasStructure = true; break; }
  }
  if (!hasStructure) {
    return { text: truncateAtLine(cleanText, SYLLABUS_BRIEF_MAX), fallback: true };
  }

  const out = [];
  const seen = new Set();
  let detailsInChapter = 0;
  const push = (line) => {
    const text = line.length > 48 ? `${line.slice(0, 46)}…` : line;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    const next = out.concat(text).join('\n');
    if (next.length > SYLLABUS_BRIEF_MAX - 4) return;
    seen.add(key);
    out.push(text);
  };
  for (const line of lines) {
    const plain = line.replace(/^#{1,4}\s*/, '').replace(/^[•·●▪◦*\-–—]\s*/, '').trim();
    if (!plain) continue;
    if (isSyllabusStructure(line)) {
      detailsInChapter = 0;
      push(plain);
      continue;
    }
    if (SYLLABUS_DETAIL_SKIP.test(plain)) continue;
    if (plain.length > 100) continue;
    if (detailsInChapter >= 2) continue;
    if (plain.length <= 40) {
      push(plain);
      detailsInChapter += 1;
    }
  }
  const text = `【考纲】\n${out.join('\n')}`.trim();
  return { text: truncateAtLine(text, SYLLABUS_BRIEF_MAX), fallback: false };
}

/* ---------- 按题检索片段 ---------- */

const chunkCache = new Map();
const CHUNK_CACHE_MAX = 10;

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function splitLongLine(line, max) {
  const text = line.trim();
  if (text.length <= max) return [text];
  const parts = text.split(/(?<=[。；！？!?])/).map((part) => part.trim()).filter(Boolean);
  const out = [];
  let cur = '';
  for (const part of parts) {
    if ((cur + part).length > max && cur) {
      out.push(cur);
      cur = '';
    }
    if (part.length > max) {
      for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
    } else {
      cur += part;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function buildChunks(cleanText, source) {
  const chunks = [];
  let section = source === 'resume' ? '简历' : '考纲';
  let dropped = false;
  let buffer = '';
  const flush = () => {
    const text = buffer.trim();
    buffer = '';
    if (text.length >= 20 && !dropped) chunks.push({ text: text.slice(0, 160), source, section });
  };
  for (const raw of String(cleanText || '').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (source === 'resume') {
      const matched = matchSection(line);
      if (matched) {
        flush();
        if (matched.key === '__drop__') { dropped = true; continue; }
        dropped = false;
        const sectionDef = RESUME_SECTIONS.find((item) => item.key === matched.key);
        section = sectionDef ? sectionDef.label : section;
        continue;
      }
    } else if (isSyllabusStructure(line) && line.length <= 30) {
      flush();
      section = line.replace(/^#{1,4}\s*/, '').replace(/[：:]\s*$/, '').slice(0, 20);
      continue;
    }
    if (dropped) continue;
    const plain = stripBullet(line);
    if (!plain) continue;
    if (SYLLABUS_DETAIL_SKIP.test(plain) && source === 'syllabus') continue;
    for (const part of splitLongLine(plain, 160)) {
      if ((buffer + part).length > 160 && buffer) flush();
      buffer += (buffer ? ' ' : '') + part;
      if (buffer.length >= 60) flush();
    }
  }
  flush();
  return chunks;
}

function chunksForProfile(profile) {
  const resume = String((profile && profile.resume) || '');
  const syllabus = String((profile && profile.syllabus) || '');
  const key = hashText(`${resume}\n---\n${syllabus}`);
  if (chunkCache.has(key)) return chunkCache.get(key);
  const chunks = [...buildChunks(resume, 'resume'), ...buildChunks(syllabus, 'syllabus')].slice(0, 2000);
  chunkCache.set(key, chunks);
  if (chunkCache.size > CHUNK_CACHE_MAX) {
    const oldest = chunkCache.keys().next().value;
    chunkCache.delete(oldest);
  }
  return chunks;
}

const TOKEN_STOP = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'for', 'on', 'with', 'that', 'this', 'it',
  '怎么', '什么', '为什么', '我们', '你们', '可以', '一下', '这个', '那个', '然后', '就是', '请问', '一下', '如何', '怎样',
  '介绍', '说说', '讲讲', '谈谈', '一下', '你的', '我的', '一个', '这个', '那个', '是否', '有没有', '哪些', '怎么', '怎么样',
]);

function questionTokens(question) {
  const text = String(question || '');
  const tech = new Set();
  const words = text.match(/[A-Za-z][A-Za-z0-9_+#.-]{1,}/g) || [];
  for (const word of words) {
    const lower = word.toLowerCase();
    if (lower.length >= 2 && !TOKEN_STOP.has(lower)) tech.add(lower);
  }
  const bigrams = new Set();
  const runs = text.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!TOKEN_STOP.has(gram)) bigrams.add(gram);
    }
  }
  return { tech, bigrams };
}

let lastSnippetSection = '';

/* 从原文里挑出与当前问题最相关的片段（最多 500 字）。无命中返回空串。 */
function retrieveSnippets(profile, question, options) {
  const opts = options || {};
  const tokens = questionTokens(question);
  if (!tokens.tech.size && tokens.bigrams.size < 2) {
    return { text: '', count: 0, chars: 0, section: '' };
  }
  const chunks = chunksForProfile(profile || {});
  if (!chunks.length) return { text: '', count: 0, chars: 0, section: '' };
  const prevSection = opts.lastSection !== undefined ? opts.lastSection : lastSnippetSection;
  const scored = [];
  for (const chunk of chunks) {
    const lower = chunk.text.toLowerCase();
    let score = 0;
    for (const word of tokens.tech) {
      if (lower.includes(word)) score += 2;
    }
    for (const gram of tokens.bigrams) {
      if (chunk.text.includes(gram)) score += 1;
    }
    if (score < 2) continue;
    if (prevSection && chunk.section === prevSection) score += 0.5;
    scored.push({ chunk, score });
  }
  if (!scored.length) return { text: '', count: 0, chars: 0, section: '' };
  scored.sort((a, b) => b.score - a.score);

  const picked = [];
  const header = '【与本题相关的简历/考纲片段】';
  let used = header.length;
  let topSection = '';
  for (const item of scored) {
    const label = item.chunk.source === 'resume' ? `[简历·${item.chunk.section}]` : `[考纲·${item.chunk.section}]`;
    const line = `${label} ${item.chunk.text}`;
    if (picked.some((existing) => existing.includes(item.chunk.text) || item.chunk.text.includes(existing))) continue;
    if (used + 1 + line.length > SNIPPET_BUDGET) continue;
    if (!topSection) topSection = item.chunk.section;
    picked.push(line);
    used += 1 + line.length;
    if (picked.length >= 4) break;
  }
  if (!picked.length) return { text: '', count: 0, chars: 0, section: '' };
  if (!opts.lastSection) lastSnippetSection = topSection;
  const text = `${header}\n${picked.join('\n')}`;
  return { text, count: picked.length, chars: text.length, section: topSection };
}

/* ---------- 组合：清洗 + 规则摘要 + hash 缓存 ---------- */

function prepareProfile(input) {
  const src = input || {};
  const job = String(src.job || '').trim().slice(0, MAX_RAW_CHARS);
  const resume = normalizeImportText(src.resume || '').slice(0, MAX_RAW_CHARS);
  const syllabus = normalizeImportText(src.syllabus || '').slice(0, MAX_RAW_CHARS);
  const oldMeta = src.meta && typeof src.meta === 'object' ? src.meta : {};
  const resumeHash = hashText(resume);
  const syllabusHash = hashText(syllabus);

  let resumeBrief = String(src.resume_brief || '');
  let resumeFallback = Boolean(oldMeta.resume_fallback);
  const reuseResume = Boolean(resumeBrief)
    && oldMeta.resume_raw_hash === resumeHash
    && (!oldMeta.resume_brief_hash || oldMeta.resume_brief_hash === hashText(resumeBrief));
  if (!reuseResume) {
    const built = buildResumeBrief(resume);
    resumeBrief = built.text;
    resumeFallback = built.fallback;
  }

  let syllabusBrief = String(src.syllabus_brief || '');
  let syllabusFallback = Boolean(oldMeta.syllabus_fallback);
  const reuseSyllabus = Boolean(syllabusBrief)
    && oldMeta.syllabus_raw_hash === syllabusHash
    && (!oldMeta.syllabus_brief_hash || oldMeta.syllabus_brief_hash === hashText(syllabusBrief));
  if (!reuseSyllabus) {
    const built = buildSyllabusBrief(syllabus);
    syllabusBrief = built.text;
    syllabusFallback = built.fallback;
  }

  const briefMethod = reuseResume && reuseSyllabus && oldMeta.brief_method
    ? oldMeta.brief_method
    : 'rules';
  const meta = {
    resume_raw_hash: resumeHash,
    syllabus_raw_hash: syllabusHash,
    resume_brief_hash: hashText(resumeBrief),
    syllabus_brief_hash: hashText(syllabusBrief),
    brief_method: briefMethod,
    brief_at: Math.floor(Date.now() / 1000),
    raw_chars: { resume: resume.length, syllabus: syllabus.length },
    brief_chars: { resume: resumeBrief.length, syllabus: syllabusBrief.length },
    resume_fallback: resumeFallback,
    syllabus_fallback: syllabusFallback,
  };
  return { job, resume, syllabus, resume_brief: resumeBrief, syllabus_brief: syllabusBrief, meta };
}

module.exports = {
  MAX_RAW_CHARS,
  RESUME_BRIEF_MAX,
  SYLLABUS_BRIEF_MAX,
  SNIPPET_BUDGET,
  normalizeImportText,
  buildResumeBrief,
  buildSyllabusBrief,
  retrieveSnippets,
  prepareProfile,
  hashText,
  questionTokens,
  // 测试辅助
  _resetSnippetState: () => { lastSnippetSection = ''; chunkCache.clear(); },
};
