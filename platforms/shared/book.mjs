/**
 * 平台无关的「本地书稿解析」模块 —— 番茄 / 起点 / 七猫共用。
 *
 * 这里只处理本地文件：目录/卷/章节扫描、md/txt/docx 读取、md→HTML、docx 生成。
 * 不包含任何平台 API、Cookie、网络请求；平台适配层（platforms/<平台>.mjs）只负责远端交互，
 * 上传/下载前统一调用本模块的 listBookChapters / readVolumeMd / localVolumesOf。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { AppError } from "./errors.mjs";

const AUX_SUFFIXES = ["-大纲", "-场景", "-人物", "-人物关系", "-信息", "-摘要"];
// 不是正文的文档：卷.md 这类配置文件 + 带辅助后缀的笔记（大纲/场景/人物…），平铺与浏览都要排除
const AUX_DOC_NAMES = /^(卷|目录|简介|封面|书名|故事状态)$/i;
const isAuxDoc = (name) => {
  const base = name.replace(/\.(md|txt|docx|doc)$/i, "");
  return AUX_DOC_NAMES.test(base) || AUX_SUFFIXES.some((s) => base.endsWith(s));
};
const CHAPTER_DIR_RE = /^第(\d+)章-(.+)$/;
// 正文文件：md/txt 直读；.docx 自己解 zip 读（见 readNovelText）；旧版 .doc 只报错不静默跳过
const FLAT_FILE_RE = /\.(md|txt|docx)$/i;
const NOVEL_FILE_RE = /\.(md|txt|docx)$/i;
const DOC_LEGACY_RE = /\.doc$/i;
const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 两: 2 };
const CN_NUM_RE = /^([0-9]+|[零一二三四五六七八九十百两]+)$/;
// 「第N章/第N回」前缀 + 剩余标题
const DI_TITLE_RE = /^第\s*([0-9零一二三四五六七八九十百两]+)\s*[章回]\s*[·:：\-—.、\s　]*(.*)$/;
// 「N章/N节/N回 标题」不带「第」字的写法（01卷-03章-标题 这种平铺命名很常见）
const CHAPTER_BARE_RE = /^([0-9]{1,4}|[零一二三四五六七八九十百两]+)\s*[章节回]\s*[·:：\-—.、\s　]*(.*)$/;
// 「N」或「N-标题 / N.标题 / N 标题」开头带阿拉伯数字
const NUM_TITLE_RE = /^([0-9]{1,4})\s*[.:：、\-—\s　]*(.*)$/;

function cnToNum(s) {
  if (/^\d+$/.test(s)) return Number(s);
  if (!/^[零一二三四五六七八九十百两]+$/.test(s)) return NaN;
  let total = 0;
  let num = 0;
  for (const ch of s) {
    if (ch === "十") { total += (num || 1) * 10; num = 0; }
    else if (ch === "百") { total += (num || 1) * 100; num = 0; }
    else if (CN_DIGITS[ch] !== undefined) num = CN_DIGITS[ch];
    else return NaN;
  }
  return total + (num || 0);
}

function stripChapterPrefix(title) {
  return String(title || "")
    .replace(DI_TITLE_RE, (_, _n, rest) => rest)
    .replace(CHAPTER_BARE_RE, (_, _n, rest) => rest)
    .trim();
}

// 从卷名里提取卷号（排序用）：「第一卷」「第2卷」「2卷」「Vol.2」「卷三」→ 数字；解析不出 → null。
// 中文卷名按 localeCompare("zh") 是拼音序（二 er < 三 sān < 十 shí < 一 yī），「第一卷」会排到最后，
// 所以卷排序必须先走这里拿数字，localeCompare 只做最后兜底。
function volNumOf(name) {
  const s = String(name ?? "");
  let m = s.match(/第\s*([0-9]{1,3}|[零一二三四五六七八九十百两]{1,4})\s*卷/)
    || s.match(/^([0-9]{1,3}|[零一二三四五六七八九十百两]{1,4})\s*卷/)
    || s.match(/^卷\s*([0-9]{1,3}|[零一二三四五六七八九十百两]{1,4})/)
    || s.match(/^vol\.?\s*([0-9]{1,3})/i);
  if (!m) return null;
  const n = cnToNum(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// 章节标题的「去序号」形态（第N章/N节 前缀都剥掉 + 去空白）：
// 本地与番茄章节对齐用 —— 卷模式下发布标题会按全书连续编号，去掉序号后仍能对上番茄上已有的旧标题
const CHAPTER_NUM_PREFIX_RE = /^第?\s*[0-9零一二三四五六七八九十百两]+\s*[章节回]\s*[·:：\-—.、\s　]*/;
const chapterCore = (t) => String(t ?? "").replace(CHAPTER_NUM_PREFIX_RE, "").replace(/\s+/g, "");

function firstMeaningfulLine(text) {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().replace(/^#+\s*/, "").replace(/^\*+\s*/, "").trim();
    if (t) return t;
  }
  return "";
}

// ---------- 正文文件读取：md/txt 直读，.docx 自解（零依赖：手解 zip + zlib） ----------
function zipEntries(buf) {
  // 从「中央目录结尾记录」(EOCD) 倒查，再按中央目录项拿到每个文件在 zip 里的位置
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 zip/docx 文件");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const entry = {
      method: buf.readUInt16LE(off + 10),
      compSize: buf.readUInt32LE(off + 20),
      localOff: buf.readUInt32LE(off + 42),
      name: buf.toString("utf8", off + 46, off + 46 + buf.readUInt16LE(off + 28)),
    };
    out.push(entry);
    off += 46 + buf.readUInt16LE(off + 28) + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
  }
  return out;
}

