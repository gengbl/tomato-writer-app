# 章节来源（三种模式）与 Word 支持

> 从 AGENTS.md 拆出的功能点材料（2026-12-26）。AGENTS.md 只保留功能引用索引；改本功能先读这里，改完同步更新本文档。

## 章节来源（三种模式）与 Word 支持

`listBookChapters(路径)` 一条入口，按路径类型自动分流；`GET /api/book-chapters` 额外回 `single_doc`（是否单文档）和 `warnings`（加载提醒，界面显示在提示里）：

1. **嵌套结构**：`第NN章-标题/` 目录即一章，正文文件优先 `NN-标题.md`（`.txt`/`.docx` 同认，同名多扩展时 md 优先；`-大纲/场景/人物…` 等辅助文件按后缀排除，md/txt/docx 都排）
2. **平铺结构**：一文件一章（`FLAT_FILE_RE` = md/txt/docx），卷前缀见 `agents/volumes.md` 的 `VOL_PATTERNS`
3. **单文档**：路径是**文件**时 → `listSingleDocChapters()` 按标题行拆章（txt/md/docx 都行）

**读正文一律走 `readNovelText(file)`**（三处调用点：嵌套、平铺、单文档）：

- `.md/.txt` 直读（去 BOM）；**编码自动识别 `decodeTextBuffer()`**：BOM（UTF-8 / UTF-16LE / UTF-16BE）优先 → 严格 UTF-8 → GB18030（兼容 Windows 记事本的 ANSI/GBK/GB2312）；中文小说 txt 常见 GBK，直接按 UTF-8 读会变「�」乱码（曾是这样）。GBK 命中时 `warnLoad()` 一次「已自动转换读取」。`readVolumeMd()` 的 `卷.md` 同用该函数
- `.docx` 零依赖解析：`zipEntries()`（倒查 EOCD → 中央目录项 → 局部头）+ `zipExtract()`（`zlib.inflateRawSync`）+ `docxToText()`（`</w:p>` → 空行、`<w:br|cr>` → 换行、`<w:tab>` → 空格，其余标签删掉再解实体），只取 `word/document.xml`
- `.doc`（OLE 旧格式）**不支持**：`DOC_LEGACY_RE` 命中就报「另存为 .docx」，并通过 `warnLoad()` 在目录级提醒（`warnLegacyDocs()`），不要静默跳过
- 加密 docx（魔数 `D0CF11E0`）报「请先取消密码」

**单文档拆章规则**（`docHeading()`，改动要小心，误判会把正文切碎）：

- 只有**整行**是标题才算：行长 ≤ `DOC_HEAD_MAX`(40)；行首的 md 标记（`##`、`- `）先剥掉再判断（`## 第1章 开局` 也算标题）
- `第N章/回/节/卷`：序号后必须直接结束或跟分隔符（`第一章正文第一段。` 不算标题）。**连写标题例外**（2026-12-13，用户真实文件《曜尽溟回-争斗与善意》前三处是「第一卷争斗与善意」「第一章破碎」连写风格，旧规则整段吞进前言）：`章/卷` 后直接接字也认，但三者缺一不可——标题 ≤ `DOC_HEAD_TIGHT_MAX`(16) 字、不含 `DOC_HEAD_TIGHT_PUNCT` 标点（。，、；：！？…—～ 及 ASCII/全角括号引号等）、**整行独立成行**（`listSingleDocChapters` 循环算 `standalone`：上一行是文件头/空行/分隔线 `---`/`***` 才传 true 给 `docHeading(line, standalone)`）——正文句子（带标点）与紧跟正文的短行（如段落间的「第二章再议」）仍拒绝。`卷` 标记只设置其后章节所属卷（卷名优先同目录/上一级 `卷.md` 声明，其次行内名字，最后 `第N卷`）
- `楔子/序章/序言/引子/前言/后记/尾声/终章/番外`：整行只有这个词（或加个短名）才算章
- 第一个标题之前的内容：≥200 字当作「前言」，否则丢弃并提醒；正文里的孤立页码行（整行只有数字）会被 `clean()` 去掉
- 有卷时发布标题按全书连续编号（与其它模式一致），章号缺失时在所属卷内按出现顺序续号
- **单独章节文件的正文标题行**（2026-12 加，用户要求「解析章节时，如果单独文件的章节内容中有章节标题，就使用章节内容标题代替文件标题，同时要去掉文件内容中的标题行，只保留正文」）：`splitLeadingChapterTitle(content)`（book.mjs，紧跟 `docHeading` 定义）——从正文开头扫（跳过空行/分隔线 `---`/`***`），第一个有意义行被 `docHeading(line, true)` 认成 `kind:"chap"`（文件首行一律算「独立成行」，连写标题「第一章破碎」也认）→ 返回 `{num, title, content: 去掉标题行的正文}`；不是章节标题的 md 一级标题（书名之类）跳过去继续找（找到标题时它一并被去掉；全程没找到 → 返回 null，调用方按老行为只剥一个首部 H1）；标题行后没有正文 → 返回 null 不拆（防空章）。**应用点**：① `listFlatChapters`（平铺）：`ct.title` 非空即代替文件名标题、`num` 仅在文件名缺号时补（章号优先级仍是 文件名 → 正文 → 续号；标题最终仍过一遍 `stripChapterPrefix`）；② `listBookChapters` 嵌套分支：`ct.title` 非空即代替目录名标题（过 `stripChapterPrefix`；`title` 变量已从 const 改 let），**章号仍以目录名为准**（目录序号决定全书顺序）；③ 单文档模式本来就合规（标题行即拆章边界），未动。正文不再含标题行 → wordCount / 发布 content / publishTitle 随之更新。回归护栏：docmode 的嵌套夹具正文（「第一章正文，来自 txt 文件。」等）带标点、超连写限制，`docHeading` 拒判 → 内容原样保留（断言抓得住误判）

