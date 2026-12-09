#!/usr/bin/env node
/**
 * 打包依赖本地缓存预热 —— 让 electron-builder 构建时「零下载」。
 *
 * 背景（2026-12 实测）：electron-builder 每次构建都会经 @electron/get 取 Electron zip；
 * 即使命中 zip 缓存，校验用的 SHASUMS256.txt 也会每次重新下载（cacheMode Bypass）——
 * 本机直连 GitHub 极慢甚至卡死，导致 win/linux 包越打越慢。
 *
 * 缓存布局（@electron/get，改不了的既定事实）：
 *   zip：~/.cache/electron/<sha256(去掉文件名的URL)>/<electron-vX.Y.Z-<platform>-<arch>.zip>
 *        （URL 目录 = https://github.com/electron/electron/releases/download/vX.Y.Z）
 *   SHASUMS 种子：~/.cache/electron/SHASUMS256.txt-<version>
 *        （electron-builder 的 resolveSeededChecksums 会把它当 inline checksums →
 *          缓存命中时完全离线，不再碰网络。见 app-builder-lib/out/util/electronGet.js）
 *
 * 用法：
 *   node scripts/warm-build-cache.mjs          # 默认走 127.0.0.1:7890 代理下载
 *   HTTPS_PROXY=http://... node scripts/warm-build-cache.mjs   # 覆盖代理
 *   （已缓存的条目会跳过下载，只做校验；可反复执行当「补缓存」用）
 *
 * 覆盖范围：39.8.10（win/linux/mac 当前版）+ 32.3.3（老 Mac 兼容包/E32 自检用）。
 * 升级 electron 版本后重跑一次即可把新版本缓存下来。
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

// 代理必须在 require("@electron/get") 之前设置：ELECTRON_GET_USE_PROXY 在模块加载时读取，
// initializeProxy() 会把 HTTPS_PROXY 转成 global-agent 的 GLOBAL_AGENT_HTTPS_PROXY。
process.env.ELECTRON_GET_USE_PROXY ||= "1";
process.env.HTTPS_PROXY ||= process.env.https_proxy || "http://127.0.0.1:7890";
process.env.HTTP_PROXY ||= process.env.http_proxy || process.env.HTTPS_PROXY;

const { downloadArtifact } = require("@electron/get");

const CACHE_ROOT = process.env.XDG_CACHE_HOME
  ? path.join(process.env.XDG_CACHE_HOME, "electron")
  : path.join(os.homedir(), ".cache", "electron"); // = @electron/get 的 defaultCacheRoot（Linux）

// [version, platform, arch] —— 与 package.json electron 版本、老 Mac 包 Electron 32.3.3 对应
const VERSIONS = ["39.8.10", "32.3.3"];
const TARGETS = [
  ["39.8.10", "linux", "x64"],    // build:app:linux / 三个 app 的 Linux 包
  ["39.8.10", "win32", "x64"],    // build:app:win
  ["39.8.10", "darwin", "arm64"], // build:app:mac:local（Linux 交叉打 mac zip）
  ["39.8.10", "darwin", "x64"],
  ["32.3.3", "darwin", "x64"],    // build:app:mac:legacy:local（老 Mac 10.15 包）
  ["32.3.3", "linux", "x64"],     // E32 自检（/tmp/opencode/e32 跑 Electron 32 验 API 兼容）
];

fs.mkdirSync(CACHE_ROOT, { recursive: true });
console.log(`缓存根：${CACHE_ROOT}`);
console.log(`代理：${process.env.HTTPS_PROXY}（ELECTRON_GET_USE_PROXY=1）\n`);

let ok = 0;
let fail = 0;
for (const [version, platform, arch] of TARGETS) {
  const fileName = `electron-v${version}-${platform}-${arch}.zip`;
  try {
    const p = await downloadArtifact({ version, platform, arch, artifactName: "electron", cacheRoot: CACHE_ROOT });
    const mb = (fs.statSync(p).size / 1048576).toFixed(1);
    console.log(`✅ ${fileName}（${mb} MB）→ ${p}`);
    ok++;
  } catch (e) {
    console.error(`❌ ${fileName}：${e.message}`);
    fail++;
  }
}

// SHASUMS 种子：有它，构建时缓存命中才完全离线（否则每次还要拉一次 SHASUMS256.txt）
for (const version of VERSIONS) {
  const dest = path.join(CACHE_ROOT, `SHASUMS256.txt-${version}`);
  const url = `https://github.com/electron/electron/releases/download/v${version}/SHASUMS256.txt`;
  try {
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
      console.log(`✅ SHASUMS256.txt-${version} 已存在，跳过`);
      continue;
    }
    execFileSync("curl", ["-fsSL", "--connect-timeout", "15", "-x", process.env.HTTPS_PROXY, "-o", dest, url], { stdio: "pipe" });
    console.log(`✅ SHASUMS256.txt-${version} 已种子（${fs.statSync(dest).size} B）`);
  } catch (e) {
    console.error(`❌ SHASUMS256.txt-${version}：${e.message}（zip 缓存仍有效，只是校验时要联网）`);
  }
}

console.log(fail ? `\n预热完成但有 ${fail} 项失败（可重试；失败项构建时会现场下载）` : `\n预热完成：${ok} 个 zip 全部就位，构建零下载 ✅`);
process.exit(fail ? 1 : 0);
