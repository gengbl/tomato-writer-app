#!/usr/bin/env node
/**
 * 番茄小说发布 Web 工具 —— 零第三方依赖的本地服务。
 *
 * 用法：node web/server.mjs   →   http://127.0.0.1:8790
 *
 * 功能：Token 状态/刷新、书籍列表、建书、按 articlewriter 约定从书目录加载章节、批量发布章节、章节核验。
 * 鉴权与请求格式与 src/tomato/client.ts 完全一致（Cookie + X-Secsdk-Csrf-Token，
 * GET 走 query / POST 走 x-www-form-urlencoded，公共参数 aid=2503&app_name=muye_novel）。
 * .env 每次请求都重新读取，刷新 Token 后立即生效。
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { marked } from "marked"; // 使用说明 Markdown → HTML（GET /api/guide，⑤ 使用说明 tab）
import { GUIDE_MD } from "./guide-md.mjs"; // 使用说明的代码层内嵌兜底（npm run sync:guide 从 使用说明.md 生成）
import { AppError } from "./platforms/shared/errors.mjs";
import {
  chapterCore,
  htmlToParas,
  safeFileName,
  chapterNumOf,
  textToDocx,
  mdToHtml,
  browseDir,
  bookChaptersPayload,
} from "./platforms/shared/book.mjs";
import { createNdjson } from "./platforms/shared/stream.mjs";
import { createTomatoPlatform, TomatoApiError } from "./platforms/tomato.mjs";

// 打包成单文件 exe 时（web/build/entry.mjs）__APP_ROOT__ 被设为 exe 所在目录，.env 等数据文件放 exe 旁边；
// 直接 node 跑源码时保持原行为（.env 在仓库根目录）
const ROOT = globalThis.__APP_ROOT__ ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = path.join(ROOT, ".env");
// 番茄接口调用诊断日志（打包版没有控制台，出错时靠这个文件排查）：与 .env 同目录
const LOG_FILE = path.join(ROOT, "app.log");
function logApp(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(" ")}`;
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch { /* 日志写不进去不影响功能 */ }
  console.log(line);
}

// —— GitHub 新版本检测 ——
// 版本号读「server.mjs 同目录的 package.json」（不能用 ROOT：打包版 ROOT=dist-app，package.json 在 asar 内与 server.mjs 同目录）
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8"));
    return String(pkg.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();
const UPDATE_REPO = process.env.TOMATO_UPDATE_REPO || "gengbl/tomato-writer-app";
// 点分数字版本比较：a>b 回 1、相等 0、a<b 回 -1（去掉 v 前缀；非数字段按 0 处理）
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
let updateCache = null; // { at, data }：GitHub 匿名限流很凶，10 分钟内复用结果（界面「检测更新」带 force=1 可跳过）
// 检测到新版本时自动把该版 Release 的使用说明附件存到程序目录（小文件，下载失败不影响「有新版本」提示）。
// 两条通道：① asset API（走 api.github.com，实测国内网络比 release 直链稳）② browser_download_url 兜底
async function downloadUpdateGuide(asset, tag) {
  const file = path.join(ROOT, `新版本使用说明-${tag}.md`);
  if (fs.existsSync(file)) return { file };
  const tries = [];
  if (asset.id) tries.push({ url: `https://api.github.com/repos/${UPDATE_REPO}/releases/assets/${asset.id}`, extra: { Accept: "application/octet-stream" } });
  if (asset.browser_download_url) tries.push({ url: String(asset.browser_download_url), extra: {} });
  let lastErr = "没有可用的下载链接";
  for (const t of tries) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30000);
    try {
      const res = await fetch(t.url, { signal: ac.signal, headers: { "User-Agent": "tomato-writer-app", ...t.extra } });
      if (!res.ok) { lastErr = `GitHub 返回 HTTP ${res.status}`; continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 5 * 1024 * 1024) { lastErr = "使用说明文件异常（空或过大）"; continue; }
      fs.writeFileSync(file, buf);
      return { file };
    } catch (e) {
      lastErr = e && e.name === "AbortError" ? "下载使用说明超时" : `下载使用说明失败：${e && e.message ? e.message : e}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { error: lastErr };
}
async function checkGitHubUpdate(force = false) {
  if (!force && updateCache && Date.now() - updateCache.at < 10 * 60 * 1000) return updateCache.data;
  let data;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  try {
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      signal: ac.signal,
      headers: { "User-Agent": "tomato-writer-app", Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) {
      data = { ok: true, current: APP_VERSION, latest: null, hasUpdate: false, note: "GitHub 上还没有发布过版本" };
    } else if (!res.ok) {
      data = { ok: false, current: APP_VERSION, error: `GitHub 返回 HTTP ${res.status}（可能触发匿名限流，稍后再试）` };
    } else {
      const j = await res.json();
      const tag = String(j.tag_name || "");
      const ver = tag.replace(/^v/i, "");
      data = {
        ok: true,
        current: APP_VERSION,
        latest: tag,
        latestVer: ver,
        hasUpdate: Boolean(ver) && cmpVersion(ver, APP_VERSION) > 0,
        name: String(j.name || tag),
        url: String(j.html_url || `https://github.com/${UPDATE_REPO}/releases`),
        published: String(j.published_at || ""),
        assets: (Array.isArray(j.assets) ? j.assets : []).map((a) => ({ name: String(a.name), url: String(a.browser_download_url || "") })),
      };
      // 有新版本 → 把该版使用说明附件（Release 里的 *.md，优先名字含 guide 的）下载到程序目录，用户下载新版时一起能看
      if (data.hasUpdate) {
        const mds = (Array.isArray(j.assets) ? j.assets : []).filter((a) => /\.md$/i.test(String(a.name || "")) && a.browser_download_url);
        const g = mds.find((a) => /guide/i.test(String(a.name))) || mds[0];
        if (g) {
          const dl = await downloadUpdateGuide(g, tag);
          if (dl.file) data.guideFile = dl.file;
          else data.guideError = dl.error;
        }
      }
    }
  } catch (e) {
    data = { ok: false, current: APP_VERSION, error: e && e.name === "AbortError" ? "连接 GitHub 超时" : `GitHub 检测失败：${e && e.message ? e.message : e}` };
  } finally {
    clearTimeout(timer);
  }
  updateCache = { at: Date.now(), data };
  return data;
}

// 前端状态记忆（上次使用的书目录等），JSON：{ bookDir }
const STATE_FILE = path.join(ROOT, "web-state.json");
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}
function saveState(patch) {
  const next = { ...loadState(), ...patch };
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + "\n");
  return next;
}
const PORT = Number(process.env.PORT || 8790);

// 番茄平台适配层（接口客户端 / 卷对照 / 章节 / 发布前检都在 platforms/tomato.mjs）。
// loadEnv / saveEnvKey / logApp 都是函数声明（已提升），这里可以直接拿到引用；LOG_FILE 是
// 顶层 const，必须等它初始化完再实例化，所以放在文件靠前但 LOG_FILE 之后的位置。
const tomato = createTomatoPlatform({
  loadEnv,
  saveEnvKey,
  removeEnvKey,
  log: logApp,
  logFile: LOG_FILE,
});

// ---------- .env 读写（值可能含分号，必须按第一个 = 切分） ----------

function loadEnv() {
  const env = {};
  if (!fs.existsSync(ENV_FILE)) return env;
  for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
      v = v.slice(1, -1);
    env[line.slice(0, i).trim()] = v;
  }
  return env;
}

function saveEnvKey(key, value) {
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
  const line = `${key}=${value}`;
  const next = text.replace(new RegExp(`^${key}=.*$`, "m"), line);
  if (next !== text) {
    fs.writeFileSync(ENV_FILE, next);
    return;
  }
  // 键不存在则追加到文件末尾
  const prefix = text && !text.endsWith("\n") ? text + "\n" : text;
  fs.writeFileSync(ENV_FILE, prefix + line + "\n");
}

function removeEnvKey(key) {
  if (!fs.existsSync(ENV_FILE)) return;
  const text = fs.readFileSync(ENV_FILE, "utf8");
  fs.writeFileSync(ENV_FILE, text.replace(new RegExp(`^${key}=.*\\n?`, "m"), ""));
}

