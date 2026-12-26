# 已知坑

> 从 AGENTS.md 拆出的功能点材料（2026-12-26）。AGENTS.md 只保留功能引用索引；改本功能先读这里，改完同步更新本文档。

## 已知坑

- 本机 npm 会拦 install scripts，装 electron 二进制要手动跑 `node node_modules/electron/install.js`
- **electron-builder 打起点/七猫包（`--config qidian|qimao/builder.json`）可能把根 `package.json` 掏空**：`scripts`/`devDependencies`/`build` 段被删、`main` 被改写成对应 app 的入口（源头是 `app-builder-lib/out/fileTransformer.js` 的 `modifyMainPackageJson` 合并 `extraMetadata` + `cleanupPackageJson` 删字段，实测某次 qimao win 构建写回了源文件）。**构建前 `cp package.json /tmp/opencode/package.json.good`，构建后比对 md5 + 查 `scripts` 数/`build` 段/`main`**；被掏空就从 git 恢复再补回未提交的脚本。**更隐蔽的坑：掏空后从 git HEAD 恢复会丢「未提交」的修复**——`build.files` 里的 `platforms/**` 一直没提交，恢复成 HEAD 版（无 `platforms/**`）后番茄包启动即 `ERR_MODULE_NOT_FOUND: platforms/shared/errors.mjs`（asar 里根本没有 platforms/）。已补回并重打；`platforms/`、`qidian/`、`qimao/` 目前都未跟踪，**下次提交务必带上 `package.json` 的 `platforms/**` 与全部新文件**
- 跑 Electron 需要 `--no-sandbox`；旧的 AppImage 残留进程会持单实例锁导致新实例静默退出（`pkill -f "[t]omato-writer"`）。注意 pkill 要和启动/构建命令**分成两条命令**跑：同一条命令的命令行里含 `tomato-writer`，`pkill -f` 会把执行命令的 shell 自己杀掉。同理 `pkill -f "[s]erver[.]mjs"` 与 `node --check server.mjs` 写在同一条命令里也会被杀（命令行里出现了 `server.mjs` 字样）——**pkill 一律单独一条**，查残留用 `pgrep -fa "[s]erve[r].mjs"`。另一个坑：**electron-builder 打包进行中也不能 pkill `[t]omato-writer`**——打包子进程（压缩 `tomato-writer-app-*.zip` 等）命令行同样命中，会把正在跑的打包 kill 掉（exit 143）；要清 AppImage 残留就在打包间隙做
- **连续跑多个 `TOMATO_SELFTEST` 要一次一个进程、确认上一个已退出**：上一个实例还没完全退出时，下一个会被单实例锁静默杀掉——日志里连「番茄发布工具已启动」都没有，容易误判成「代码在这个 Electron 版本下挂了」（E32 下 publish/volumes 曾这样假 FAIL，重跑即 PASS）
- **打包版冒烟跑 `./dist-app/linux-unpacked/tomato-writer-web`，ROOT=exeDir=`linux-unpacked/`，那里没有 `.env`** → 涉及真接口的断言会走鉴权错误分支（假流式部分照常 PASS，容易误以为「全过=真链路也过」）。要验真链路先 `ln -sf ../.env dist-app/linux-unpacked/.env`（别动 `dist-app/.env` 本体；**每次重打包该目录被重建，软链要重做**）。**用户开着正式实例（AppImage/exe）时，任何冒烟（含开发版 `npx electron`）会被单实例锁 + 8790 端口检测静默杀掉（日志全空、exit 0/2 都出现过）** → 一律加 `PORT=87xx --user-data-dir=/tmp/opencode/e-xxx` 再跑
- **本机打不出 dmg**：electron-builder 的 dmg 图标要 macOS 的 `sips`，Linux 报 `⨯ sips process failed ENOENT`。本地 mac 包一律用 zip（`build:app:mac:local`=arm64、`build:app:mac:legacy:local`=老 mac 10.15），dmg 只在 CI 的 macos runner 上生成。另注意普通 Intel mac zip 要单独 `npx electron-builder --mac zip --x64`——上面两个脚本都不含它，漏跑会留着**旧代码的 x64.zip**（用时间戳核对）
- 番茄登录 Cookie 会过期（`.env` 里的 `TOMATO_COOKIE`），过期时接口报鉴权错，需重新走内嵌扫码登录
- 番茄 `code=-2 参数有误` = 必填参数缺失或格式不对（例：建书省略 `thumb_uri` 就这样报）。查这类问题别靠真建书试错，用**安全探测法**：`book_name` 填账号里已存在的书名 → 参数过关番茄回 `-2006 该书名已存在`（不会真建出书），回 `-2` 说明参数本身有问题
- 中文文件名会被 GitHub Release 附件名啃坏：`使用说明.md` 作为附件会变成 `default.md`（产物名同理），所以附件一律 ASCII（`tomato-writer-guide.md`）
- `softprops/action-gh-release` 的 `preremove: true` 清不掉「改名之前」的旧附件（实测 `default.md` 仍在），`build.yml` 里有个「删除不在白名单里的 Release 附件」步骤用 `secrets.GITHUB_TOKEN` 兜底删
- **electron-builder 在 git tag 上会触发「隐式 publish」**（v26：`Implicit publishing triggered by git tag`），要 GitHub token，CI 步骤里没给 `GH_TOKEN` 就 `⨯ GitHub Personal Access Token is not set` 退出 1——**产物其实已经打完了**，而且 `||` 回退分支会被误报成「签名失败」（v0.1.6 的 build-macos-legacy 就是这么挂的）。CI 里所有 electron-builder 调用必须显式 `--publish never`（npm 脚本 `build:app:*` 没带，`build.yml` 的 build-macos 步骤用 npx 手写了 `--publish never`）
- 本机 `api.github.com` 匿名访问限流很凶（轮询几次就 403），查 CI 状态要节制次数，或改看网页 HTML / `releases/download/...` 探测（302/200 = 附件在）。**GitHub 直连偶发全超时（curl 返回 `000`）时走代理**：`curl -x http://127.0.0.1:7890 -L ...`（实测下载 Release 附件 `guide.md` 走代理 200 直连超时）。git 推送仍是反着来——要 `ProxyCommand=none` 绕开代理
- `npx electron` 跑 `TOMATO_SELFTEST` 时**退出码不可靠**（断言 FAIL 也可能返回 0），判断结果要看日志里的 `[selftest] 结果：PASS/FAIL` 行
- `books` 自检会被「启动时已登录 → 主动加载书籍列表」的真实请求覆盖假数据，所以自检里先等 `msg-novels` 出结果再 mock（这是自检竞态，不是应用 bug）