function zipExtract(buf, entry) {
  const lh = entry.localOff;
  if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error(`zip 局部头损坏：${entry.name}`);
  const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
  const data = buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return zlib.inflateRawSync(data);
  throw new Error(`zip 压缩方式 ${entry.method} 不支持：${entry.name}`);
}

const XML_ENTS = { "&lt;": "<", "&gt;": ">", "&quot": '"', "&apos": "'", "&nbsp": " ", "&amp;": "&" };
const decodeXml = (s) =>
  s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(lt|gt|quot|apos|amp);?/g, (m) => XML_ENTS[m] ?? m);

// docx 的 document.xml → 纯文本：段落之间空行分隔（番茄按空行分段），段内换行保留
function docxToText(xml) {
  const bodyStart = xml.indexOf("<w:body");
  const bodyEnd = xml.indexOf("</w:body>");
  let s = bodyStart >= 0 ? xml.slice(xml.indexOf(">", bodyStart) + 1, bodyEnd > 0 ? bodyEnd : xml.length) : xml;
  s = s
    .replace(/<w:tab[^>]*\/>/g, " ")
    .replace(/<w:(br|cr)[^>]*\/>/g, "\n")
    .replace(/<\/w:p\s*>/g, "\n\n") // 段落边界 → 空行（mdToHtml 按空行分段）
    .replace(/<[^>]+>/g, ""); // 其余标签一律去掉（正文都在 <w:t> 里，内容里的 < > 是实体不会误伤）
  return decodeXml(s)
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function readDocxText(file) {
  const buf = fs.readFileSync(file);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0xe011cfd0) {
    throw new AppError(-1, `${path.basename(file)} 是加密的 .docx，读不了；请在 Word 里取消密码后另存`);
  }
  const entries = zipEntries(buf);
  const main = entries.find((e) => e.name === "word/document.xml");
  if (!main) throw new AppError(-1, `${path.basename(file)} 里没有 word/document.xml（不是有效的 .docx）`);
  return docxToText(zipExtract(buf, main).toString("utf8"));
}

// 文本编码自动识别：BOM 优先（UTF-8 / UTF-16LE / UTF-16BE）→ 严格 UTF-8 → GB18030（兼容 GBK/GB2312/ANSI）。
// 中文小说 .txt 很多是 Windows 记事本存的 ANSI（GBK），直接按 UTF-8 读会变成一串「�」。
function decodeTextBuffer(buf) {
  if (!buf || !buf.length) return "";
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8"); // UTF-8 BOM
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le"); // UTF-16LE BOM
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE：Node 没有现成编码名，交换字节后按 LE 解
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch { /* 不是合法 UTF-8 → 继续试 GBK */ }
  try {
    const text = new TextDecoder("gb18030", { fatal: true }).decode(buf);
    warnLoad("检测到非 UTF-8 文本（GBK/ANSI 编码），已自动转换读取");
    return text;
  } catch { /* 环境不支持 gb18030 或字节不是合法 GBK → 兜底按 UTF-8（可能带替换符） */ }
  return buf.toString("utf8");
}

// 读正文（md/txt/docx）；旧版 .doc 明确报错（OLE 二进制解析成本高，让用户另存为 .docx）
function readNovelText(file) {
  if (DOC_LEGACY_RE.test(file))
    throw new AppError(-1, `${path.basename(file)} 是旧版 .doc 格式，读不了：请在 Word 里「另存为 → .docx」`);
  if (/\.docx$/i.test(file)) {
    try {
      return readDocxText(file);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError(-1, `读取 .docx 失败：${path.basename(file)}（${e.message}）`);
    }
  }
  return decodeTextBuffer(fs.readFileSync(file)).replace(/^﻿/, "");
}

// 加载过程中的提醒（旧版 .doc、被跳过的内容等），随 /api/book-chapters 一起回给界面
let loadWarnings = [];
const warnLoad = (m) => { if (!loadWarnings.includes(m)) loadWarnings.push(m); };

const getWarnings = () => loadWarnings;

// 平铺文件名里的「卷」前缀（兼容多种命名，全部可选；解析后卷名仍可被 卷.md 的声明覆盖）
const VOL_NUM = "[0-9]{1,4}|[零一二三四五六七八九十百两]+";
const VOL_SEPS = "[\\s\\-_—.、，·＋+]*";
// 「卷」后面不能直接跟汉字数字/常用字，否则「一卷」会吞掉「第二卷…」、
// 「卷王的诞生」会被当成卷 —— 序号后面必须紧跟分隔符或结束才认
const NOT_CN = "(?![零一二三四五六七八九十百两])";
const NOT_HAN = "(?![零一二三四五六七八九十百两王宗哥儿子女风草叶)])";
const VOL_PATTERNS = [
  new RegExp(`^第\\s*(${VOL_NUM})\\s*卷${NOT_CN}${VOL_SEPS}([\\s\\S]*)$`), // 第1卷- / 第一卷：
  new RegExp(`^卷\\s*(${VOL_NUM})${VOL_SEPS}([\\s\\S]*)$`), // 卷1- / 卷一
  new RegExp(`^([0-9]{1,4})\\s*卷${NOT_HAN}${VOL_SEPS}([\\s\\S]*)$`), // 01卷- / 1卷 第一章（仅阿拉伯数字，避免「一卷」）
  new RegExp(`^[Vv][Oo][Ll]\\.?\\s*[\\s\\-_—.、，·＋+]*([0-9]{1,4})[\\s\\-_—.、，·＋+]*([\\s\\S]*)$`), // Vol.1- / VOL 1_ / Vol.2第一章
  new RegExp(`^[Vv]\\.?\\s*([0-9]{1,4})[\\s\\-_—.、，·＋+]+([\\s\\S]*)$`), // V1- / v2_（V 后必须跟序号+分隔符，避免误伤标题）
];
// 「卷号-章号」纯数字两段（如 01-03-标题）：两段都算序号，第一段当卷、第二段当章
// 卷号限 1~2 位，避免把「2020-03」这类日期/编号文件名误判成卷
const VOL_NUM_PAIR_RE = /^([0-9]{1,2})\s*[\-_—.、，·\s]+([0-9]{1,4})(?=[\s\-_—.、，·]|$)([\s\S]*)$/;
const VOL_SEPS_RE = /^[\s\-_—.、，·＋+]/; // 卷标记与后面内容之间的分隔符（单个字符判断用）
const VOL_SEPS_RE_G = /^[\s\-_—.、，·＋+]+/g;
// 书根/书稿下常见但不是卷的目录（平铺模式找卷子目录时跳过）
const AUX_DIR_NAMES = ["案头资料", "文档", "笔记", "素材", "设定", "大纲", "归档", "引言", "导出", "备份"];