function saveCsrfToken(token) {
  saveEnvKey("TOMATO_CSRF_TOKEN", token);
}

// 番茄接口客户端 / CSRF 刷新已迁到 platforms/tomato.mjs（createTomatoPlatform），
// 这里只保留 Electron 注入登录会话要用的 Cookie 读取口。
// 供 Electron 注入登录会话用（已登录启动时把 .env 的 Cookie 补进内嵌页会话）
globalThis.__GET_COOKIE__ = () => loadEnv().TOMATO_COOKIE ?? "";

// ---------- 番茄登录（弹系统 Chrome 窗口扫码，自动收 Cookie + 签发 Token） ----------
// iframe 嵌不了番茄登录页（跨域读不到 Cookie），所以本地起一个真实浏览器窗口：
// 用户扫码 → 页面跳回 writer 主域 → 从浏览器提取 fanqienovel.com 域 Cookie
// → issueCsrf 试签发（成功即证明登录有效）→ 写 .env → 关浏览器。

// 自动探测浏览器：CHROME_PATH 环境变量优先，否则按平台找常见安装路径（Windows 上 Edge 一般预装）
function browserCandidates() {
  if (process.platform === "win32") {
    const pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432].filter(Boolean);
    const list = [];
    for (const p of pf) list.push(path.join(p, "Google", "Chrome", "Application", "chrome.exe"));
    if (process.env.LOCALAPPDATA) list.push(path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"));
    for (const p of pf) list.push(path.join(p, "Microsoft", "Edge", "Application", "msedge.exe"));
    return list;
  }
  if (process.platform === "darwin")
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  return [
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/snap/bin/chromium",
  ];
}
function findBrowser() {
  const envPath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  return browserCandidates().find((p) => p && fs.existsSync(p)) ?? null;
}

const LOGIN_URL = `${tomato.BASE}/main/writer/`;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

let login = { phase: "idle", message: "", result: null, error: null, diag: null }; // idle | waiting | saving | done | error
let loginDriver = null; // 当前登录驱动（puppeteer 外部浏览器 / Electron 应用内窗口）
let loginTimer = null;
let loginChecking = false;

function stopLoginTimer() {
  if (loginTimer) clearInterval(loginTimer);
  loginTimer = null;
}

function removeUserDataDir(dir) {
  // Chrome 退出瞬间可能仍在写 profile，rmSync 会撞 ENOTEMPTY/EBUSY；
  // 隔 500ms 重试几次，仍失败就留到 /tmp 由系统清理（绝不能让异常抛出）
  const attempt = (left) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      if (left > 0) setTimeout(() => attempt(left - 1), 500).unref?.();
    }
  };
  attempt(6);
}

function cleanupLogin() {
  stopLoginTimer();
  const d = loginDriver;
  loginDriver = null;
  if (d) try { d.close(); } catch { /* 收尾异常不外抛 */ }
}

function finishLogin(result, error) {
  cleanupLogin();
  login = result
    ? { phase: "done", message: "登录成功，Cookie 与 Token 已写入 .env", result, error: null }
    : { phase: "error", message: "", result: null, error: error || "登录失败" };
}

// 登录驱动接口：open(登录页URL) / alive() / currentUrl() / cookies()→Cookie串或null / close()
// 默认实现：puppeteer-core 驱动外部 Chrome/Edge（控制台版用）；
// Electron 版通过 globalThis.__LOGIN_DRIVER__ 注入应用内窗口驱动，登录不出应用窗口。
function createPuppeteerDriver() {
  let browser = null;
  let page = null;
  let userDataDir = null;
  return {
    async open(loginUrl) {
      const chrome = findBrowser();
      if (!chrome)
        throw new TomatoApiError(-1, "找不到 Chrome/Edge：请安装其一，或设置环境变量 CHROME_PATH 指向浏览器可执行文件");
      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-login-"));
      try {
        browser = await puppeteer.launch({
          executablePath: chrome,
          headless: false,
          userDataDir,
          args: ["--no-first-run", "--no-default-browser-check", "--window-size=1100,820"],
        });
      } catch (e) {
        this.close();
        throw new TomatoApiError(-1, `浏览器启动失败：${e.message}`);
      }
      page = await browser.newPage();
      await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    },
    alive: () => Boolean(browser && browser.connected),
    currentUrl: () => {
      try {
        return page ? page.url() : null;
      } catch {
        return null;
      }
    },
    async cookies() {
      if (!browser) return null;
      const cs = await browser.cookies(tomato.BASE);
      return cs.length ? cs.map((c) => `${c.name}=${c.value}`).join("; ") : null;
    },
    close() {
      if (browser) browser.close().catch(() => {});
      browser = null;
      page = null;
      if (userDataDir) {
        removeUserDataDir(userDataDir);
        userDataDir = null;
      }
    },
  };
}

async function startLogin() {
  if (login.phase === "waiting" || login.phase === "saving")
    throw new TomatoApiError(-2, "已有登录流程在进行中");
  const driver = globalThis.__LOGIN_DRIVER__ ? globalThis.__LOGIN_DRIVER__() : createPuppeteerDriver();
  await driver.open(LOGIN_URL); // 驱动内部错误自行带 TomatoApiError 语义抛出
  loginDriver = driver;
  login = { phase: "waiting", message: "登录窗口已打开，请扫码登录…", result: null, error: null, diag: null };

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  loginTimer = setInterval(async () => {
    try {
      if (loginChecking || login.phase !== "waiting") return;
      if (!driver.alive()) {
        finishLogin(null, "登录窗口已关闭，登录取消");
        return;
      }
      if (Date.now() > deadline) {
        finishLogin(null, "等待扫码超时（5 分钟），请重试");
        return;
      }
      const url = await driver.currentUrl();
      // SSO 跳转期间 URL 不在主域，不探测；回到 writer 主域后才开始验证
      if (!url || !url.startsWith(tomato.BASE)) {
        login.diag = `当前登录页地址：${url || "未知"}（尚未回到番茄主域）`;
        return;
      }
      const cookieStr = await driver.cookies();
      if (!cookieStr) return;
      // 关键判定：必须出现会话 Cookie sessionid / sessionid_ss（匿名访问只有 ttwid/serial_uuid
      // 等跟踪 Cookie；且实测 issueCsrf 对匿名会话也签发 Token，不能拿「签发成功」当登录依据）
      if (!/sessionid(_ss)?=/.test(cookieStr)) {
        // 诊断：只报 Cookie 数量与是否拿到登录会话，不列出 Cookie 名/值
        login.diag = `登录页已加载，会话 Cookie ${cookieStr.split(";").length} 个（还没拿到登录会话，请继续扫码）`;
        return;
      }
      loginChecking = true;
      try {
        // 试签发 CSRF Token：成功即证明 Cookie 是有效登录态（先验证、后写盘）
        const r = await tomato.issueCsrf(cookieStr);
        try {
          saveEnvKey("TOMATO_COOKIE", cookieStr);
          saveCsrfToken(r.token);
        } catch (e2) {
          // 写盘失败必须明说，否则界面上永远「等待扫码」、Cookie 永远缺失
          finishLogin(null, `登录成功，但写入 .env 失败（路径 ${ENV_FILE}）：${e2.message}`);
          return;
        }
        finishLogin({
          ok: true,
          hours: r.hours,
          cookies: cookieStr.split("; ").length, // 只报数量，Cookie / Token 内容不进界面与日志
        });
      } catch (e) {
        // 签发失败常见于登录跳转链中 Cookie 尚未写全；记录诊断并继续重试，界面可见
        login.diag = `已检测到登录 Cookie，但 Token 签发失败（重试中）：${e.message}`;
        console.log(`[login] ${login.diag}`);
      } finally {
        loginChecking = false;
      }
    } catch (e) {
      // 轮询里的任何意外都不应拖垮服务；窗口没了就按取消收尾
      if (login.phase === "waiting" || login.phase === "saving")
        finishLogin(null, `登录流程异常：${e.message}`);
    }
  }, 2500);
}