**界面**：`GET /api/browse` 除 `dirs` 外还回 `files`（`{name, legacy}`）与 `from_file`（传入的是文档路径 → 已改成列它所在目录），前端用 📄 列出可点文档（旧版 .doc 列出来但标 ⚠️ 不可点）；`from_file` 时点「浏览」不再上跳一级，避免离开文档所在目录。`isAuxDoc()` 统一排除 `卷.md`/`目录.md` 与 `-大纲`/`-场景`… 辅助文件（浏览列表与 `listFlatChapters` 都用它，否则 `卷.md` 会被当成一章）。

**章节内容预览**（2026-12 加，用户要求「在每一章后增加预览功能，显示解析出来的章节内容」）：章节总表每行「操作」列加 **「👁 预览」** 按钮（`m-prev`，仅番茄端的行无本地正文 → disabled）→ 弹窗 `#preview-mask`（statusbar 前、z-index 200）显示发布标题 + `wordCount · 来源文件` + 正文 HTML。正文走 **`POST /api/chapter-preview`**（server.mjs 新路由，紧跟 `/api/book-chapters`）：入参 `{content}`（= `/api/book-chapters` 回的 content 字段、即已去掉标题行的解析正文），回 `{html: mdToHtml(content), word_count}`——**与发布链路同一个 `mdToHtml`**（空行分段 = `<p>`），所见即实际提交番茄端的 HTML；纯本地计算不碰番茄接口。前端 `openChapterPreview(row)`/`closeChapterPreview()`：行按钮点击委托里 `m-prev` 分支放在 `publishing` 守卫**之前**（只读 → 上传中也允许）；✕ / Esc / 点遮罩空白关闭；操作列宽 180→250px。**仅番茄 app**（起点/七猫的 `platforms/shared/app.html` 章节表未加按钮，要加可复用同一端点——appserver.mjs 需同步加路由）。

**自检**：`TOMATO_SELFTEST=docmode` —— 主进程用 `makeDocxBuffer()`（自己写 zip：局部头 + 中央目录 + EOCD，`zlib.deflateRawSync` + CRC32）造真 .docx，验证单文档 txt / docx / md（`## 第N章` 写法）三种拆章结果完全一致、卷归属正确、平铺 docx 可读、旧版 .doc 有提醒、`/api/browse` 的 `files` 能列出文档并把 .doc 标为 legacy；另验证 **GBK/ANSI 的 txt** 与 **UTF-16LE BOM 的 txt** 能正确读出中文（GBK 那条会带「已自动转换」提醒，UTF-16 不应有提醒）；以及**嵌套章节目录的 .txt 正文**（旁边按名字排更前的 `-大纲.txt` 不能被误选、`章节.txt` 兜底名、md/txt 同名时 md 优先）；还有**连写标题夹具**（`连写/连写.md`：「第一卷争斗与善意」「第一章破碎」独立成行要识别成 1 卷 3 章，「第二章收徒」后紧跟正文无空行也识别，正文中间的「第二章再议」——短且无标点但上一行非空——不能当标题，章数断言会抓住误判）；**章节标题行夹具**（`正文标题/01-文件名标题.md` 正文开头「第一章 内容标题」→ 标题用「内容标题」代替文件名标题、正文去掉标题行只剩两段；`02-无标题.md` 正文无标题行 → 原行为；嵌套 `嵌套标题/第01章-目录名标题/01-目录名标题.md` 首行「# 第一章 内容标题」→ 标题用内容标题、章号仍按目录=第1章）与**预览接口**（渲染进程真 POST `/api/chapter-preview` `{content:"第一段\n\n第二段"}` → `html === "<p>第一段</p>\n<p>第二段</p>"` + `word_count===6`；注入脚本里换行要写 `\\n`——模板串会吞一层）。publish 场景另断言预览 UI：45 行全有 `.m-prev`、点第 1 行弹窗开（标题「第1章 章1」+ 正文含 `<p>正文</p>`，走真端点——此时假 fetch 桩还没装）、✕ 关。