// 平铺模式：目录下直接放章节文件（md/txt/docx），一文件一章；可带卷前缀（01卷-03章-标题 等）
// 卷来源（都兼容，优先级从高到低）：① 文件名里的卷标记 ② 卷.md 声明的卷名作前缀 ③ 文件名「卷号-章号」两段数字 ④ 卷子目录
function listFlatChapters(bookDir) {
  const entryFiles = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && FLAT_FILE_RE.test(e.name) && !e.name.startsWith(".") && !isAuxDoc(e.name))
        .map((e) => e.name);
    } catch {
      return [];
    }
  };
  const warnLegacyDocs = (dir) => {
    try {
      const legacy = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && DOC_LEGACY_RE.test(e.name))
        .map((e) => e.name);
      if (legacy.length)
        warnLoad(`${dir} 里有 ${legacy.length} 个旧版 .doc（${legacy.slice(0, 3).join("、")}${legacy.length > 3 ? "…" : ""}），读不了：请在 Word 里另存为 .docx`);
    } catch { /* ignore */ }
  };
  warnLegacyDocs(bookDir);
  const files = entryFiles(bookDir).map((n) => ({ file: n, dirVol: null }));
  // 顶层没有章节文件时，把子目录当卷（卷名 = 目录名），目录里放平铺章节
  if (!files.length) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(bookDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    } catch { /* ignore */ }
    for (const d of dirs) {
      if (AUX_DIR_NAMES.some((x) => d.name === x || d.name.startsWith(x))) continue;
      const innerDir = path.join(bookDir, d.name);
      // 里面是「第NN章-*」章节目录 → 属于嵌套结构，交给上面的嵌套扫描，平铺不重复收
      try {
        if (fs.readdirSync(innerDir, { withFileTypes: true }).some((e) => e.isDirectory() && CHAPTER_DIR_RE.test(e.name))) continue;
      } catch { /* ignore */ }
      const inner = entryFiles(innerDir);
      warnLegacyDocs(innerDir);
      if (!inner.length) continue;
      for (const n of inner) files.push({ file: n, dirVol: d.name });
    }
  }
  if (!files.length) return [];
  // 卷.md（书根或上一级）声明的卷：名称/顺序用来给「第N卷」取名与排序
  const mdVolumes = readVolumeMd(bookDir).volumes;
  const declaredByOrder = new Map(mdVolumes.map((v) => [v.order, v.name]));
  const declaredByName = new Map(mdVolumes.map((v) => [v.name, v]));
  const declaredNames = [...declaredByName.keys()].sort((a, b) => b.length - a.length);
  files.sort((a, b) => (a.dirVol ?? "").localeCompare(b.dirVol ?? "", "zh") || a.file.localeCompare(b.file, "zh", { numeric: true, sensitivity: "base" })); // 自然序：2 < 10
  const out = [];
  const lastNumByVol = new Map(); // 各卷独立续号（卷内章号从 1 起算）
  for (const { file: name, dirVol } of files) {
    const base0 = name.replace(FLAT_FILE_RE, "");
    let volNum = null; // 文件名里解析出的卷号
    let volName = dirVol; // 卷名（卷.md 声明的名字优先）
    let base = base0;
    // ① 卷标记
    for (const re of VOL_PATTERNS) {
      const m = base.match(re);
      if (!m) continue;
      const n = cnToNum(m[1]);
      if (Number.isNaN(n)) continue;
      volNum = n;
      base = m[2].trim();
      break;
    }
    // ② 卷.md 里的卷名直接作前缀（新生-第3章 xxx / 新生/第3章 xxx）
    if (volNum === null && !volName) {
      const hit = declaredNames.find((n2) => base === n2 || (base.startsWith(n2) && VOL_SEPS_RE.test(base[n2.length])));
      if (hit) {
        volName = hit;
        volNum = mdVolumes.find((v) => v.name === hit)?.order ?? null;
        base = base.slice(hit.length).replace(VOL_SEPS_RE_G, "");
      }
    }
    // ③ 「卷号-章号」两段数字（01-03-标题）
    let num = null;
    let title = null;
    if (volNum === null && !volName) {
      const pair = base.match(VOL_NUM_PAIR_RE);
      if (pair) {
        volNum = Number(pair[1]);
        base = pair[3].replace(VOL_SEPS_RE_G, "").trim(); // 去掉卷号-章号后面的分隔符
        title = null;
        num = Number(pair[2]); // 先把第二段当章号（卷-章 已定），后面文件名解析若能给出标题就用它
      }
    }
    let m = base.match(DI_TITLE_RE) || base.match(CHAPTER_BARE_RE) || base.match(NUM_TITLE_RE);
    if (m) {
      const n = cnToNum(m[1]);
      if (!Number.isNaN(n)) { num = n; title = m[2].trim(); }
    }
    let content = readNovelText(path.join(bookDir, name));
    // 正文里有章节标题行（开头「第一章 初入江湖」等）→ 用它代替文件名给的标题，
    // 并把标题行从正文去掉、只保留正文（2026-12 用户要求；单文档拆章同此规则）
    const ct = splitLeadingChapterTitle(content);
    if (ct) {
      if (ct.title) title = ct.title;
      if (num === null && ct.num !== null) num = ct.num;
      content = ct.content;
    } else {
      content = content.replace(/^#\s.*\n/, ""); // 去首部 H1（不是章节标题时，沿用老行为）
    }
    content = content.replace(/^\n+|\n+$/g, "");
    // 文件名给不全序号/标题 → 看正文首行（如「第一章 初入江湖」）
    if (num === null || !title) {
      const cm = firstMeaningfulLine(content).match(DI_TITLE_RE);
      if (cm) {
        const n = cnToNum(cm[1]);
        if (!Number.isNaN(n)) {
          if (num === null) num = n;
          if (!title) title = cm[2].trim();
        }
      }
    }
    const key = volName ?? (volNum !== null ? `#${volNum}` : "");
    const numFromName = num !== null;
    if (num === null) num = (lastNumByVol.get(key) ?? 0) + 1; // 纯标题文件名：按排序位置在该卷内续号
    // 剥掉标题自带的「第N章」前缀，避免发布标题重复章节号
    title = stripChapterPrefix(title);
    // 文件名没给出标题 → 去掉序号/章节号后剩下的那段就是章节名（两段数字命名常见）
    if (!title) {
      const rest = stripChapterPrefix(base);
      if (rest && rest !== String(num)) title = rest;
    }
    // 完全没有序号（纯标题文件名）时，文件名本身就是章节名
    if (!title && !numFromName) title = base.trim();
    lastNumByVol.set(key, num);
    // 卷名：卷.md 声明的名字 > 目录名/文件名里的卷名 > 「第N卷」
    const finalVol = volName ?? (volNum !== null ? (declaredByOrder.get(volNum) ?? `第${volNum}卷`) : null);
    out.push({
      num,
      title,
      vol: finalVol,
      volNum,
      file: dirVol ? `${dirVol}/${name}` : name,
      wordCount: content.replace(/\s/g, "").length,
      content,
    });
  }
  // 有卷：按「卷的顺序（卷.md 顺序 → 卷号数字 → 拼音兜底）→ 卷内章号」排；无卷：仍按章节序号排（原行为）
  // 注意：未声明的卷不能按「出现顺序」认领 rank——files 初始排序是 localeCompare("zh") 拼音序，
  // 「第一卷/第二卷/第十卷」会排成 二<三<十<一，导致卷顺序错乱（上传顺序=阅读顺序，错了就全乱）。
  const volOrder = new Map();
  if (out.some((c) => c.vol)) {
    mdVolumes.forEach((v, i) => volOrder.set(v.name, i + 1));
    let extra = mdVolumes.length;
    const undeclared = [...new Set(out.map((c) => c.vol).filter((v) => v && !volOrder.has(v)))];
    undeclared.sort(
      (a, b) =>
        (volNumOf(a) ?? Infinity) - (volNumOf(b) ?? Infinity) ||
        a.localeCompare(b, "zh", { numeric: true, sensitivity: "base" })
    );
    for (const v of undeclared) volOrder.set(v, ++extra);
    out.sort(
      (a, b) =>
        (a.vol ? 1 : 0) - (b.vol ? 1 : 0) ||
        (volOrder.get(a.vol) ?? 0) - (volOrder.get(b.vol) ?? 0) ||
        a.num - b.num
    );
  } else {
    // 按解析出的章节序号排序（稳定：同号文件保持文件名自然序）。
    // 否则「第N章/第N回」命名或序号在正文里的文件会按文件名落在中文区，顺序错乱
    out.sort((a, b) => a.num - b.num);
  }
  // 番茄的 chapter_index 是全书连续的（卷只是分组），所以有卷时发布标题按全书顺序连续编号，
  // 否则两个卷都有「第1章」会在番茄端看起来乱序；无卷时保持文件里的序号不变
  const renumber = volOrder.size > 0;
  return out.map((c, i) => ({
    index: i + 1,
    ...c,
    publishNum: renumber ? i + 1 : c.num,
    publishTitle: c.title
      ? `第${renumber ? i + 1 : c.num}章 ${c.title}`
      : `第${renumber ? i + 1 : c.num}章`,
  }));
}