function cancelLogin() {
  if (login.phase !== "waiting" && login.phase !== "saving")
    throw new TomatoApiError(-2, "当前没有进行中的登录流程");
  finishLogin(null, "已手动取消登录");
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanupLogin();
    process.exit(0);
  });
}

// 本地书稿解析（目录/卷/章节扫描、md/txt/docx 读取、md→HTML、docx 生成）统一在
// platforms/shared/book.mjs —— 番茄 / 起点 / 七猫三个平台共用，这里不再重复实现。

// 番茄端的卷 / 章节 / 卷对照 / 发布前检已迁到 platforms/tomato.mjs（createTomatoPlatform）。

// 通用等待：连续请求之间稍作间隔（下载章节 120ms、上传章节按界面配的 gap_sec），两条链共用
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP 路由 ----------

function json(res, status, obj) {
  const body = JSON.stringify(obj, null, 1);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new TomatoApiError(-2, "请求体不是合法 JSON");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    // 静态页面
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(globalThis.__INDEX_HTML__ ?? fs.readFileSync(path.join(__dirname(), "index.html")));
      return;
    }
    // 共享前端模块：浏览/加载章节逻辑（三 app 同源；单文件 exe 打包时经 __BOOKBROWSE_JS__ 内嵌注入）
    if (req.method === "GET" && url.pathname === "/shared/bookbrowse.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(globalThis.__BOOKBROWSE_JS__ ?? fs.readFileSync(path.join(__dirname(), "platforms/shared/bookbrowse.js")));
      return;
    }
    // 使用说明（⑤ tab）：marked 渲染 HTML。文件优先（开发版改 使用说明.md 即时生效；打包版读 asar 内
    // 副本，build.files 已含），文件缺失回落代码层内嵌的 GUIDE_MD（guide-md.mjs）——保证单独运行 app 也能显示
    if (req.method === "GET" && url.pathname === "/api/guide") {
      try {
        let md;
        try {
          md = fs.readFileSync(path.join(__dirname(), "使用说明.md"), "utf8");
        } catch {
          md = GUIDE_MD;
        }
        json(res, 200, { html: marked.parse(md) });
      } catch (e) {
        json(res, 500, { error: `使用说明加载失败：${e.message}` });
      }
      return;
    }

    switch (`${req.method} ${url.pathname}`) {
      // Token / Cookie 状态 + 建书额度预检
      case "GET /api/status": {
        const env = loadEnv();
        let check = null;
        try {
          check = await tomato.apiGet("/app/book/check_frequency/v0/");
        } catch (e) {
          check = { error: e.message };
        }
        json(res, 200, {
          cookieOk: Boolean(env.TOMATO_COOKIE),
          // 只报状态，不回 Cookie / Token 的任何片段（界面与日志里都不出现凭证内容）
          tokenOk: Boolean(env.TOMATO_CSRF_TOKEN),
          appMode: globalThis.__LOGIN_DRIVER__ ? "app" : "console", // 应用内窗口版 / 控制台+外部浏览器版
          check,
        });
        return;
      }

      case "POST /api/refresh-token": {
        json(res, 200, await tomato.refreshCsrf());
        return;
      }

      // GitHub 最新版本检测（纯读、不碰番茄；10 分钟缓存，?force=1 跳过缓存）
      case "GET /api/update-check": {
        json(res, 200, await checkGitHubUpdate(url.searchParams.get("force") === "1"));
        return;
      }

      // 退出登录：清除 .env 里的 Cookie/Token 与登录会话 Cookie（内嵌页由前端重新加载为未登录登录页）
      case "POST /api/logout": {
        if (login.phase === "waiting" || login.phase === "saving") finishLogin(null, "已取消登录");
        removeEnvKey("TOMATO_COOKIE");
        removeEnvKey("TOMATO_CSRF_TOKEN");
        try {
          globalThis.__ON_LOGOUT__?.();
        } catch { /* 清会话失败不影响退出主流程 */ }
        json(res, 200, { ok: true });
        return;
      }

      // 已登录时：界面内嵌页直接显示番茄作家后台首页（不清 Cookie；会话缺登录 Cookie 时从 .env 注入）
      case "POST /api/home/show": {
        const body = await readBody(req);
        const id = Number(body.webContentsId);
        if (!id) throw new TomatoApiError(-2, "缺少 webContentsId");
        if (!globalThis.__ON_HOME_SHOW__) throw new TomatoApiError(-2, "当前运行模式不支持内嵌首页");
        await globalThis.__ON_HOME_SHOW__(id);
        json(res, 200, { ok: true });
        return;
      }

      // 应用内登录（Electron）：前端内嵌 webview 附加后上报其 webContents id，
      // 登录流程直接驱动这个内嵌页（不再有独立登录窗口）
      case "POST /api/login/attach": {
        const body = await readBody(req);
        const id = Number(body.webContentsId);
        if (!id) throw new TomatoApiError(-2, "缺少 webContentsId");
        if (!globalThis.__ON_LOGIN_ATTACH__) throw new TomatoApiError(-2, "当前运行模式不支持应用内登录");
        globalThis.__ON_LOGIN_ATTACH__(id);
        json(res, 200, { attached: true });
        return;
      }

      // 番茄登录：弹系统 Chrome 窗口扫码，完成后自动收 Cookie + 签发 Token 写 .env
      case "POST /api/login/start": {
        await startLogin();
        json(res, 200, login);
        return;
      }

      case "GET /api/login/status": {
        json(res, 200, login);
        return;
      }

      case "POST /api/login/cancel": {
        cancelLogin();
        json(res, 200, login);
        return;
      }

      case "GET /api/novels": {
        const data = await tomato.apiGet("/api/author/book/book_list/v0", { page_index: 0, page_count: 50 });
        const list = Array.isArray(data) ? data : data?.book_list ?? data?.list ?? [];
        json(res, 200, list);
        return;
      }

      // 删除书籍（逆向自番茄前端 BookManage chunk）：POST /api/author/book/delete/v0, book_id。
      // 番茄规则：签约中/已签约不可删（签约评估通过 21 天后不签约可删）。列表条目自带 can_delete/is_signing，
      // 这里服务端再校验一次防绕过；字段缺失（接口演进）时不拦，由番茄端返回错误兜底。
      case "POST /api/book/delete": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        const listData = await tomato.apiGet("/api/author/book/book_list/v0", { page_index: 0, page_count: 50 });
        const list = Array.isArray(listData) ? listData : listData?.book_list ?? listData?.list ?? [];
        const book = list.find((b) => String(b.book_id) === bookId);
        if (!book) throw new TomatoApiError(-1, "账号下未找到该书籍（可能已被删除，请刷新列表）");
        if (book.is_signing) throw new TomatoApiError(-1, "作品签约中暂不支持删除（签约评估通过 21 天后不签约可删除）");
        if (book.can_delete === false) throw new TomatoApiError(-1, "该书籍当前不可删除（已签约或不满足删除条件）");
        const data = await tomato.apiPost("/api/author/book/delete/v0", { book_id: bookId });
        json(res, 200, { book_id: bookId, book_name: book.book_name ?? "", data });
        return;
      }

      // 建书分类字典（番茄前端 CATEGORY_LIST）：GET /api/author/book/category_list/v0/?gender=0|1
      // 返回平铺列表，label 字段即分组：主分类 / 主题 / 角色 / 情节。这里按 label 分组返回，前端渲染下拉框。
      case "GET /api/categories": {
        const gender = url.searchParams.get("gender") || "0";
        const data = await tomato.apiGet("/api/author/book/category_list/v0/", { gender });
        const list = Array.isArray(data) ? data : data?.list ?? data?.category_list ?? [];
        const order = [];
        const byLabel = new Map();
        for (const c of list) {
          const label = String(c.label ?? "其他");
          if (!byLabel.has(label)) {
            byLabel.set(label, []);
            order.push(label);
          }
          byLabel.get(label).push({
            category_id: String(c.category_id),
            name: c.name ?? "",
            description: c.description ?? "",
          });
        }
        json(res, 200, { gender, groups: order.map((label) => ({ label, items: byLabel.get(label) })) });
        return;
      }

      // 诊断日志尾部：界面里点「查看诊断日志」用（打包版没有控制台，靠这个看番茄返回了什么）
      case "GET /api/log": {
        let text = "";
        try {
          const buf = fs.readFileSync(LOG_FILE, "utf8");
          text = buf.length > 6000 ? buf.slice(-6000) : buf;
        } catch {
          text = "（还没有日志：暂时没有接口出过错）";
        }
        json(res, 200, { file: LOG_FILE, text });
        return;
      }

      // 记住书目录：前端改变书目录时上报，下次打开页面回填
      case "GET /api/book-dir": {
        json(res, 200, { dir: loadState().bookDir ?? null });
        return;
      }
      case "POST /api/book-dir": {
        const body = await readBody(req);
        const dir = String(body.dir ?? "").trim();
        if (!dir) throw new TomatoApiError(-1, "dir 不能为空");
        json(res, 200, saveState({ bookDir: dir }));
        return;
      }

      // 界面选项记忆（用户要求：AI 申报/检测方法/下载模式与格式与目录/目标书/上传间隔/定时发布配置 下次启动自动回填）：
      // 与书目录同一个 web-state.json；只收白名单键，前端启动时 GET 回填、控件 change 时 POST。
      // （定时任务的跨进程「恢复现场」已于 2026-12-26 按用户要求移除：进度不再落盘，白名单不再有 pub_task）
      case "GET /api/prefs": {
        json(res, 200, { ok: true, prefs: loadState() });
        return;
      }
      case "POST /api/prefs": {
        const body = await readBody(req);
        const patch = {};
        for (const k of ["use_ai", "check_type", "dl_mode", "dl_format", "dl_dir", "pub_book", "pub_gap", "pub_batch", "pub_batch_gap", "pub_start_at"]) {
          const v = body[k];
          if (v !== undefined && v !== null && v !== "") patch[k] = String(v);
        }
        json(res, 200, { ok: true, prefs: saveState(patch) });
        return;
      }

      case "POST /api/book/create": {
        const body = await readBody(req);
        // 主要角色：界面/命令行传「、」或逗号分隔的名字也行，这里统一转成番茄要用的 JSON 数组字符串
        const rolesRaw = String(body.roles ?? "").trim();
        if (rolesRaw && !rolesRaw.startsWith("[")) {
          body.roles = JSON.stringify(rolesRaw.split(/[、,，;；/\n]+/).map((s) => s.trim()).filter(Boolean));
        }
        // 封面：界面上不填封面，但番茄这个字段不能省——官方建书提交处（chunk 8034.266c0c9a.js）
        // 三级兜底后必定带 thumb_uri：上传图 → 模板图 → 官方默认封面 novel-static/7107d91219967759d105674fa8393923。
        // 我们之前省略该字段，番茄就回「参数有误」。之后要换封面去番茄后台改。
        // 想用别的默认图：.env 配 TOMATO_DEFAULT_THUMB=novel-xxx/yyy
        const DEFAULT_THUMB = "novel-static/7107d91219967759d105674fa8393923";
        const env = loadEnv();
        const thumb = String(body.thumb_uri ?? "").trim();
        body.thumb_uri = thumb || String(env.TOMATO_DEFAULT_THUMB ?? "").trim() || DEFAULT_THUMB;
        if (!String(body.is_self_pic ?? "").trim()) body.is_self_pic = "0";
        // activity_id / label_list 界面上已不显示，按官方默认值补上（官方：activity_id=0、label_list=""）
        if (body.activity_id === undefined) body.activity_id = "0";
        if (body.label_list === undefined) body.label_list = "";
        logApp(`[create] 提交番茄 book_name=${body.book_name} gender=${body.gender} category=${body.category} sign_pattern=${body.sign_pattern} thumb_uri=${body.thumb_uri} roles=${body.roles ?? ""} 简介=${[...String(body.abstract ?? "")].length}字`);
        let data;
        try {
          data = await tomato.apiPost("/api/author/book/create/v0/", body);
        } catch (e) {
          logApp(`[create] 失败：${e.message} 参数=${JSON.stringify(body)}`);
          throw e;
        }
        logApp(`[create] 成功 book_id=${data?.book_id}`);
        json(res, 200, { book_id: String(data.book_id), book_name: body.book_name, data });
        return;
      }

      // 文件夹浏览：列子目录并标记「书目录」、可点文档、Windows 盘符（逻辑在 book.mjs 的 browseDir，三平台共用）
      // 不指定路径时从用户主目录开始浏览（不设默认书目录，由用户点选）
      case "GET /api/browse": {
        json(res, 200, browseDir(url.searchParams.get("path")));
        return;
      }

      // 从本地加载章节：书目录（嵌套 / 平铺）或单个文档（按「第N章」拆章），逻辑在 book.mjs 的 bookChaptersPayload
      case "GET /api/book-chapters": {
        const p = url.searchParams.get("path");
        if (!p) throw new TomatoApiError(-2, "请先指定书目录或文档（第 4 步输入路径或点「浏览」选择）");
        json(res, 200, bookChaptersPayload(p));
        return;
      }

      // 章节内容预览（章节总表每行的「👁 预览」）：入参 = 解析好的正文（/api/book-chapters 的 content 字段），
      // 返回实际提交番茄端的 HTML（与发布链路同一个 mdToHtml，空行分段）+ 字数。纯本地计算，不碰番茄接口
      case "POST /api/chapter-preview": {
        const body = await readBody(req);
        const text = String(body.content ?? "");
        json(res, 200, { html: mdToHtml(text), word_count: text.replace(/\s/g, "").length });
        return;
      }

      // 番茄卷列表：统一按显示顺序（第 1 卷在前；接口本身是倒序）
      case "GET /api/volumes": {
        const bookId = url.searchParams.get("book_id") || "";
        if (!bookId) throw new TomatoApiError(-2, "请先指定 book_id");
        const volumes = await tomato.fetchRemoteVolumes(bookId);
        json(res, 200, {
          volumes: volumes.map((v) => ({
            volume_id: String(v.volume_id ?? ""),
            volume_name: tomato.volNameOf(v),
            item_count: Number(v.item_count ?? 0),
            can_delete: Boolean(v.can_delete),
          })),
        });
        return;
      }

      // 卷对照：本地卷名 → 番茄卷（dry_run=1 只出计划，不改番茄端；否则改名 / 认领）
      case "POST /api/volumes/sync": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        const names = Array.isArray(body.volume_names) ? body.volume_names : [];
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        if (!names.length) throw new TomatoApiError(-2, "没有本地卷可对照（书目录里没有卷.md，也没有卷目录）");
        const r = await tomato.syncVolumes(bookId, names, { dryRun: Boolean(body.dry_run) });
        logApp(`[volumes] ${body.dry_run ? "预检" : "同步"} 本地卷=${names.join(",")} → ${r.volumes.map((v) => `${v.local}=>${v.volume_id || "(待建)"}(${v.action})`).join(" ")}`);
        json(res, 200, { volumes: r.volumes, actions: r.actions });
        return;
      }

      // 章节列表：指定 volume_id 只取该卷；不指定则逐卷取全书（番茄没有「全部卷」的可靠取值）
      case "GET /api/chapters": {
        const bookId = url.searchParams.get("book_id") || "";
        if (!bookId) throw new TomatoApiError(-2, "请先指定 book_id");
        const volumeId = url.searchParams.get("volume_id") || "";
        if (volumeId) {
          json(res, 200, await tomato.fetchChapters(bookId, volumeId));
          return;
        }
        const vols = await tomato.fetchRemoteVolumes(bookId);
        const items = await tomato.fetchAllChapters(bookId);
        // 没有卷的书（volume_list 为空）也要能列章
        if (!vols.length && !items.length) json(res, 200, await tomato.fetchChapters(bookId, ""));
        else json(res, 200, items);
        return;
      }

      // 下载番茄端已上传章节到本地目录（上传的镜像功能）：
      // mode=per_chapter 一章一文件 / single 全部章节存一个文件；format=md/txt/docx（**缺省 docx**，与界面默认一致）；
      // volume_id 可选（配合界面「番茄卷过滤」只下载某卷）；limit 只取前 N 章（自检用）；stream=1 逐章回 NDJSON 进度。
      case "POST /api/chapters/download": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        const destRaw = String(body.dest || "").trim();
        const mode = body.mode === "single" ? "single" : "per_chapter";
        const format = body.format === "txt" || body.format === "md" ? body.format : "docx";
        const ext = format;
        const volumeId = String(body.volume_id || "");
        const limit = Number(body.limit) > 0 ? Math.min(Number(body.limit), 100000) : 0;
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        if (!destRaw) throw new TomatoApiError(-2, "缺少下载保存路径");
        const dir = path.resolve(destRaw);
        fs.mkdirSync(dir, { recursive: true });
        const streaming = Boolean(body.stream);
        const { emit } = createNdjson(res, streaming);
        // 章节清单：指定卷取该卷；否则逐卷取全书。番茄 chapter_list 是**新章在前**，
        // 按「卷顺序不变、卷内按第N章升序」重排；带不进编号的标题（番外等）保持原序垫在卷尾。
        let items = volumeId ? await tomato.fetchChapters(bookId, volumeId) : await tomato.fetchAllChapters(bookId);
        items = items.filter((it) => it && (it.item_id ?? it.id));
        const groups = new Map();
        for (const it of items) {
          const key = String(it.volume_id ?? "");
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(it);
        }
        items = [];
        for (const g of groups.values()) {
          const numbered = [];
          const plain = [];
          g.forEach((it, i) => {
            const n = chapterNumOf(it.title);
            (Number.isFinite(n) ? numbered : plain).push({ n, i, it });
          });
          numbered.sort((a, b) => a.n - b.n || a.i - b.i);
          items.push(...numbered.map((x) => x.it), ...plain.map((x) => x.it));
        }
        if (limit) items = items.slice(0, limit);
        // 单文件模式的文件名用书名（book_list 查一次即可），查不到退回「全书章节」
        let bookName = "";
        if (mode === "single") {
          try {
            const bl = await tomato.apiGet("/api/author/book/book_list/v0", { page_index: 0, page_count: 50 });
            const list = Array.isArray(bl) ? bl : (bl?.book_list ?? bl?.list ?? []);
            bookName = String(list.find((b) => String(b.book_id ?? b.id) === bookId)?.book_name ?? "");
          } catch { /* 拿不到书名就用默认名 */ }
        }
        const singleName = safeFileName(bookName || "全书章节") + `.${ext}`;
        emit({ type: "start", total: items.length, dir, mode });
        const used = new Set();
        let count = 0;
        let failed = 0;
        let singleHeadWritten = false;
        const singleBlocks = []; // docx 单文件模式：zip 不能边下边追加，攒到最后一次性写
        for (const [i, it] of items.entries()) {
          const itemId = String(it.item_id ?? it.id);
          let title = String(it.title ?? "").trim();
          let file = null;
          let ok = false;
          let error = null;
          try {
            const detail = await tomato.fetchChapterContent(bookId, itemId);
            title = detail.title || title || `第${i + 1}章`;
            let paras = htmlToParas(detail.content);
            // 正文首段常常就是标题行 → 与我们要写的标题重复时去掉
            if (paras.length && paras[0] === title) paras = paras.slice(1);
            const text = paras.join("\n\n");
            if (mode === "single") {
              file = path.join(dir, singleName);
              if (format === "docx") {
                singleBlocks.push({ text: title, heading: true });
                for (const p of paras) singleBlocks.push({ text: p });
                if (!paras.length) singleBlocks.push({ text: `（空章节：${title}）` });
              } else {
                const header = ext === "md" ? `# ${title}\n\n` : `${title}\n\n`;
                if (!singleHeadWritten) {
                  if (ext === "md" && bookName) fs.writeFileSync(file, `# ${bookName}\n\n`, "utf8");
                  else fs.writeFileSync(file, "", "utf8");
                  singleHeadWritten = true;
                }
                fs.appendFileSync(file, (text ? header + text : `（空章节：${title}）`) + "\n\n\n", "utf8");
              }
            } else {
              let base = safeFileName(title, `第${i + 1}章`);
              if (used.has(base)) base = `${base}-${i + 1}`;
              used.add(base);
              file = path.join(dir, `${base}.${ext}`);
              if (format === "docx") {
                const blocks = [{ text: title, heading: true }, ...paras.map((p) => ({ text: p }))];
                if (!paras.length) blocks.push({ text: "（空章节）" });
                fs.writeFileSync(file, textToDocx(blocks));
              } else {
                // txt 也带一行标题（正文首段标题行已被去重，不补的话文件里就没有标题了）
                fs.writeFileSync(file, (ext === "md" ? `# ${title}\n\n` : `${title}\n\n`) + (text || "（空章节）") + "\n", "utf8");
              }
            }
            ok = true;
            count++;
            logApp(`[download] ${title} → ${file}`);
          } catch (e) {
            failed++;
            error = e?.message || String(e);
            logApp(`[download-err] ${title}（item_id=${itemId}）：${error}`);
          }
          emit({ type: "chap", i, total: items.length, title, ok, file: ok ? file : undefined, error: error || undefined });
          if (i < items.length - 1) await sleep(120); // 连续几百个详情请求之间稍作间隔，别太密
        }
        if (mode === "single" && format === "docx" && singleBlocks.length)
          fs.writeFileSync(path.join(dir, singleName), textToDocx(bookName ? [{ text: bookName, heading: true }, ...singleBlocks] : singleBlocks));
        const summary = { ok: true, dir, mode, count, failed, file: mode === "single" && count ? path.join(dir, singleName) : undefined };
        if (streaming) emit({ type: "done", ...summary });
        else json(res, 200, summary);
        return;
      }

      // 删除章节（逆向自番茄前端 ChapterManage chunk）：
      // POST /api/author/delete_article/v1，参数 book_id + item_id；草稿另带 is_draft=1。
      // 不可恢复，前端须二次确认。
      case "POST /api/chapter/delete": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        const itemId = String(body.item_id || "");
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        if (!itemId) throw new TomatoApiError(-2, "缺少 item_id");
        const params = { book_id: bookId, item_id: itemId };
        if (body.is_draft) params.is_draft = 1;
        const data = await tomato.apiPost("/api/author/delete_article/v1", params);
        json(res, 200, { item_id: itemId, data });
        return;
      }

      // 撤销定时发布（2026-12-26 加）：对已提交（timer_status=1）的章节取消番茄端定时——到点不再自动发布，
      // 之后可手动发布。逆向自官方 ChapterManage chunk（4800）「修改定时」弹框：modify_timer timer_type=0 = 取消定时。
      // book_id 必填；item_ids 省略 = 全书（服务端扫描章节列表、挑出 timer_time 非空的章，与官方章节总表同判定）；
      // 给了 item_ids = 只撤这些章（未定时/查不到的逐章报跳过）。逐章失败不中断（同下载流程），结果汇总返回。
      case "POST /api/timer/cancel": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        const wantIds = Array.isArray(body.item_ids) ? body.item_ids.map((x) => String(x)).filter(Boolean) : null;
        const all = await tomato.fetchAllChapters(bookId);
        const idOf = (it) => String(it.item_id ?? it.id ?? "");
        // timer_time 非空 = 已设定时的章（官方 e5 判定 timer_time.length===0 为无定时；"0" 一并视为无，防接口形态变化）
        const timedOf = (it) => {
          const t = String(it?.timer_time ?? "").trim();
          return t.length > 0 && t !== "0";
        };
        const timed = all.filter((it) => it && timedOf(it));
        let targets = timed;
        const skipped = [];
        if (wantIds) {
          const set = new Set(wantIds);
          targets = timed.filter((it) => set.has(idOf(it)));
          const timedIds = new Set(targets.map(idOf));
          for (const id of wantIds) {
            if (timedIds.has(id)) continue;
            const hit = all.find((it) => idOf(it) === id);
            skipped.push({ item_id: id, title: hit ? String(hit.title ?? "") : "", message: hit ? "该章未设定定时，已跳过" : "章节不存在（可能已删除），已跳过" });
          }
        }
        const results = [];
        for (const it of targets) {
          const itemId = idOf(it);
          try {
            await tomato.cancelTimer(bookId, itemId, it.timer_time);
            results.push({ item_id: itemId, title: String(it.title ?? ""), ok: true });
          } catch (e) {
            results.push({ item_id: itemId, title: String(it.title ?? ""), ok: false, message: e.message });
          }
        }
        const cancelled = results.filter((r) => r.ok).length;
        const failed = results.length - cancelled;
        logApp(`[timer-cancel] ${wantIds ? `指定 ${wantIds.length} 章` : "全书扫描"}：撤销 ${cancelled} / 失败 ${failed} / 跳过 ${skipped.length}`);
        json(res, 200, { total: results.length, cancelled, failed, skipped, results });
        return;
      }

      // 批量发布：逐章处理，item 带 item_id = 更新已有章节（跳过 new_article），否则全新上传；
      // 每章先风险检查（基础必跑/全面可选）再 publish_article，遇错即停
      case "POST /api/publish": {
        const body = await readBody(req);
        const bookId = String(body.book_id || "");
        const items = Array.isArray(body.items) ? body.items : [];
        if (!bookId) throw new TomatoApiError(-2, "缺少 book_id");
        if (!items.length) throw new TomatoApiError(-2, "没有要发布的章节");
        let useAi = 2; // 1=是（使用AI）、2=否（未使用AI），默认申报"否"
        if (body.use_ai !== undefined && body.use_ai !== null && body.use_ai !== "") {
          useAi = Number(body.use_ai);
          if (useAi !== 1 && useAi !== 2) throw new TomatoApiError(-2, "use_ai 只能是 1（是）或 2（否）");
        }
        const checkType = body.check_type === "full" ? "full" : "base";
        // 连续上传的章节间隔（秒）：界面上可配（默认 1 秒，0 = 不间隔），记忆在 web-state.json 的 pub_gap
        let gapSec = 1;
        if (body.gap_sec !== undefined && body.gap_sec !== null && body.gap_sec !== "") {
          gapSec = Number(body.gap_sec);
          if (!Number.isFinite(gapSec)) throw new TomatoApiError(-2, "gap_sec 必须是数字（秒）");
          gapSec = Math.min(300, Math.max(0, gapSec)); // 上限兜底，防误填巨大值把上传卡死
        }
        const gapMs = Math.round(gapSec * 1000);
        // 定时发布（分批）：batch_size = 每批章数（0/缺省 = 不分批，单批一次发完 = 老行为）；
        // batch_gap_sec = 章间隔（秒，2026-12-26 由旧「批间隔」改名改义，用户要求）——同一批内相邻两章的
        // 上传时间间隔；每一批是一天内的上传安排、下一批向后顺延一天。章间隔体现在 planMs 的计划时刻里
        // （番茄端定时），本机不再等待。配置记忆在 web-state.json 的 pub_batch / pub_batch_gap
        let batchSize = 0;
        if (body.batch_size !== undefined && body.batch_size !== null && body.batch_size !== "") {
          batchSize = Math.round(Number(body.batch_size));
          if (!Number.isFinite(batchSize)) throw new TomatoApiError(-2, "batch_size 必须是数字（章）");
          batchSize = Math.min(500, Math.max(0, batchSize));
        }
        let batchGapSec = 3600;
        if (body.batch_gap_sec !== undefined && body.batch_gap_sec !== null && body.batch_gap_sec !== "") {
          batchGapSec = Number(body.batch_gap_sec);
          if (!Number.isFinite(batchGapSec)) throw new TomatoApiError(-2, "batch_gap_sec 必须是数字（秒）");
          batchGapSec = Math.min(604800, Math.max(0, batchGapSec)); // 上限 7 天，防误填巨大值
        }
        const batchGapMs = Math.round(batchGapSec * 1000);
        // plan_times（2026-12-26 加）：前端「批次安排」算好的逐章计划发布时刻（每批章数/章间隔展开，
        // 只展开第 1 批、可逐章修改；epoch 毫秒数组，一章一个；手改的章优先、其余自动顺延）。
        // 提供且有效的章直接按它设定时；缺失/非法的章落回老规则自动排程。
        // 老调用方（不带此字段）行为与以前完全一致
        let planTimesIn = [];
        if (Array.isArray(body.plan_times)) {
          planTimesIn = body.plan_times.map((x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : NaN; });
        }
        // 定时发布：start_at = 开始时刻「HH:MM」（24 小时制；空 = 不填开始时刻，从当前时刻起算）；
        // 今天未到点 → 第一章的计划发布时刻 = 该时刻；已过点 → 立即开始（不顺延明天）。
        // 注意：定时是「番茄端定时」（timer_status/timer_time，见下方 planMs），不是本机等待。
        // 配置记忆在 web-state.json 的 pub_start_at
        let startAt = "";
        if (body.start_at !== undefined && body.start_at !== null) {
          startAt = String(body.start_at).trim();
          if (startAt && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(startAt)) throw new TomatoApiError(-2, "start_at 必须是 HH:MM（24 小时制时刻）");
        }
        // 番茄端定时发布（2026-12 改，用户要求「把本机的定时发布改成番茄的定时发布」）：
        // 配了定时（start_at / 分批）就不再本机干等——开跑前把每章的计划发布时间一次算好
        // （排程规则与前端 scheduleTimes 完全一致：startAt 等待 / 批内每章 = 上一章+章间隔 /
        // 下一批首章 = 上一批首章+1 天），提交时给每章带 timer_status=1 + timer_time（秒），由番茄服务器到点自动发布；
        // 程序可以关掉，任务照样到点发。逆向自官方前端 Publish chunk：timer_time = Math.floor(毫秒/1000)（秒），
        // 非定时时传 ""（官方草稿/立即发布同此形态）。
        const timerMode = Boolean(startAt) || batchSize > 0;
        // 定时最小提前量（2026-12-26 修，原 2 分钟）：番茄官方规则——作家助手 changelog 2021.10（v1.6.5）
        // 「定时时间限制由此前的"2小时后"调整至"半小时后"」，即定时时刻必须距今 ≥ 30 分钟；不足 → 来不及定时，
        // 直接立即发布（番茄不接受 past/过近时刻）。多留 1 分钟余量防本机与番茄服务器时钟偏差
        const TIMER_MIN_LEAD_MS = 31 * 60 * 1000;
        const planMs = [];
        if (timerMode) {
          let t = Date.now();
          if (startAt) {
            const [hh, mm] = startAt.split(":").map(Number);
            const d0 = new Date();
            d0.setHours(hh, mm, 0, 0);
            if (d0.getTime() > t) t = d0.getTime(); // 今天未到点 → 从该时刻起算；已过 → 立即
          }
          // 自动排程（plan_times 缺失/非法的章用它兜底；2026-12-26 改「一批一天」语义，与前端 scheduleTimes 一致）：
          // 批起点 = max(上批起点+1 天, 上批起点+每批章数×章间隔)——第二项防上一批排溢出到次日造成时刻倒挂；
          // 批内各章 = 批起点 + 批内序号×章间隔（batchGapMs）；batchSize=0 = 不分批，老行为 T0+i×上传间隔
          const DAY_MS = 86400000;
          const batchCount = batchSize > 0 ? Math.ceil(items.length / batchSize) : 1;
          const batchStarts = [];
          for (let b = 0; b < batchCount; b++) {
            if (b === 0) batchStarts[b] = t;
            else batchStarts[b] = Math.max(batchStarts[b - 1] + DAY_MS, batchStarts[b - 1] + batchSize * batchGapMs);
          }
          const autoPlan = [];
          for (let i = 0; i < items.length; i++) {
            if (batchSize > 0) autoPlan.push(batchStarts[Math.floor(i / batchSize)] + (i % batchSize) * batchGapMs);
            else autoPlan.push(t + i * gapMs);
          }
          for (let i = 0; i < items.length; i++) {
            const given = planTimesIn[i];
            planMs.push(Number.isFinite(given) ? given : autoPlan[i]); // 手改的章用给定时刻，其余自动排程
          }
        }
        let timerCount = 0; // 实际设了番茄端定时的章数（计划时刻距今 ≥ 31 分钟的）
        // stream=1 → 逐章回推进度（NDJSON，一行一个事件），界面据此实时更新状态与日志窗口；不带 stream 时行为不变（一次性回 results）
        const streaming = Boolean(body.stream);
        const { emit } = createNdjson(res, streaming);
        const results = [];
        // 停止上传：界面点「⏹ 停止上传」会中断这个请求；客户端一断开就置位，后续章节不再提交
        // （已经发出去的那一次番茄提交收不回来，所以措辞是「当前这一章会提交完」）
        let stopped = false;
        req.on("aborted", () => { stopped = true; });
        res.on("close", () => { if (!res.writableEnded) stopped = true; });
        // 章间隔分段睡：间隔配到几十秒也能一键停下，不用等睡完
        const gapSleep = async (ms) => {
          let left = ms;
          while (left > 0 && !stopped) {
            const step = Math.min(200, left);
            await sleep(step);
            left -= step;
          }
        };
        // 卷模式：item 可带 local_volume（本地卷名；空 = 不带卷，落番茄默认卷）。
        // 先把本地卷和番茄卷对照好（同名复用 / 按位置认领并改名成本地卷名 / 缺的建卷），再逐卷发布
        const localNames = [];
        for (const it of items) {
          const n = String(it.local_volume ?? "").trim();
          if (n && !localNames.includes(n)) localNames.push(n);
        }
        const volPlan = localNames.length ? await tomato.syncVolumes(bookId, localNames) : null;
        if (volPlan) {
          for (const a of volPlan.actions) {
            logApp(`[publish] ${a}`);
            emit({ type: "log", text: a });
          }
          logApp(`[publish] 卷对照：${volPlan.volumes.map((v) => `${v.local}→${v.volume_id || "(待建)"}`).join(" ")}`);
        }
        const volNameById = new Map();
        for (const v of await tomato.fetchRemoteVolumes(bookId)) volNameById.set(String(v.volume_id), tomato.volNameOf(v));
        // 番茄没有「移动章节 / 插中间」的接口：新章先按「卷内标题」找番茄已有章节，找到就走更新路径，避免重复追加
        // 标题匹配两级：① 完全同名 ② 去掉「第N章」前缀后同名 —— 第二级保证「发布标题连续编号」改动后仍能对上旧章节
        const remoteByVol = new Map(); // volume_id → { exact: Map(标题 → item_id), core: Map(去序号标题 → item_id) }
        const remoteTitleIndex = async (volumeId) => {
          if (!remoteByVol.has(volumeId)) {
            const exact = new Map();
            const core = new Map();
            for (const c of await tomato.fetchChapters(bookId, volumeId)) {
              const t = String(c.title ?? c.chapter_title ?? "").trim();
              const id = String(c.item_id ?? c.id ?? "");
              if (!t || !id) continue;
              if (!exact.has(t)) exact.set(t, id);
              const k = chapterCore(t);
              if (k && !core.has(k)) core.set(k, id);
            }
            remoteByVol.set(volumeId, { exact, core });
          }
          return remoteByVol.get(volumeId);
        };
        const pushResult = (idx, r) => {
          results.push(r);
          // at = 这一章的上传时刻（毫秒）：定时发布模式下前端给每章状态/日志行附加「HH:MM:SS」上传时间显示；
          // timer_ms = 番茄端定时发布的计划时刻（0 = 这章是立即发布，没设定）
          emit({ type: "chap", i: idx, total: items.length, title: r.title, ok: r.ok, updated: r.updated, volume: r.volume, error: r.error, checks: r.checks, at: Date.now(), timer_ms: r.timer_ms || 0 });
        };
        emit({ type: "start", total: items.length, gap_ms: gapMs, batch_size: batchSize, batch_gap_ms: batchGapMs, start_at: startAt, timer: timerMode ? 1 : 0 });
        // 定时任务预检（2026-12-26 加，真实定时任务被番茄以 -2033「章节不允许定时发文」拒绝后排查）：
        // 多方作者指南称番茄定时发布仅对签约作品开放；官方作品管理页也按书籍列表的 authorize_type
        // 显示「已签约/未签约」徽章（非 0 = 已签约，逆向自 async-main chunk 的书籍徽章格式化）。
        // 未签约 → 日志警告但不阻断（规则可能变化；真被拒时 -2033 错误自带提示、任务遇错即停）。
        // 书查不到 / 字段缺失一律不警告（防误报）；预检失败也不影响发布
        if (timerMode) {
          try {
            const bl = await tomato.apiGet("/api/author/book/book_list/v0", { page_index: 0, page_count: 50 });
            const blList = Array.isArray(bl) ? bl : bl?.book_list ?? bl?.list ?? [];
            const bb = blList.find((x) => String(x.book_id ?? x.id) === String(bookId));
            if (bb && bb.authorize_type !== undefined && bb.authorize_type !== null && !Number(bb.authorize_type)) {
              const warn = "⚠️ 这本书未签约：番茄定时发布可能仅对签约作品开放（-2033「章节不允许定时发文」多半是这个原因）。任务继续，但定时章可能被拒——可改用立即发布，或先签约";
              logApp(`[publish] ${warn}`);
              emit({ type: "log", text: warn });
            }
          } catch { /* 预检失败不影响发布 */ }
        }
        // 时刻显示（跨天正常往后走）：当天 → HH:MM:SS；次日 → 「次日 HH:MM」；更晚 → 「M-D HH:MM」
        const fmtClockAt = (ms) => {
          const d = new Date(ms);
          const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
          const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
          const days = Math.round((startOfDay(d) - startOfDay(new Date())) / 86400000);
          if (days <= 0) return `${hm}:${String(d.getSeconds()).padStart(2, "0")}`;
          if (days === 1) return `次日 ${hm}`;
          return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
        };
        if (timerMode) {
          // 番茄端定时发布：不再本机等待，直接提交并设定时——这里只报排程概览（首章计划时刻 + 定时的章数）
          const nTimer = planMs.filter((ms) => ms - Date.now() > TIMER_MIN_LEAD_MS).length;
          emit({ type: "log", text: `⏱ 定时发布（番茄端）：共 ${items.length} 章，首章计划 ${fmtClockAt(planMs[0])}${startAt ? `（开始时刻 ${startAt}）` : ""}${batchSize > 0 ? `，批次安排 ${Math.ceil(items.length / batchSize)} 批` : ""}，其中 ${nTimer} 章设为番茄定时、到点自动发布${nTimer < items.length ? `，其余 ${items.length - nTimer} 章立即发布` : ""}` });
        }
        for (let idx = 0; idx < items.length; idx++) {
          if (stopped) break; // 已停止：后续章节不再提交（番茄只能追加，中断后用「继续上传全书」接着发）
          // 番茄端定时发布：本机不再有批间等待——每章的发布时间已按 planMs 排好，提交即设定时（章间隔/批间一天体现在计划时刻里）
          const it = items[idx];
          emit({ type: "chap", i: idx, total: items.length, title: it.title, action: "start" });
          try {
            let itemId, volumeId, volumeName;
            let updated = Boolean(it.item_id);
            const lv = String(it.local_volume ?? "").trim();
            const planned = lv && volPlan ? volPlan.map.get(lv) : null;
            let target = planned;
            if (planned && !planned.volume_id) {
              // 番茄上还没有这个卷 → 此刻建卷（紧接着就发它的第一章，避免同时存在多个空卷）
              const vid = await tomato.ensureRemoteVolume(bookId, lv);
              target = { volume_id: vid, volume_name: lv, action: "已新建" };
              volPlan.map.set(lv, target);
              volNameById.set(vid, lv);
              emit({ type: "log", text: `已新建番茄卷「${lv}」` });
            }
            if (lv && target && !target.volume_id)
              throw new TomatoApiError(-1, `卷「${lv}」在番茄上还没建好，无法发布《${it.title}》`);
            if (it.item_id) {
              itemId = String(it.item_id);
              volumeId = String(it.volume_id ?? "") || String(target?.volume_id ?? "");
              if (!volumeId) throw new TomatoApiError(-2, `章节「${it.title}」缺少 volume_id，无法更新`);
              volumeName = String(it.volume_name ?? "") || volNameById.get(volumeId) || target?.volume_name || "";
            } else {
              const title = String(it.title ?? "").trim();
              const hit = target?.volume_id ? await remoteTitleIndex(target.volume_id) : null;
              const known = hit ? (hit.exact.get(title) ?? (chapterCore(title) ? hit.core.get(chapterCore(title)) : "") ?? "") : "";
              if (known) {
                itemId = known;
                updated = true;
                volumeId = target.volume_id;
                volumeName = target.volume_name;
              } else {
                const draft = await tomato.apiPost("/api/author/article/new_article/v0/", {
                  book_id: bookId,
                  need_reuse: 0,
                });
                itemId = String(draft.item_id);
                volumeId = String(draft?.volume_id ?? "");
                volumeName = "正文";
                try {
                  let vd = draft?.volume_data;
                  if (typeof vd === "string") vd = JSON.parse(vd);
                  if (Array.isArray(vd)) {
                    const hit2 = vd.find((v) => String(v.volume_id) === volumeId) ?? vd[0];
                    if (hit2?.volume_name) volumeName = hit2.volume_name;
                  }
                } catch {
                  /* 用默认名 */
                }
                // 指定了本地卷 → 发布到对照出来的番茄卷（编辑器里换卷也是这两个字段）
                if (target?.volume_id) {
                  volumeId = target.volume_id;
                  volumeName = target.volume_name;
                }
              }
            }
            const contentHtml = mdToHtml(String(it.content || ""));
            // 发布前风险检查（与官网 UI「内容检测方式」同一端点）：
            // 基础检测（type=1，不限次数）总是执行；全面检测（type=0，每章限 2 次）可选。
            // 与官网一致：任一检查请求异常都视为通过、不阻断发布（-3056 次数用尽同理）。
            const checks = {};
            try {
              checks.base = await tomato.preAudit(itemId, contentHtml, 1);
            } catch (e) {
              checks.base = { error: e.message };
            }
            if (checkType === "full") {
              try {
                checks.full = await tomato.preAudit(itemId, contentHtml, 0);
              } catch (e) {
                checks.full = { error: e.message };
              }
              const risks = checks.full?.risks;
              if (Array.isArray(risks) && risks.length > 0) {
                pushResult(idx, {
                  title: it.title,
                  ok: false,
                  itemId,
                  updated,
                  volume: volumeName,
                  checks,
                  error: `全面检测发现 ${risks.length} 处风险内容（中止发布）：${risks.map((r) => r.text).join(" / ")}`,
                });
                break;
              }
            }
            // 定时发布（番茄端）：planMs[idx] = 这一章的计划发布时间（任务开跑时算好）。
            // 距今 > TIMER_MIN_LEAD_MS（31 分钟，官方规则「定时须在半小时后」+1 分钟时钟余量）
            // → timer_status=1 + timer_time（秒，官方前端同此），番茄到点自动发布；
            // 已到点/太近 → 立即发布（timer_status=0，timer_time="" 与官方立即发布/草稿形态一致）
            const useTimer = timerMode && planMs[idx] - Date.now() > TIMER_MIN_LEAD_MS;
            if (useTimer) timerCount++;
            const data = await tomato.apiPost("/api/author/publish_article/v0/", {
              item_id: itemId,
              book_id: bookId,
              content: contentHtml,
              title: String(it.title || "").trim(),
              volume_id: volumeId,
              volume_name: volumeName,
              timer_status: useTimer ? 1 : 0,
              timer_time: useTimer ? Math.floor(planMs[idx] / 1000) : "",
              publish_status: 1,
              need_pay: 0,
              use_ai: useAi,
              device_platform: "pc",
              speak_type: 0,
              timer_chapter_preview: "[]",
              has_chapter_ad: "false",
              chapter_ad_types: "",
            });
            logApp(`[publish] ${updated ? "更新" : "新建"}《${String(it.title || "").trim()}》卷=${volumeName || volumeId} item_id=${itemId}`);
            pushResult(idx, { title: it.title, ok: true, itemId, updated, volume: volumeName, volumeId, checks, data, timer_ms: useTimer ? planMs[idx] : 0 });
          } catch (e) {
            pushResult(idx, { title: it.title, ok: false, error: e.message, code: e.code });
            break; // 遇错即停，避免半截状态
          }
          if (idx < items.length - 1) await gapSleep(gapMs); // 章间隔：界面配置的秒数（默认 1 秒），别把番茄提交打得太密；末章不等待；分段睡，点停止能立刻生效
        }
        if (stopped) {
          logApp(`[publish] 已停止上传：提交到 ${results.length}/${items.length} 章（客户端断开）`);
          // 番茄端定时发布：停止只拦「还没提交」的章——已经设了定时的章番茄照样到点发，要取消得去番茄后台
          if (timerMode) emit({ type: "log", text: "⚠️ 已设番茄端定时的章节仍会到点自动发布（停止只拦未提交的章）；要取消用本组「⏮ 撤销全书定时」，改时间去番茄作者后台" });
        } else if (timerMode && results.length) {
          // 提交完成：所有章都已交给番茄——计划时刻在后的已设定时，到点自动发布，本程序可以关了
          emit({ type: "log", text: `⏱ 提交完成：共 ${results.length} 章已交给番茄，其中 ${timerCount} 章已设定时（到点自动发布，程序可以关闭；要取消用「⏮ 撤销全书定时」）` });
        }
        if (streaming) {
          emit({ type: "done", results, stopped });
          res.end();
        } else if (!res.destroyed) json(res, 200, { results, stopped }); // 客户端已断开就别再写（写已销毁的响应会抛）
        return;
      }

      default:
        json(res, 404, { error: `未知路由：${req.method} ${url.pathname}` });
    }
  } catch (e) {
    // 流式响应（发布进度）已经开了头 → 错误也只能按 NDJSON 事件回，不能再写一遍 JSON 响应
    if (res.headersSent) {
      logApp(`[error] 流式响应中断：${e.message}`);
      try {
        res.write(JSON.stringify({ type: "error", error: e.message, code: e.code ?? null }) + "\n");
        res.end();
      } catch { /* 客户端已断开 */ }
      return;
    }
    const status = e instanceof AppError && e.code === -2 ? 400 : 500;
    json(res, status, { error: e.message, code: e.code ?? null });
  }
});

