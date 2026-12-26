# 构建与发布

> 从 AGENTS.md 拆出的功能点材料（2026-12-26）。AGENTS.md 只保留功能引用索引；改本功能先读这里，改完同步更新本文档。

## 构建与发布（最高优先级，务必遵守）

1. **GitHub 上只在打标签时构建。** `.github/workflows/build.yml` 的触发条件只有 `push tags: v*` 和 `workflow_dispatch`——推代码（main / PR）**不触发打包**。因此平时推 `main` 只同步源码，不会跑 CI、不产生产物。
2. **构建一律优先本地。** 日常验证、试打包都在本机做（产物在 `dist-app/`，已被 `.gitignore` 排除，不入库）。CI 只用于发版时产出 Windows/Linux 正式版。
3. **改完代码就本地打包**（不用等指令）：每次功能改动或修复验证通过后，立刻 `npm run build:app:win` + `npm run build:app:linux` 重打两个包（版本号不动），再对新 AppImage 跑一次 `TOMATO_SELFTEST` 自检确认打包版可用。
4. **提交 / 推送 / 打标签要等指令。** 只有 GitHub 发版（打 `v*` 标签）必须用户明确下达指令；打标签前才允许升版本号。日常改代码 + 本地打包都不提交、不推送、不打标签。

### 本地构建命令

```bash
npm run build:app:win     # → dist-app/tomato-writer-app-<版本>.exe（Windows portable）
npm run build:app:linux   # → dist-app/tomato-writer-app-<版本>.AppImage（Linux）
npm run build:app:mac     # dmg（arm64 + x64）——只能在 macOS 上跑（dmg 要 hdiutil），CI 用这条
npm run build:app:mac:local # 本机（Linux）交叉打 mac 包：只能出 zip，→ dist-app/tomato-writer-app-<版本>-<arch>.zip
npm run build:app:mac:legacy # 老 Mac 兼容包 dmg（x64，macOS 10.15+）——只能在 macOS 上跑，CI build-macos-legacy 用这条
npm run build:app:mac:legacy:local # 本机交叉打老 Mac 包：zip → tomato-writer-app-<版本>-x64-macos10.15.zip
npm run build:exe         # 备用控制台版单文件 exe（bun，需 /tmp/opencode/bun-tool 的 bun）
```

**打包缓存预热（`npm run build:cache:warm`，2026-12 加）**：electron-builder 每次构建经 @electron/get 取 Electron zip，且**即使命中 zip 缓存，校验用的 SHASUMS256.txt 也会每次重新下载**（cacheMode Bypass）；本机直连 GitHub 极慢甚至卡死（实测：qimao win/linux 构建在死连接上卡 7 分钟+，进程 CPU≈0）。`scripts/warm-build-cache.mjs` 把所有打包要用的 Electron zip 预缓存到 @electron/get 的固定布局 `~/.cache/electron/<sha256(URL去文件名)>/<zip名>`（39.8.10 的 win32-x64/linux-x64/darwin-arm64/darwin-x64 + 老 Mac 包/E32 自检用的 32.3.3 darwin-x64/linux-x64），并把 `SHASUMS256.txt-<版本>` 种子放到缓存根（electron-builder 的 resolveSeededChecksums 会当 inline checksums → 缓存命中时**完全离线**）。**下载默认走 `127.0.0.1:7890` 代理**（`ELECTRON_GET_USE_PROXY=1` + `HTTPS_PROXY`，可用环境变量覆盖；升级 electron 版本后重跑一次）。工具链缓存（7zip/nsis/appimage/winCodeSign）在 `~/.cache/electron-builder/`，早已就位。注意：`~/.cache/electron/` **根目录**下的散落 zip 不会被当缓存（布局必须是 hash 子目录），别手动往里丢文件。

**macOS 打包要点**：

