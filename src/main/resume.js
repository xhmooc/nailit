/* 简历 / 大纲解析：把 txt / md / docx / pdf 读成纯文本，填入「个人资料」。
 *
 * docx 用内置 zlib 解 zip；pdf 交给 pdfjs-dist 解析字体编码与 ToUnicode 映射，
 * 才能正确读出中文 PDF 的文字层。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const profileOpt = require('./profile-opt');

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv']);
const MAX_SIZE = 20 * 1024 * 1024;
const MAX_CHARS = 20000;

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (m, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (m, code) => String.fromCodePoint(parseInt(code, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function normalizeText(text) {
  return text
    .replace(/\uFEFF/g, '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------- docx ---------- */

function findEocd(buffer) {
  const floor = Math.max(0, buffer.length - 0x10000 - 22);
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readZipEntries(buffer) {
  const eocd = findEocd(buffer);
  if (eocd < 0) throw new Error('文件不是有效的 Word 文档');

  const total = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();

  for (let i = 0; i < total; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const compression = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.slice(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.set(name, { compression, compressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function readZipFile(buffer, entry) {
  const offset = entry.localOffset;
  if (buffer.readUInt32LE(offset) !== 0x04034b50) throw new Error('Word 文档结构损坏');
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  const data = buffer.slice(start, start + entry.compressedSize);
  if (entry.compression === 0) return data;
  if (entry.compression === 8) return zlib.inflateRawSync(data);
  throw new Error('不支持的 Word 压缩格式');
}

function xmlToText(xml) {
  const raw = xml
    .replace(/<w:tab\s*\/?>/g, '\t')
    .replace(/<w:br\s*\/?>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeEntities(raw).replace(/\u00a0/g, ' '));
}

function parseDocx(buffer) {
  const entries = readZipEntries(buffer);
  const entry = entries.get('word/document.xml');
  if (!entry) throw new Error('这份 Word 文档里没有正文');
  return xmlToText(readZipFile(buffer, entry).toString('utf8'));
}

/* ---------- pdf ---------- */

let pdfjsLib = null;

function loadPdfjs() {
  if (!pdfjsLib) {
    // pdfjs 只在真正解析 PDF 时加载，避免拖慢应用启动；
    // 这里只提取文字、不渲染页面，加载时关于可选依赖 canvas 的告警直接忽略。
    const log = console.log;
    const warn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
      pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
    } finally {
      console.log = log;
      console.warn = warn;
    }
  }
  return pdfjsLib;
}

function pdfItemsToText(items) {
  let out = '';
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    out += item.str;
    if (item.hasEOL) out += '\n';
  }
  return out;
}

function looksReadable(text) {
  const chars = text.replace(/\s/g, '');
  if (chars.length < 20) return false;
  const good = (chars.match(/[\u4e00-\u9fa5a-zA-Z0-9.,;:!?()（）【】、，。；：""''\-+/@#%&*=]/g) || []).length;
  return good / chars.length >= 0.55;
}

async function extractPdfText(buffer) {
  const pdfjs = loadPdfjs();
  const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: path.join(root, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(root, 'standard_fonts') + path.sep,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    if (err && err.name === 'PasswordException') {
      throw new Error('这份 PDF 设置了密码，请先取消密码保护后再上传');
    }
    throw new Error('这份 PDF 无法打开（文件可能损坏），请换一份文件或直接粘贴文字');
  }

  try {
    const parts = [];
    let total = 0;
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      const text = normalizeText(pdfItemsToText(content.items));
      if (text) {
        parts.push(text);
        total += text.length;
      }
      if (total >= MAX_CHARS) break;
    }
    return parts.join('\n');
  } finally {
    await doc.destroy().catch(() => {});
  }
}

async function parsePdf(buffer) {
  const text = normalizeText(await extractPdfText(buffer));
  if (!looksReadable(text)) {
    const err = new Error('这份 PDF 没有可提取的文字层（可能是扫描件），需要本地 OCR 识别。');
    err.code = 'PDF_NEEDS_OCR';
    throw err;
  }
  return text;
}

function finalizeText(text) {
  const clean = profileOpt.normalizeImportText(text);
  if (clean.length < 20) throw new Error('没有从文件里读取出有效文字，请换一份文件或直接粘贴');
  return clean.slice(0, MAX_CHARS);
}

/* ---------- 入口 ---------- */

async function parseFile(file) {
  const stat = await fs.promises.stat(file);
  if (stat.size > MAX_SIZE) throw new Error('文件超过 20 MB，请换一份更小的简历');

  const buffer = await fs.promises.readFile(file);
  const ext = path.extname(file).toLowerCase();
  let text;

  if (TEXT_EXT.has(ext)) {
    text = buffer.toString('utf8');
  } else if (ext === '.docx') {
    text = parseDocx(buffer);
  } else if (ext === '.pdf') {
    text = await parsePdf(buffer);
  } else if (ext === '.doc') {
    throw new Error('旧版 .doc 暂不支持，请另存为 .docx 或 .pdf 后再上传');
  } else {
    throw new Error(`不支持的文件类型：${ext || '未知'}，请上传 txt / md / docx / pdf`);
  }

  return finalizeText(text);
}

module.exports = { parseFile, finalizeText, MAX_CHARS };
