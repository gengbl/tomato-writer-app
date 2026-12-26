# GitHub 新版本检测

> 从 AGENTS.md 拆出的功能点材料（2026-12-26）。AGENTS.md 只保留功能引用索引；改本功能先读这里，改完同步更新本文档。

## GitHub 新版本检测

- 后端 `GET /api/update-check`（`server.mjs`）：转发 `https://api.github.com/repos/<UPDATE_REPO>/releases/latest`；`UPDATE_REPO` 常量 `gengbl/tomato-writer-app`（env `TOMATO_UPDATE_REPO` 可覆盖）。`AbortController` 12s 超时；结果缓存 10 分钟（本机匿名访问 GitHub API 限流凶），界面手动点按钮带 `?force=1` 跳过缓存。**任何失败都回 `{ok:false,error}` JSON，不抛错**；仓库无 Release 回 404 → `{ok:true, latest:null, note}`。
- **版本号 `APP_VERSION` 读「server.mjs 同目录的 package.json」**，不能用 ROOT（打包版 ROOT=`dist-app`，package.json 在 asar 内与 server.mjs 同目录）。比较用 `cmpVersion()`（去 `v` 前缀的点分数字）。
- 前端：「🔄 检测更新」按钮 + `#st-update` 结果文案在**顶部标题行**（`title-row` flex，与 `<h1>` 同行，任何标签页都可见；文案按状态配 `.new/.ok/.bad` 配色）；`checkUpdate(silent)` 一个函数两用——手动（显示所有结果）/ **启动自动检查**（init 里 `window.__updateAutoChecked = true;` + `checkUpdate(true)`，放在 IIFE **最前面**，别放在 `await loadStatus()` 之后——那个要等番茄接口，慢且受自检竞态影响；只有 hasUpdate 才显示并加 `.blink` 闪烁提示，最新/失败都不占提示位；手动模式不加 blink）。下载走 `window.open(发布页 URL)`（主进程 `setWindowOpenHandler` 交系统浏览器）。
- **自动下载新版使用说明**：检测到新版本时服务端把该版 Release 的 `*.md` 附件（优先名字含 guide）存到 `<ROOT>/新版本使用说明-<tag>.md`（已存在则跳过），返回 `guideFile`；失败返回 `guideError`（前端提示「可在发布页手动下载」，不影响新版本提示）。**下载通道两条**：① `api.github.com/repos/<repo>/releases/assets/<id>`（`Accept: application/octet-stream`，实测本机 release 直链 `objects.githubusercontent.com` 超时而这条 1.7s 过）② `browser_download_url` 兜底；单条 30s 超时。验证法：临时目录复制 `server.mjs` + 小版本号 `package.json`（如 0.0.1）+ symlink `node_modules`，`curl /api/update-check?force=1` 看 `guideFile`（不依赖真发新版）。
- 自检：`TOMATO_SELFTEST=update` —— 假 `window.api` 断言「新版本/最新/失败」三种文案、「有新版本才有链接」、点链接调用 `window.open`（桩捕获）、**guideFile 提示（含文件名 + title=完整路径）与 guideError 提示**、静默模式只提示新版本、失败静默无提示、**静默有新版本时 `#st-update` 带 `.blink` 而手动不带**、**`window.__updateAutoChecked` 标记证明启动自动检查已触发**；再真调 `/api/update-check` 只断言**返回形态**（`ok` 布尔 + `current` == `app.getVersion()`），不依赖 GitHub 是否限流。
