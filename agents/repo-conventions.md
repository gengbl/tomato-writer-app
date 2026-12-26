# 仓库与代码约定

> 从 AGENTS.md 拆出的功能点材料（2026-12-26）。AGENTS.md 只保留功能引用索引；改本功能先读这里，改完同步更新本文档。

## 仓库与代码约定

- 后端 `server.mjs`（HTTP 路由 + 流程编排）、单文件前端 `index.html`（无框架、无打包）、入口 `electron/main.mjs`
- **平台无关的本地书稿解析统一在 `platforms/shared/book.mjs`**（目录/卷/章节扫描、md/txt/docx 读取、md→HTML、docx 生成），番茄/起点/七猫三个平台共用，禁止在各平台里重复实现；NDJSON 进度流在 `platforms/shared/stream.mjs`，公共错误类型在 `platforms/shared/errors.mjs`。新平台适配层放 `platforms/<平台>.mjs`，在 `platforms/index.mjs` 登记。**electron-builder 的 `build.files` 必须包含 `platforms/**`**，否则打包版缺模块
- **「读文件/加载章节」的路由级与前端逻辑也已三版共用（2026-12-13 抽取）**：① 后端 `book.mjs` 新增 `browseDir(raw)`（目录浏览：子目录标「像书目录」、可点文档、Windows 盘符、上一级、文档→列所在目录 from_file）与 `bookChaptersPayload(p)`（章节加载组装：chapters/volumes/volume_md/warnings/single_doc），`server.mjs` 与 `appserver.mjs` 的 `/api/browse`、`/api/book-chapters` 都是薄包装；共享函数只抛 `AppError`，状态码与响应形态由各服务端外层 catch 决定（番茄 `{error,code}`、code=-2 才 400；起点/七猫 `{ok:false,error}`、AppError 一律 400）——**改这两条路由先想清楚会不会动到各自的错误形态**；缺 path 的校验留在各自路由（文案不同：番茄多「第 4 步输入路径或点「浏览」选择」）。② 前端 `platforms/shared/bookbrowse.js`（`createBookBrowser({api,onLoad,onRemember})`，浏览渲染/智能入口/选目录/点文档/记住书目录全在一处），两个服务端都挂 `GET /shared/bookbrowse.js`（读文件，打包版经 asar readFileSync；bun 单文件 exe 经 `build/entry.mjs` 的 `__BOOKBROWSE_JS__` 内嵌），`index.html` 与 `app.html` 用 `<script src="/shared/bookbrowse.js">` 引入并注入各自钩子（番茄 onLoad=点 `btn-split`、起点/七猫 onLoad=`loadChapters`；onRemember 都是 POST `/api/book-dir`）。面板静态骨架（`browse-panel`>`browse-path`+`browse-list`+`browse-actions`）两边一致，CSS 类名一致（`.bi/.path/.bookmark/.hint/.file-legacy/.browse-actions`）、各页面按主题各自定义（番茄暗色/共享版亮色）。改浏览交互只改 bookbrowse.js 一处，改完用 `build/browse-ui-test.mjs`（真实渲染进程驱动器：起控制台版服务后 `npx electron --no-sandbox --user-data-dir=/tmp/opencode/e-uikit build/browse-ui-test.mjs --url=http://127.0.0.1:87xx/ --book=<真实书根> --fixture=<夹具目录> --plainparent=<非书目录夹具> --msg=msg-split|msg-chapters`，断言智能入口/📖标记/选目录加载 160 章/点文档单文档拆章/坏目录报错，看 `[uikit] 结果：PASS/FAIL` 行）对番茄与起点/七猫各跑一遍
- **番茄的远端接口已整体迁到 `platforms/tomato.mjs`**（`createTomatoPlatform(ctx)` 工厂：请求封装 apiGet/apiPost/apiPostQuery、CSRF 签发/刷新、卷列表/对照/懒建卷、章节列表/正文、发布前检 preAudit）。`server.mjs` 顶部 `const tomato = createTomatoPlatform({loadEnv, saveEnvKey, removeEnvKey, log: logApp, logFile: LOG_FILE})`，路由里一律 `tomato.xxx()` 调用；`TomatoApiError` 也从 `platforms/tomato.mjs` 导入（继承 `AppError`）。**登录流程仍留在 server.mjs**（和 Electron/puppeteer/单实例强耦合，暂不迁），但它调 `tomato.issueCsrf()` 签发 Token
- **起点 / 七猫 = 两个独立 app**：见 `agents/apps.md`。**起点已落地**扫码登录 + 我的书籍 + 创建新书 + **章节上传**（`/ccauthorweb/` JSON 接口**不需要签名**——之前「经 encipher.js HMAC-MD5 签名」的假设被真实 Cookie 逆向推翻，encipher.js 只是被加载没用到）。**七猫也已落地**（2026-12，真实账号全链路验证）：请求体**不需要** `y.encrypt`（只登记敏感接口，书籍/章节接口原样明文），只需 `sign` 头 + POST 的 `b-sign` 头（详见 `agents/qimao-api.md`）。别凭猜测写适配层
- 数据文件（`.env`、`web-state.json`、`app.log`）放 `ROOT`，**三种跑法 ROOT 不同，别搞错**：
  - 打包版（exe/AppImage）：exe 所在目录 → `dist-app/`（AppImage 用 `APPIMAGE` 变量取真实路径，不能用 `process.execPath`，那是临时挂载点）
  - Electron 开发模式（`npx electron .`）：仓库目录 → `tomato-writer-app/.env`（`electron/main.mjs` 里 `DATA_DIR = electron/..`）
  - 独立跑 `node server.mjs`（控制台版/调试）：仓库上级目录 → `/home/fosky/workspace/.env`
