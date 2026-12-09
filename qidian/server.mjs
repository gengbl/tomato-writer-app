#!/usr/bin/env node
/**
 * 起点小说发布工具 —— 控制台版入口。
 *
 * 业务核心在 platforms/shared/appserver.mjs（与七猫 app 共用），这里只提供：
 *   1) 数据目录默认值：本目录下的 data/（不占用番茄的仓库根 .env）
 *   2) 平台模块：platforms/qidian.mjs（扫码登录判定 + 上传骨架）
 * Electron 版（electron/main.mjs）会先注入 __APP_ROOT__ 再 import 本文件。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

globalThis.__APP_ROOT__ ??= path.resolve(path.dirname(fileURLToPath(import.meta.url)), "data");

const { createAppServer } = await import("../platforms/shared/appserver.mjs");
const { createQidianPlatform } = await import("../platforms/qidian.mjs");

createAppServer({
  createPlatform: createQidianPlatform,
  defaultPort: 8791,
  appTitle: "起点小说发布工具",
});