// ---------- 本地卷（卷.md）规则：与写书计划里「小说 → 卷 → 章节」的约定对齐 ----------
// 真实书里 卷.md 有两种写法，都要认：
//   ## vol_1 / - 名称：新生 / - 顺序：1 / - 描述：…      （神念换天、听潮人）
//   ## 旱魃除灾 / - 名称：旱魃除灾 / - 顺序：1            （八仙剧本：标题即卷名）
// 模板自带的 <!-- … --> 说明里有「## 卷ID | 名称 | 描述」示例行，先剥注释再解析，示例也不算卷。
function readVolumeMd(bookDir) {
  // 传进来的可能是单个文档（整本一个文件）→ 卷.md 在它所在目录/上一级
  let dir = bookDir;
  try {
    if (fs.statSync(bookDir).isFile()) dir = path.dirname(bookDir);
  } catch { /* 路径不存在时按原样拼路径 */ }
  // 卷.md 在书根，而章节常在 书根/书稿/ 下：两个位置都找
  for (const p of [path.join(dir, "卷.md"), path.join(path.dirname(dir), "卷.md")]) {
    if (!fs.existsSync(p)) continue;
    let txt;
    try {
      txt = decodeTextBuffer(fs.readFileSync(p)).replace(/^\uFEFF/, "").replace(/<!--[\s\S]*?-->/g, "");
    } catch {
      continue;
    }
    const volumes = [];
    for (const block of txt.split(/\r?\n(?=##\s)/)) {
      const hm = block.match(/^##\s+(.+?)\s*$/m);
      if (!hm) continue;
      const f = {};
      for (const fm of block.matchAll(/^\s*[-*]\s*(名称|顺序|描述)\s*[:：]\s*(.*)$/gm)) f[fm[1]] = fm[2].trim();
      const name = f["名称"] || hm[1].trim();
      if (!name || name.includes("|")) continue;
      const order = Number(f["顺序"]);
      volumes.push({ id: hm[1].trim(), name, order: Number.isFinite(order) ? order : volumes.length + 1, desc: f["描述"] ?? "" });
    }
    volumes.sort((a, b) => a.order - b.order);
    return { file: p, volumes };
  }
  return { file: null, volumes: [] };
}

// 本地卷清单 = 卷.md 声明的卷 ∪ 实际扫到的卷目录（卷.md 顺序优先，未声明的排在后面）
function localVolumesOf(bookDir, chapters) {
  const md = readVolumeMd(bookDir);
  const byName = new Map();
  md.volumes.forEach((v) => byName.set(v.name, { name: v.name, order: v.order, declared: true, count: 0 }));
  for (const c of chapters) {
    if (!c.vol) continue;
    if (!byName.has(c.vol)) byName.set(c.vol, { name: c.vol, order: md.volumes.length + byName.size + 1, declared: false, count: 0 });
    byName.get(c.vol).count++;
  }
  return [...byName.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "zh"));
}

// 正文 HTML → 段落数组：换行标签转 \n，块元素收尾记段落边界，其余标签剥掉，最后还原 HTML 实体
function htmlToParas(html) {
  let s = String(html ?? "");
  s = s.replace(/<\s*br\s*\/?\s*>/gi, "\n");
  s = s.replace(/<\/\s*(?:p|div|h[1-6]|li|ul|ol|blockquote)\s*>/gi, "\u0000");
  s = s.replace(/<[^>]*>/g, "");
  const decode = (x) =>
    x
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&amp;/g, "&"); // &amp; 最后处理，避免把已还原的真 <>& 再解一遍
  return s
    .split("\u0000")
    .map((p) => decode(p).trim())
    .filter((p) => p);
}

// 文件名安全化（Windows/类 Unix 通用）：去掉非法字符与控制符，限长
function safeFileName(name, fallback = "章节") {
  const s = String(name ?? "")
    .replace(/[<>:"/\\|?*[\u0000-\u001f]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return (s || fallback).slice(0, 120);
}

// 从章节标题解析「第N章/回」编号（下载排序用；解析不到回 NaN）。阿拉伯与中文数字都认（第一章 = 1）
const chapterNumOf = (title) => {
  const m = String(title ?? "").match(/第\s*([0-9]{1,4}|[零一二三四五六七八九十百两]{1,4})\s*[章回]/);
  if (!m) return NaN;
  const n = cnToNum(m[1]);
  return Number.isFinite(n) ? n : NaN;
};

// ---------- .docx 生成（零依赖）：手写 store 法 zip（不压缩，文本量小无所谓）+ 最小 OOXML 三件套 ----------
// Word/WPS 只要求 [Content_Types].xml、_rels/.rels、word/document.xml 就能打开；标题不靠 styles.xml，
// 直接加粗+字号（w:sz 单位是半点），兼容性最好。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// zipStore：只支持“不压缩”条目（method 0），够用且免 zlib 打包逻辑
function zipStore(entries) {
  const dosTime = 0;
  const dosDate = ((2020 - 1980) << 9) | (1 << 5) | 1; // 固定 2020-01-01，避免 0 日期被挑刺
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 名字标志
    lh.writeUInt16LE(0, 8); // method = store
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42); // 本地头偏移
    centrals.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
// OOXML 文本转义：XML 1.0 连控制字符都不允许，必须剥掉（番茄正文偶发脏字符会直接让 Word 报“文件损坏”）
function xmlEscape(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
// blocks: [{ text, heading? }] → .docx Buffer（标题段 = 加粗 16pt）
function textToDocx(blocks) {
  const body = blocks
    .map((b) => {
      const rpr = b.heading ? '<w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>' : "";
      return `<w:p><w:r>${rpr}<w:t xml:space="preserve">${xmlEscape(b.text)}</w:t></w:r></w:p>`;
    })
    .join("");
  const doc =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body +
    "</w:body></w:document>";
  return zipStore([
    {
      name: "[Content_Types].xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Types xmlns="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        "</Types>",
    },
    {
      name: "_rels/.rels",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        "</Relationships>",
    },
    { name: "word/document.xml", data: doc },
  ]);
}

// ---------- 单文档模式：所有章节都在一个文件里（txt / md / docx），从文档里拆出章节 ----------
// 章节标题行（只有「整行就是标题」的短行才算，正文里出现的「第3章」字样不会误判）
const DOC_HEAD_WORD_RE = /^(楔子|序章|序言|引子|前言|后记|尾声|终章|番外篇|番外)(?:[ 　.．、:：·\-—–]+[^。．,，;；!！?？\s]{0,20})?$/;
const DOC_HEAD_MAX = 40;
// 连写标题（「第一章破碎」「第一卷争斗与善意」——章/卷后直接接字、没有空格/分隔符）：
// 只有标题短（≤16 字）、不含标点、且整行独立成行（上一行是文件头/空行/分隔线）才认，
// 否则按正文句子处理（「第一章正文第一段。」「正文中间的第二章再议」都不能当标题）
const DOC_HEAD_TIGHT_MAX = 16;
const DOC_HEAD_TIGHT_PUNCT = /[。，、；：！？…—～,.;:!?（）()【】「」『』“”‘’]/;

function docHeading(line, standalone = false) {
  // md 写法（## 第1章 标题）先剥掉标记，纯文本行原样
  const t = String(line).trim().replace(/^#+\s*/, "").replace(/^[*\-–—]{1,3}\s+(?=\S)/, "").trim();
  if (!t || t.length > DOC_HEAD_MAX) return null;
  let m = t.match(/^第\s*([0-9零一二三四五六七八九十百两]+)\s*([章回节卷])([\s\S]*)$/);
  if (m) {
    // 序号+章/卷后面必须是行尾或分隔符，否则是正文句子（「第一章正文第一段。」不算标题）。
    // 例外是连写标题：短、无标点、独立成行三者缺一不可（见 DOC_HEAD_TIGHT_*）
    if (m[3] && !/^[ 　.．、:：·\-—–]/.test(m[3])) {
      const tail = m[3].trim();
      if (!standalone || !tail || tail.length > DOC_HEAD_TIGHT_MAX || DOC_HEAD_TIGHT_PUNCT.test(tail)) return null;
    }
    const n = cnToNum(m[1]);
    if (Number.isNaN(n)) return null;
    return { kind: m[2] === "卷" ? "vol" : "chap", num: n, title: m[3].trim() };
  }
  m = t.match(/^([0-9]{1,4}|[零一二三四五六七八九十百两]+)\s*[章回节]([ \t.．、:：·\-—–]+[\s\S]*|)$/);
  if (m) {
    const n = cnToNum(m[1]);
    if (Number.isNaN(n)) return null;
    return { kind: "chap", num: n, title: m[2].trim() };
  }
  m = t.match(DOC_HEAD_WORD_RE);
  // 「楔子」这种独占一行（或后面只跟个短名）才算章；「楔子正文，足够长的一段…」是正文，不能当标题
  if (m) return { kind: "chap", num: null, title: [m[1], (m[2] ?? "").trim()].filter(Boolean).join(" ") };
  return null;
}

// 单独章节文件（平铺一文件一章 / 嵌套「第NN章-标题/」）的正文标题行（2026-12 用户要求）：
// 文件开头若有章节标题行（「第一章 初入江湖」「# 第一章 初入江湖」「楔子」等，docHeading 全套规则，
// 连写标题按独立成行认），就用它当章节标题（代替文件名/目录名给的标题），并把这一行从正文去掉、只保留正文。
// 只看开头的少数几行：正文中间出现的「第N章」不算；不是章节标题的 md 一级标题（书名之类）跳过继续找
// （找标题时它一并被去掉；全程没找到章节标题时返回 null，由调用方按老行为只剥一个首部 H1）。
// 标题行后没有正文 → 不拆（拆了成空章）。返回 { num, title, content } 或 null。
function splitLeadingChapterTitle(content) {
  const lines = String(content ?? "").split("\n");
  let i = 0;
  for (;;) {
    while (i < lines.length && (!lines[i].trim() || /^\s*[-*—_=]{3,}\s*$/.test(lines[i]))) i++; // 空行/分隔线
    if (i >= lines.length) return null;
    const h = docHeading(lines[i], true); // 文件开头的行一律算「独立成行」（连写标题规则）
    if (h && h.kind === "chap") {
      const rest = lines.slice(i + 1).join("\n").replace(/^\n+|\n+$/g, "");
      if (!rest.trim()) return null;
      return { num: h.num, title: String(h.title ?? "").trim(), content: rest };
    }
    if (/^#\s/.test(lines[i])) {
      i++;
      continue; // 非章节标题的一级标题（书名等）→ 跳过去继续找
    }
    return null;
  }
}

// 整本一个文件 → 章节列表。文档里的「第N卷」标记决定其后章节属于哪一卷，
// 卷名优先用同目录 卷.md 声明的名字；章号缺失时按出现顺序在该卷内续号
function listSingleDocChapters(file) {
  const label = path.basename(file).replace(/\.(docx|txt|md)$/i, "");
  let text;
  try {
    text = readNovelText(file).replace(/\r/g, "");
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(-1, `读取文档失败：${file}（${e.message}）`);
  }
  const declaredByOrder = new Map(readVolumeMd(file).volumes.map((v) => [v.order, v.name]));
  const lines = text.split("\n");
  // 去首尾空白、行尾空格、孤立页码行（txt/docx 粘贴常见），并压掉多余空行
  const clean = (s) => s.replace(/[ \t]+\n/g, "\n").replace(/^\d{1,4}[ 　]*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  const out = [];
  const pre = [];
  let cur = null;
  let vol = null;
  const flush = () => {
    if (!cur) return;
    let body = clean(cur.lines.join("\n"));
    let title = cur.title;
    if (!title) {
      const head = body.split("\n")[0].trim(); // 「第1章」单独一行、标题在下一行的写法
      if (head && head.length <= 24 && body.includes("\n")) {
        title = head;
        body = body.split("\n").slice(1).join("\n").trim();
      }
    }
    if (body) out.push({ num: cur.num, title: stripChapterPrefix(title), vol: cur.vol, file: `${label}#${out.length + 1}`, content: body });
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    // 连写标题的判定需要「独立成行」：上一行是文件头/空行/分隔线（---、***）才算；紧跟正文的不算
    const prev = i > 0 ? lines[i - 1] : "";
    const standalone = !prev.trim() || /^\s*[-*—_=]{3,}\s*$/.test(prev);
    const h = docHeading(raw, standalone);
    if (h && h.kind === "vol") {
      flush();
      vol = declaredByOrder.get(h.num) ?? (h.title || `第${h.num}卷`);
      continue;
    }
    if (h && h.kind === "chap") {
      flush();
      cur = { num: h.num, title: h.title, vol, lines: [] };
      continue;
    }
    (cur ? cur.lines : pre).push(raw);
  }
  flush();
  if (!out.length) {
    const body = clean(lines.join("\n"));
    if (!body) throw new AppError(-1, `文档里没有正文：${file}`);
    warnLoad("文档里没找到「第N章 标题」这样的章节行，整篇作为一个章节");
    out.push({ num: 1, title: label, vol, file: `${label}#1`, content: body });
  }
  const preBody = clean(pre.join("\n"));
  if (preBody && out.length > 1) {
    if (preBody.length >= 200) {
      out.unshift({ num: null, title: "前言", vol: out[0].vol, file: `${label}#前言`, content: preBody });
      warnLoad(`文档开头有 ${preBody.length} 字不属于任何章节，已作为「前言」章节`);
    } else {
      warnLoad(`文档开头 ${preBody.length} 字（书名/简介之类）没有章节标题，已忽略`);
    }
  }
  const lastNum = new Map(); // 卷内章号续号（各卷独立）
  for (const c of out) {
    const key = c.vol ?? "";
    if (c.num === null) c.num = (lastNum.get(key) ?? 0) + 1;
    lastNum.set(key, Math.max(lastNum.get(key) ?? 0, c.num));
  }
  // 有卷 → 发布标题按全书顺序连续编号（番茄 chapter_index 跨卷连续）；无卷 → 用文档里的章号
  const renumber = out.some((c) => c.vol);
  return out.map((c, i) => ({
    index: i + 1,
    ...c,
    volNum: null,
    wordCount: c.content.replace(/\s/g, "").length,
    publishNum: renumber ? i + 1 : c.num,
    publishTitle: c.title ? `第${renumber ? i + 1 : c.num}章 ${c.title}` : `第${renumber ? i + 1 : c.num}章`,
  }));
}

function listBookChapters(bookDir) {
  loadWarnings = [];
  let st = null;
  try {
    st = fs.statSync(bookDir);
  } catch { /* 不存在 */ }
  if (st?.isFile()) return listSingleDocChapters(bookDir); // 直接给了一个文档 → 单文档模式
  if (!st?.isDirectory()) throw new AppError(-1, `书目录不存在：${bookDir}`);
  // 无「第NN章-*」章节目录时自动尝试平铺结构。
  // 例外：「书根」布局（卷.md + 故事状态.md + 案头资料/ + 书稿/）——章节嵌套在 书稿/ 下，
  // 顶层的 .md 是资料文件，不能因此走平铺兜底（否则资料文件会被当成章节抢先返回）
  let topEntries = [];
  try {
    topEntries = fs.readdirSync(bookDir, { withFileTypes: true });
  } catch { /* ignore */ }
  const hasManuscriptDir = topEntries.some((e) => e.isDirectory() && e.name === "书稿");
  if (!topEntries.some((e) => e.isDirectory() && CHAPTER_DIR_RE.test(e.name)) && !hasManuscriptDir) {
    const flat = listFlatChapters(bookDir);
    if (flat.length) return flat;
  }
  const pad = (n) => String(n).padStart(2, "0");
  const found = [];
  const scan = (dir, vol) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const m = ent.name.match(CHAPTER_DIR_RE);
      if (m) {
        const num = Number(m[1]);
        let title = m[2]; // 正文里有章节标题行时会被内容标题代替（见下）
        const folder = path.join(dir, ent.name);
        const files = fs.readdirSync(folder).filter((f) => NOVEL_FILE_RE.test(f));
        // 正文文件名候选：md/txt/docx 都认（同名多种扩展并存时 md 优先，沿用历史约定）
        const pickNamed = (base) => {
          const lc = base.toLowerCase();
          for (const ext of ["md", "txt", "docx"]) {
            const hit = files.find((f) => f.toLowerCase() === `${lc}.${ext}`);
            if (hit) return hit;
          }
        };
        const file =
          pickNamed(`${pad(num)}-${title}`) ??
          pickNamed(`第${pad(num)}章-${title}`) ??
          pickNamed("章节") ??
          files.find((f) => !isAuxDoc(f));
        if (!file) {
          if (fs.readdirSync(folder).some((f) => DOC_LEGACY_RE.test(f)))
            warnLoad(`${ent.name}/ 里只有旧版 .doc，读不了（请在 Word 里另存为 .docx）`);
          continue; // 没有正文文件的章节目录，跳过
        }
        let content = readNovelText(path.join(folder, file));
        // 正文里有章节标题行 → 用它代替目录名给的标题，并把标题行去掉、只保留正文
        // （与平铺同规则；章号仍以目录名为准——目录序号决定全书顺序）
        const ct = splitLeadingChapterTitle(content);
        if (ct) {
          if (ct.title) title = stripChapterPrefix(ct.title);
          content = ct.content;
        } else {
          content = content.replace(/^#\s.*\n/, ""); // 去首部 H1（不是章节标题时，沿用老行为）
        }
        content = content.replace(/^\n+|\n+$/g, "");
        found.push({
          num,
          title,
          vol: vol || null,
          file: path.relative(bookDir, path.join(folder, file)),
          wordCount: content.replace(/\s/g, "").length,
          content,
        });
      } else if (!vol && ent.name !== "引言") {
        // 「书稿」是章节容器目录（书根布局），不是卷：下钻进去但卷归属不变
        scan(path.join(dir, ent.name), ent.name === "书稿" ? null : ent.name); // 卷实体目录（只下钻一层）
      }
    }
  };
  scan(bookDir, null);
  // 有 书稿/ 目录却没扫到章节（极端布局：书稿/ 是空的、章节实际平铺在书根）→ 回退平铺模式
  if (!found.length && hasManuscriptDir) {
    const flat = listFlatChapters(bookDir);
    if (flat.length) return flat;
  }
  // 顺序规则（用户定的）：书根章节 → 各卷按 卷.md 的「顺序」 → 卷内按章号
  // 无 卷.md 声明时不能直接 localeCompare("zh")——中文卷名是拼音序（二 er < 三 sān < 十 shí < 一 yī），
  // 「第一卷」会排到最后；先按卷名里解析出的卷号数字排，拼音只做最后兜底
  const volRank = new Map(readVolumeMd(bookDir).volumes.map((v, i) => [v.name, i + 1]));
  const rank = (vol) => (vol ? (volRank.get(vol) ?? volRank.size + 1) : 0);
  found.sort(
    (a, b) =>
      (a.vol ? 1 : 0) - (b.vol ? 1 : 0) ||
      rank(a.vol) - rank(b.vol) ||
      (volNumOf(a.vol) ?? Infinity) - (volNumOf(b.vol) ?? Infinity) ||
      (a.vol ?? "").localeCompare(b.vol ?? "", "zh", { numeric: true, sensitivity: "base" }) ||
      a.num - b.num
  );
  // 有卷时发布标题按全书顺序连续编号（番茄的 chapter_index 就是跨卷连续的，
  // 两卷都有「第1章」在番茄端会看起来乱序）；无卷时保持目录里的序号（原行为）
  const renumber = found.some((c) => c.vol);
  return found.map((c, i) => ({
    index: i + 1,
    ...c,
    publishNum: renumber ? i + 1 : c.num,
    publishTitle: `第${renumber ? i + 1 : c.num}章 ${c.title}`, // 番茄风格：阿拉伯数字
  }));
}

function mdToHtml(md) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

// ---------- 目录浏览与章节加载的「路由级」共享逻辑（番茄 server.mjs 与 起点/七猫 appserver.mjs 共用） ----------
// 只做本地文件的事，不碰平台 API；错误一律抛 AppError，由各自服务端的外层 catch 决定状态码与响应形态。

/**
 * 目录浏览：列子目录（标「像书目录」）与可点文档、Windows 盘符、上一级。
 * raw 为空 → 从用户主目录开始；raw 是文档 → 列它所在目录（from_file=true，界面据此知道「留在文档目录」）。
 * 返回 { path, parent, drives, isBook, from_file, dirs, files }（键序即响应序，三端一致）。
 */
function browseDir(raw) {
  let p = path.resolve(raw || os.homedir());
  let fromFile = false;
  try {
    if (fs.statSync(p).isFile()) {
      p = path.dirname(p);
      fromFile = true;
    }
  } catch { /* 不存在则下面报错 */ }
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory())
    throw new AppError(-1, `目录不存在：${p}`);
  const isBookDir = (dir) => {
    try {
      const sub = fs.readdirSync(dir, { withFileTypes: true });
      return (
        sub.some((s) => s.isFile() && s.name === ".articlewriter-meta.json") ||
        sub.some((s) => s.isDirectory() && CHAPTER_DIR_RE.test(s.name)) ||
        sub.some((s) => s.isFile() && FLAT_FILE_RE.test(s.name)) // 平铺结构：直接放章节文件
      );
    } catch {
      return false;
    }
  };
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, isBook: isBookDir(path.join(p, e.name)) }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  } catch { /* 无权限则空列表 */ }
  // 可点的文档：单文档模式（整本一个文件）或平铺的章节文件；卷.md、大纲/设定这类辅助文件不算
  let files = [];
  try {
    files = fs
      .readdirSync(p, { withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() && !e.name.startsWith(".") && !isAuxDoc(e.name) && (NOVEL_FILE_RE.test(e.name) || DOC_LEGACY_RE.test(e.name))
      )
      .map((e) => ({ name: e.name, legacy: DOC_LEGACY_RE.test(e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  } catch { /* 无权限则空列表 */ }
  // Windows：列出可用磁盘（C:\、D:\…），供界面一键切换盘符；到盘根时 parent 置空
  const drives =
    process.platform === "win32"
      ? Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i) + ":\\").filter((d) => {
          try {
            return fs.existsSync(d);
          } catch {
            return false; // 光驱无盘/异常盘符不影响浏览
          }
        })
      : [];
  let parent = path.dirname(p);
  if (parent === p) parent = null; // 已到盘根（C:\ 的 dirname 还是 C:\）
  return { path: p, parent, drives, isBook: isBookDir(p), from_file: fromFile, dirs, files };
}

/**
 * 本地章节加载 payload：嵌套/平铺/单文档自动分流（listBookChapters），
 * 附本地卷清单、卷.md 位置与加载提醒（旧版 .doc、被忽略的开头等）。
 * 路径为空的校验留在各路由（提示文案平台不同），这里只管加载与组装。
 * 返回 { path, single_doc, chapters, volumes, volume_md, warnings }（键序即响应序，三端一致）。
 */
function bookChaptersPayload(p) {
  const chapters = listBookChapters(p);
  const md = readVolumeMd(p);
  let singleDoc = false;
  try {
    singleDoc = fs.statSync(p).isFile();
  } catch { /* 不存在时 listBookChapters 已经报过错 */ }
  return {
    path: p,
    single_doc: singleDoc,
    chapters,
    volumes: localVolumesOf(p, chapters),
    volume_md: md.file,
    warnings: getWarnings(),
  };
}

// 供平台适配层/路由使用的公开接口（warnLoad 只在本模块内部使用）
export {
  isAuxDoc,
  CHAPTER_DIR_RE,
  FLAT_FILE_RE,
  NOVEL_FILE_RE,
  DOC_LEGACY_RE,
  cnToNum,
  stripChapterPrefix,
  volNumOf,
  chapterCore,
  chapterNumOf,
  firstMeaningfulLine,
  decodeTextBuffer,
  docxToText,
  readDocxText,
  readNovelText,
  listFlatChapters,
  readVolumeMd,
  localVolumesOf,
  listSingleDocChapters,
  listBookChapters,
  htmlToParas,
  safeFileName,
  textToDocx,
  mdToHtml,
  getWarnings,
  browseDir,
  bookChaptersPayload,
};
