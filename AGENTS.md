# AGENTS.md — 协作约定（功能索引）

> 2026-12-26 重组：每个功能点的详细材料拆分到 `agents/` 目录（一功能点一文档），本文件只保留功能引用信息。
> **改功能先读对应文档；改完同步更新该文档与本索引。**

## 核心纪律（最高优先级）

1. **GitHub 上只在打标签时构建**（推 main / PR 不触发 CI）；日常构建一律本地：`npm run build:app:win` + `npm run build:app:linux`，改完代码验证通过立即重打两包并对新 AppImage 跑一次自检 → 详见 [agents/build-release.md](agents/build-release.md)
2. **提交 / 推送 / 打标签必须等用户明确指令**；版本号只在发布 GitHub 版本时才改（本地打包沿用当前版本号，不自己升 patch）
3. **改功能要同步更新**：`使用说明.md` → `npm run sync:guide` → `cp 使用说明.md dist-app/` → 对应 `agents/` 文档
4. 自检判定看日志 `[selftest] 结果：PASS/FAIL` 行（退出码不可靠）；Electron 自检一次一个进程、带 `--no-sandbox --user-data-dir=/tmp/opencode/e-xxx PORT=87xx`；pkill 一律单独一条命令 → 详见 [agents/known-pitfalls.md](agents/known-pitfalls.md)

## 功能索引

### 番茄 app（仓库根老 app：`server.mjs` + `index.html` + `electron/`）

| 功能点 | 文档 | 一句话要点 |
|---|---|---|
| 定时发布（番茄端定时） | [agents/scheduled-publish.md](agents/scheduled-publish.md) | 分批排程/章间隔/开始时间/逐章 `plan_times`；`TIMER_MIN_LEAD_MS`=31 分钟；-2033 未签约预检；只有「▶ 确定」走定时；任务持久化与托盘已移除 |
| 撤销定时发布 | [agents/cancel-timer.md](agents/cancel-timer.md) | `modify_timer` `timer_type=0`；`POST /api/timer/cancel`；全书/所选；只撤排期、不发布不删除；27 项 mock 断言 |
| 上传流程（进度流/日志/停止/预填） | [agents/publish.md](agents/publish.md) | NDJSON 流协议；`gap_sec` 上传间隔；继续上传全书；停止=连接断开感知；上传日志窗口；底部状态栏；全选按钮；`TOMATO_SELFTEST=publish` |
| 卷模式（多卷上传） | [agents/volumes.md](agents/volumes.md) | `卷.md` 解析与书根布局；卷号数字排序；懒建卷（-4054）；卷对照/改名；发布标题全书连续编号 |
| 章节来源（三种模式）与 Word 支持 | [agents/chapter-source.md](agents/chapter-source.md) | 嵌套/平铺/单文档拆章；GBK/UTF-16 编码识别；零依赖 docx 读写；连写标题/正文标题行规则；👁 章节预览 |
| 下载已上传章节 + 界面选项记忆 | [agents/download.md](agents/download.md) | `edit_article` HTML→段落；零依赖 docx 生成（store 法 zip）；`web-state.json` prefs 白名单；下载入口在 ② 我的书籍 |
| GitHub 新版本检测 | [agents/update-check.md](agents/update-check.md) | `GET /api/update-check`；10 分钟缓存 + `force=1`；启动静默检查 `.blink`；自动下载新版 `使用说明` |
| ⑤ 使用说明 tab | [agents/guide-tab.md](agents/guide-tab.md) | `GET /api/guide` marked 渲染；`guide-md.mjs` 代码内嵌兜底；`npm run sync:guide` 生成、`--check` 校验 |

### 三 app 架构与起点 / 七猫平台

| 功能点 | 文档 | 一句话要点 |
|---|---|---|
| 三个 app（番茄/起点/七猫）架构 | [agents/apps.md](agents/apps.md) | 目录结构；数据目录隔离；内嵌 webview 扫码登录；4 标签页共享模板；端口 8790/8791/8792；构建与自检 |
| 起点业务接口 | [agents/qidian-api.md](agents/qidian-api.md) | `/ccauthorweb/` 不需签名；`X-TOKEN`=pubtoken 必须；建书/卷/章节上传；成功码 2000 与 1000000 两套；`removeChpater` 官方拼写 |
| 七猫业务接口 | [agents/qimao-api.md](agents/qimao-api.md) | `sign`+`b-sign` 头（键序关键）；发章必须 V2；40003074 卷兜底；删章仅限最新草稿；连接错误重试 2 次 |

### 通用约定与排障

| 主题 | 文档 | 一句话要点 |
|---|---|---|
| 构建与发布（最高优先级） | [agents/build-release.md](agents/build-release.md) | 本地构建命令；打包缓存预热；macOS/老 Mac 打包要点；版本号规则；Release 附件白名单与 ASCII 命名 |
| 仓库与代码约定 | [agents/repo-conventions.md](agents/repo-conventions.md) | platforms/ 共享层；三种跑法 ROOT 与 `.env` 位置；`.env` 绝不能删；凭证/book_id 不回显；排障通道（app.log/DevTools） |
| 已知坑 | [agents/known-pitfalls.md](agents/known-pitfalls.md) | package.json 被 electron-builder 掏空；pkill 单独跑；单实例锁静默杀；本机打不出 dmg；GitHub 代理/限流；自检竞态 |