- `package.json` 里 `mac.target = dmg(arm64,x64)`、`artifactName = tomato-writer-app-${version}-${arch}.${ext}`（ASCII）、`identity: null`（无证书，明确跳过签名；Linux 上也只支持 skip）
- **CI（mac runner）打 dmg 时覆盖成 ad-hoc 签名**：`--config.mac.identity=-`（本机装的 electron-builder 26.18 已支持：`identity: "-"` 走 ad-hoc 分支，见 `app-builder-lib/out/mac/MacTargetHelper.js`；实测 `yargs` 只认 `identity=-`，中间**不能加空格**，`identity -` 会被解析成 `true`）。未签名包在 Apple Silicon 上下载后报「已损坏，应移到废纸篓」（右键打开也救不了，arm64 内核必须有效签名），ad-hoc 可绕开；默认 entitlements 模板已含 `disable-library-validation`，与 hardenedRuntime 默认值兼容。`build.yml` 里该步失败会 `||` 回退成完全未签名打包，保证 Release 一定有产物；本机 Linux 交叉包仍走 `identity: null`（Linux 上没有 codesign）。**此改动只能在 CI（打标签）时生效验证，本机无法验证签名**
- **dmg 只能在 macOS 上打**：本机 Linux 交叉打包只有 `zip` / `dir` 可用（`--mac zip --arm64`），产物是可用的 `.app` 压缩包，但 Release 附件用 CI（`build-macos` job，`macos-latest`）打的 dmg
- 本机打的 mac 包**只能验证包结构**（`unzip -Z` 看可执行位、`Contents/Info.plist`、`app.asar` 里含最新代码），不能在 Linux 上运行；界面与登录必须在真 Mac 上验证
- 未签名：Mac 首次打开要右键「打开」（或 `xattr -dr com.apple.quarantine`），说明文档里已写明
- 下载 Electron darwin 包偶发 600s 超时（`Timeout awaiting 'request'`），重跑同一条命令即可
- **老 Mac 兼容包（macOS 10.15 Catalina）**：Electron ≥33 不再支持 10.15（Chromium 上游砍的，跑起来缺 `UniformTypeIdentifiers` 直接 dyld 崩）、≥38 要求 macOS 12。老包固定 **Electron 32.3.3**（最后支持 10.15 的大版本），通过 CLI `--config.electronVersion=32.3.3` 覆盖，**不改仓库依赖**；只打 x64（10.15 没有 Apple Silicon）；产物名带 `macos10.15` 与新包区分（`tomato-writer-app-<版本>-x64-macos10.15.zip/.dmg`）。**不在 CI 构建**（v0.1.6 起移除 `build-macos-legacy` job：CI 上该 job 因 npm 脚本缺 `--publish never` 触发隐式 publish 失败，见 `agents/known-pitfalls.md`；要发老包就在 macOS 本机 `npm run build:app:mac:legacy` 出 dmg 后**手动上传 Release**，KEEP 白名单里保留了该项防误删）。本机 Linux 只能打 zip（`build:app:mac:legacy:local`）。本机验证法：`/tmp/opencode/e32` 里 `npm i electron@32.3.3`（install script 被拦就手动 `node node_modules/electron/install.js`），用它的 `electron --no-sandbox <仓库>` 跑 `TOMATO_SELFTEST`——Electron 32 的 Linux 二进制能验证主进程/前端 API 兼容性（mac 上真实运行仍需实机）
- **数据目录按平台分流**（`electron/main.mjs`）：Win/Linux = 程序所在目录（AppImage 用 `APPIMAGE`）；macOS = `app.getPath("appData")/tomato-writer`（`.app` 内部会被更新覆盖、且不是「程序旁边」），首次运行要 `mkdirSync(DATA_DIR)`

产物命名统一 `tomato-writer-app-<版本号>.exe` / `.AppImage`：只用 ASCII，不要中文文件名（Release/网盘附件名会被非 ASCII 弄坏）。

使用说明的唯一正本是仓库根目录的 `使用说明.md`（入库）：改功能要同步更新它；**改完跑 `npm run sync:guide`**（重新生成代码内嵌兜底 `guide-md.mjs`，app 的 ⑤ 使用说明 tab 用，见 `agents/guide-tab.md`；`node scripts/sync-guide.mjs --check` 校验一致性）；本地打包随包分发时 `cp 使用说明.md dist-app/`。**PDF 不再单独生成**（2026-12-26 用户：app 内嵌 ⑤ tab 就够了；dist-app/使用说明.pdf 是历史产物）。

### 版本号规则

**只有要发布 GitHub 版本时才改版本号**（改 `package.json` + `package-lock.json`），平时改代码、本地打包都保持当前版本号不动——本地临时包就用上一个已发布版本号命名，不要自己升 patch 号。

### 发布（仅在用户明确要求时）

- 仓库内容：源码 + `使用说明.md`（入库，因为 GitHub Release 附件要用它）+ 工作流；不上传 `node_modules/`、`dist/`、`dist-app/`、`使用说明.pdf`、`*.zip`、`.env`
- Release 附件 = 三个 app 同一 Release：番茄 `tomato-writer-app-<版本>.exe` + `.AppImage` + `-arm64.dmg` + `-x64.dmg` + `-x64-macos10.15.dmg`（老 Mac 兼容包）、起点 `qidian-writer-app-<版本>.exe/.AppImage/-arm64.dmg/-x64.dmg`、七猫 `qimao-writer-app-<版本>.exe/.AppImage/-arm64.dmg/-x64.dmg` + `tomato-writer-guide.md`（由仓库根的 `使用说明.md` 复制而来，**附件名必须 ASCII**：实测中文附件名会被 GitHub 弄成 `default.md`）；CI 三个构建 job 各打番茄+起点+七猫（起点/七猫 `--config <app>/builder.json`，构建前 `git checkout -- package.json` 防掏空），macOS 沿用 ad-hoc 签名+未签名回退；release job 必须 `actions/checkout`，否则工作区里没有 `使用说明.md`；`build.yml` 的 Release 附件白名单（`KEEP` 数组）要同步加新平台的产物，否则多余附件会被那步兜底删掉
- 流程：改 `package.json` 版本（同步 `package-lock.json`）→ commit → `git push origin main`（不触发 CI）→ `git tag vX.Y.Z && git push origin vX.Y.Z`（这一步才触发 GitHub 构建 + 建 Release）
- 本机推送需绕过坏掉的隧道：仓库已配 `core.sshCommand = "ssh -o ProxyCommand=none"`，手动推送用 `GIT_SSH_COMMAND="ssh -o ProxyCommand=none" git push ...`