function __dirname() {
  return path.dirname(fileURLToPath(import.meta.url));
}

// 启动：端口冲突时给出可读提示而不是堆栈报错。
// 同工具实例已在运行（双击 exe 重复启动的常见场景）→ 提示无需重复启动；
// 端口被别的程序占用 → 自动往后试 9 个端口
function isOurInstance(port) {
  return fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) })
    .then((r) => (r.ok ? r.text() : ""))
    .then((t) => t.includes("番茄小说发布工具")) // 与 index.html <title> 一致
    .catch(() => false);
}

// 注意：不能用 server.listen(port, host, cb) 传成功回调——Bun 在监听失败时不会移除
// 待触发的 listening 回调，重试成功后旧回调也会被调用，日志会多打一行错误端口
let currentPort = 0;
server.on("listening", () => {
  console.log(`番茄发布工具已启动：http://127.0.0.1:${currentPort}`);
  if (!globalThis.__ON_LISTEN__) {
    console.log(`用浏览器打开上面的地址即可；关闭本窗口即退出（端口可用环境变量 PORT 修改）`);
  }
  globalThis.__ON_LISTEN__?.(currentPort);
});

function listen(port, tries) {
  currentPort = port;
  server.once("error", async (e) => {
    if (e.code === "EADDRINUSE") {
      if (await isOurInstance(port)) {
        console.log(`已有一个番茄发布工具在运行：http://127.0.0.1:${port} —— 无需重复启动，直接用浏览器打开即可`);
        globalThis.__ALREADY_RUNNING__?.(port);
        process.exit(0);
      }
      if (tries < 9) {
        console.log(`端口 ${port} 已被其他程序占用，改用 ${port + 1} 重试…`);
        return listen(port + 1, tries + 1);
      }
      console.error(`启动失败：端口 ${PORT}~${port} 均被占用`);
      process.exit(1);
    }
    console.error(`启动失败：${e.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1");
}

listen(PORT, 0);