- **`.env` 是扫码登录得到的凭证（Cookie / CSRF Token），绝不能删、不能覆盖**：删了就得重新扫码。现存三处（对应上面三种 ROOT）：`dist-app/.env`、`tomato-writer-app/.env`、`/home/fosky/workspace/.env`。跑 `TOMATO_SELFTEST` 需要登录态时**直接复用现成的 `.env`**，不要往目标目录拷文件（真要补，只允许 `cp -n` 不覆盖已存在的）；测试结束后**不清理** `.env`、`web-state.json`，也不要把它们从 `dist-app/` 里删掉
- 番茄接口没有公开文档，路径均来自作家后台前端 chunk 逆向；新接口先在 `async-main` chunk 里找 URL 常量再实现
- **凭证不回显**：界面与日志任何地方都不出现 Cookie / CSRF Token / sessionid 的内容或片段。`GET /api/status` 只返回布尔 `cookieOk` / `tokenOk`（不再有 `tokenPrefix`）；`/api/refresh-token`、登录结果只报 `ok` + 有效期 + Cookie 个数；登录诊断只报 Cookie 个数，不列 Cookie 名
- **book_id 不回显**（用户要求）：界面不向用户展示 book_id——② 书籍表格没有 book_id 列（`<thead>` 也没有）；「目标书籍」下拉只显示书名；删除确认、建书成功提示、发布确认弹窗都用《书名》（建书提示靠 `/api/book/create` 响应里的 `book_name`，后端已回传）。代码内部照常传 book_id，只是不显示
- 前端调用后端一律走 `api()`；破坏性操作（删除书籍/章节）必须服务端二次校验 + 前端双重确认
- 状态一致性：登录成功或启动时已登录 → 主动拉「② 我的书籍」（表格 + ④ 目标书籍下拉）；删除 / 新建书籍后所有相关视图联动刷新（书籍表格、目标书籍下拉、合并章节表、封面跳转目标）。自检模式 `TOMATO_SELFTEST=books` 用假 `api()` 验证这条链路
- 建书界面只留必要字段（书名、频道、签约模式、分类下拉、主要角色、简介）；`activity_id`/`label_list`/封面参数不在界面出现，由 `server.mjs` 补官方默认值
- 「跳转到番茄网页」（如封面/书信息页 `https://fanqienovel.com/main/writer/book-info/<book_id>`）一律前端 `window.open`，由主进程 `setWindowOpenHandler` → `shell.openExternal` 交给系统浏览器，应用内不开新窗口
- 主要角色：界面上填「、」/逗号分隔的名字，前端 `rolesValue()` 与后端 `/api/book/create` 都会转成番茄要的 JSON 数组字符串（两端都兜，命令行直调也生效）
- 建书界面不提供封面输入：但 `thumb_uri` **是番茄必填参数**，`server.mjs` 统一兜底为官方默认图 `novel-static/7107d91219967759d105674fa8393923`（官方建书提交处也是三级兜底，从不省略），之后由用户在番茄后台换；要换默认图在 `.env` 配 `TOMATO_DEFAULT_THUMB=novel-xxx/yyy`
- 建书官方参数形态（逆向自 chunk `8034.266c0c9a.js`）：`book_name`、`roles=JSON.stringify(名字数组)`、`category=id 逗号串`、`gender`、`thumb_uri`、`abstract`、`activity_id(0)`、`is_self_pic(0)`、`label_list("")`；`activity_id` 非 0 时才额外带 `group_category_id`
- 排障通道：番茄接口非 0 一律 `logApp()` 写 `app.log`（与 `.env` 同目录），错误消息带上 `番茄 code=N` 和日志路径；界面「📄 查看诊断日志」读 `GET /api/log`；F12 / Ctrl+Shift+I 打开 DevTools（主进程 `before-input-event` 自己接的，菜单已移除故默认快捷键失效），`--devtools` 或 `TOMATO_DEVTOOLS=1` 启动即打开
