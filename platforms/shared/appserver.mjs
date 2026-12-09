/**
 * 起点 / 七猫两个新 app 的共享服务核心（番茄的 server.mjs 保持独立、不动）。
 *
 * 两个 app 除了平台配置（登录页、登录判定、Cookie 键名、API 基址）外完全一样：
 * 扫码登录、本地书稿浏览与章节加载（platforms/shared/book.mjs 三平台共用）、上传骨架。
 * 入口（qidian/server.mjs、qimao/server.mjs）调 createAppServer({ createPlatform, defaultPort, appTitle })。
 *
 * 数据目录：ROOT = globalThis.__APP_ROOT__（Electron 入口注入 exeDir/<平台> 子目录；
 * 控制台版入口在 import 本模块前设为自身目录下的 data/）——三个 app 的 .env 互不干扰。
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppError } from "./errors.mjs";
import { createEnvStore } from "./env.mjs";
import {
  isAuxDoc,
  CHAPTER_DIR_RE,
  FLAT_FILE_RE,
  NOVEL_FILE_RE,
  DOC_LEGACY_RE,
  listBookChapters,
  readVolumeMd,
  localVolumesOf,
  getWarnings,
} from "./book.mjs";

const ROOT = globalThis.__APP_ROOT__;
if (!ROOT) throw new Error("createAppServer：调用前必须设置 globalThis.__APP_ROOT__");
const ENV_FILE = path.join(ROOT, ".env");
const STATE_FILE = path.join(ROOT, "web-state.json");
const LOG_FILE = path.join(ROOT, "app.log");
const ENV_STORE = createEnvStore(ENV_FILE);
const { loadEnv, saveEnvKey, removeEnvKey } = ENV_STORE;

function logApp(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(" ")}`;
  try {
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    /* 日志写不进去不影响功能 */
  }
  console.log(line);
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}
function saveState(patch) {
  const next = { ...loadState(), ...patch };
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 1));
  } catch {
    /* 状态写不进去不影响功能 */
  }
  return next;
}

// 版本号读「仓库根 package.json」（appserver 在 platforms/shared/ 下，往上两层）
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")
    );
    return String(pkg.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

// ==================== GitHub 新版本检测（与番茄 server.mjs 同构，三个 app 同仓库同版本号） ====================
// 仓库可用 <平台>_UPDATE_REPO 覆盖（如 QIDIAN_UPDATE_REPO）；默认与番茄同一仓库。
const UPDATE_REPO = process.env.UPDATE_REPO || "gengbl/tomato-writer-app";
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
// 检测到新版本时自动把该版 Release 的使用说明附件存到数据目录（小文件，下载失败不影响「有新版本」提示）。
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
      // 有新版本 → 把该版使用说明附件（Release 里的 *.md，优先名字含 guide 的）下载到数据目录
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

export function createAppServer({ createPlatform, defaultPort, appTitle }) {
  const platform = createPlatform({ loadEnv, saveEnvKey, removeEnvKey, log: logApp, logFile: LOG_FILE });
  const PORT = Number(process.env.PORT || defaultPort);

  // Electron 主进程用它把 .env 里的 Cookie 注入登录会话（已登录启动时显示作家后台首页）
  globalThis.__GET_COOKIE__ = () => loadEnv()[platform.ENV_KEY] ?? "";

  // ---------- 登录流（与番茄 server.mjs 同构，判定换成 platform.checkLogin） ----------
  const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
  let login = { phase: "idle", message: "", result: null, error: null, diag: null };
  let loginDriver = null;
  let loginTimer = null;
  let loginChecking = false;

  function stopLoginTimer() {
    if (loginTimer) clearInterval(loginTimer);
    loginTimer = null;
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
      ? { phase: "done", message: `登录成功，Cookie 已写入 .env`, result, error: null }
      : { phase: "error", message: "", result: null, error: error || "登录失败" };
  }

  function removeUserDataDir(dir) {
    const attempt = (left) => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        if (left > 0) setTimeout(() => attempt(left - 1), 500).unref?.();
      }
    };
    attempt(6);
  }

  // 控制台版驱动：puppeteer-core 拉起系统 Chrome（懒加载——Electron 版用不到，打包产物不依赖它也能跑）
  async function createPuppeteerDriver() {
    const puppeteer = (await import("puppeteer-core")).default;
    let browser = null;
    let page = null;
    let userDataDir = null;
    const browserCandidates = () => {
      const envPath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
      if (envPath && fs.existsSync(envPath)) return envPath;
      const list =
        process.platform === "win32"
          ? [
              ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
              ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).flatMap((p) => [
                path.join(p, "Google", "Chrome", "Application", "chrome.exe"),
                path.join(p, "Microsoft", "Edge", "Application", "msedge.exe"),
              ]),
            ]
          : process.platform === "darwin"
            ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
            : ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium", "/snap/bin/chromium"];
      return list.find((p) => p && fs.existsSync(p)) ?? null;
    };
    return {
      async open(loginUrl) {
        const chrome = browserCandidates();
        if (!chrome)
          throw new AppError(-1, "找不到 Chrome/Edge：请安装其一，或设置环境变量 CHROME_PATH 指向浏览器可执行文件");
        userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${platform.id}-login-`));
        try {
          browser = await puppeteer.launch({
            executablePath: chrome,
            headless: false,
            userDataDir,
            args: ["--no-first-run", "--no-default-browser-check", "--window-size=1100,820"],
          });
        } catch (e) {
          this.close();
          throw new AppError(-1, `浏览器启动失败：${e.message}`);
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
        const cs = await browser.cookies(platform.BASE);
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
      throw new AppError(-2, "已有登录流程在进行中");
    const driver = globalThis.__LOGIN_DRIVER__
      ? globalThis.__LOGIN_DRIVER__()
      : await createPuppeteerDriver();
    await driver.open(platform.LOGIN_URL);
    loginDriver = driver;
    login = { phase: "waiting", message: `登录窗口已打开，请扫码登录${platform.name}…`, result: null, error: null, diag: null };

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
        // SSO 跳转期间 URL 不在主域，不探测；回到主域后才开始验证
        if (!url || !url.startsWith(platform.BASE)) {
          login.diag = `当前登录页地址：${url || "未知"}（尚未回到${platform.name}主域）`;
          return;
        }
        const cookieStr = await driver.cookies();
        if (!cookieStr) return;
        login.diag = `登录页已加载，会话 Cookie ${cookieStr.split(";").length} 个（正在验证登录态…）`;
        loginChecking = true;
        try {
          // 关键判定：用平台自己的只读接口验证 Cookie 是否已是登录态（匿名必失败）
          const r = await platform.checkLogin(cookieStr);
          if (!r.ok) {
            login.diag = `已检测到 Cookie，但尚未登录（${r.message || "请继续扫码"}，重试中）`;
            return;
          }
          try {
            saveEnvKey(platform.ENV_KEY, cookieStr);
          } catch (e2) {
            // 写盘失败必须明说，否则界面上永远「等待扫码」、Cookie 永远缺失
            finishLogin(null, `登录成功，但写入 .env 失败（路径 ${ENV_FILE}）：${e2.message}`);
            return;
          }
          finishLogin({ ok: true, cookies: cookieStr.split("; ").length }); // 只报数量，Cookie 内容不进界面与日志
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
      throw new AppError(-2, "当前没有进行中的登录流程");
    finishLogin(null, "已手动取消登录");
  }

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanupLogin();
      process.exit(0);
    });
  }

  // ---------- HTTP ----------
  function json(res, status, obj) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj, null, 1));
  }
  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new AppError(-2, "请求体不是合法 JSON");
    }
  }

  // ==================== 卷对照（与番茄 syncVolumes 同一套规则） ====================
  // 本地卷名 → 远端卷的对照：
  //   ① 同名直接复用；② 没同名的本地卷按位置认领远端未被认领的卷（含空名卷），
  //   并把远端卷**改名成本地卷名**（起点 volumeManageSubmit type=update；volumedesc 原样传回，防清空卷简介）；
  //   ③ 还认领不到远端卷的 → 「待新建」（发布该卷第一章时懒建）。
  // 单个改名失败（如起点「作品相关」这类特殊卷不让改名）不中断整体：该卷退回「待新建」，原因写进 actions。
  // remote 可传入已拉好的卷树（发布路由复用，避免重复调接口）。
  async function syncVolumes(CBID, names, { dryRun = false, remote = null } = {}) {
    if (typeof platform.listRemoteChapters !== "function" || typeof platform.volumeManageSubmit !== "function") {
      throw new AppError(-1, `${platform.name}的卷接口尚未挖到`);
    }
    const vols = remote ?? (await platform.listRemoteChapters(CBID));
    const nameOf = (v) => String(v.volumename || v.showtitle || "").trim();
    const wanted = [...new Set((Array.isArray(names) ? names : []).map((n) => String(n ?? "").trim()).filter(Boolean))];
    const taken = new Set();
    const matched = new Map(); // 本地卷名 → { CVID, volumename, action, pending? }
    for (const n of wanted) {
      const hit = vols.find((v) => !taken.has(v.CVID) && nameOf(v) === n);
      if (hit) {
        taken.add(hit.CVID);
        matched.set(n, { CVID: hit.CVID, volumename: nameOf(hit), action: "复用同名卷" });
      }
    }
    const free = vols.filter((v) => !taken.has(v.CVID));
    const toCreate = [];
    for (const n of wanted) {
      if (matched.has(n)) continue;
      const v = free.shift(); // 按位置认领：本地第 i 个没同名的卷 ↔ 远端第 i 个未被认领的卷
      if (v) {
        taken.add(v.CVID);
        matched.set(n, { CVID: v.CVID, volumename: nameOf(v), renameFrom: nameOf(v), volumedesc: String(v.volumedesc ?? ""), action: `改名 → ${n}` });
      } else toCreate.push(n);
    }
    const actions = [];
    const renames = [...matched].filter(([, v]) => v.action !== "复用同名卷");
    if (!dryRun) {
      for (const [n, v] of renames) {
        try {
          await platform.volumeManageSubmit(CBID, { type: "update", CVID: v.CVID, volumename: n, volumedesc: v.volumedesc || "" });
          matched.set(n, { CVID: v.CVID, volumename: n, action: `已改名「${v.renameFrom || "(空名)"}」→「${n}」` });
          actions.push(`已把远端卷「${v.renameFrom || "(空名)"}」改名为「${n}」`);
        } catch (e) {
          // 改名失败（特殊卷/权限）→ 该卷退回待新建，不中断发布
          matched.set(n, { CVID: "", volumename: n, action: "待新建", pending: true });
          actions.push(`⚠️ 远端卷「${v.renameFrom || "(空名)"}」改名「${n}」失败：${e.message}；该卷将在发布其第一章时新建`);
          logApp(`[卷对照] 改名失败 CVID=${v.CVID} →「${n}」：${e.message}`);
        }
      }
    } else {
      for (const [n, v] of renames) actions.push(`将把远端卷「${v.renameFrom || "(空名)"}」改名为「${n}」`);
    }
    for (const n of toCreate) {
      actions.push(`远端没有可认领的卷：「${n}」将在发布该卷第一章前新建`);
      matched.set(n, { CVID: "", volumename: n, action: "待新建", pending: true });
    }
    return { map: matched, actions, volumes: wanted.map((n) => ({ local: n, ...matched.get(n) })) };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    try {
      // 静态页面：共享模板渲染平台名（Electron 打包版经 __INDEX_HTML__ 注入，控制台版读文件）
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html =
          globalThis.__INDEX_HTML__ ??
          fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "app.html"), "utf8");
        // 建书「发布站点/频道」下拉的选项由平台提供（起点=10 个站点 site 值；七猫=男频/女频）
        const attr = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const channelOptions = (Array.isArray(platform.channelOptions) ? platform.channelOptions : [])
          .map((o) => `<option value="${attr(o.value)}">${attr(o.label)}</option>`)
          .join("");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          html
            .replaceAll("__APP_TITLE__", appTitle)
            .replaceAll("__PLATFORM_NAME__", platform.name)
            .replaceAll("__PLATFORM_ID__", platform.id)
            .replaceAll("__CHANNEL_OPTIONS__", channelOptions)
            .replaceAll("__CHANNEL_LABEL__", attr(platform.channelLabel || "发布站点（频道）"))
            .replaceAll("__CHANNEL_TITLE__", attr(platform.channelTitle || ""))
            .replaceAll("__DELETE_CHAPTER_HINT__", attr(platform.deleteChapterHint || "删除勾选章节在远端已上传的部分；本地文件不受影响"))
            .replaceAll("__DELETE_CONFIRM_NOTE__", attr(platform.deleteConfirmNote || "删除后不可恢复；本地文件不受影响"))
            .replaceAll("__PUBLISH_TITLE__", attr(platform.publishTitle || "把勾选的本地章节批量发布到目标书籍（远端已有的自动跳过）"))
            .replaceAll("__PUBLISH_RULE_NOTE__", attr(platform.publishRuleNote || "发布顺序 = 阅读顺序"))
            .replaceAll("__CHAP_WORD_MIN__", String(Number(platform.chapWordMin) || 0))
            .replaceAll("__CHAP_WORD_MAX__", String(Number(platform.chapWordMax) || 0))
        );
        return;
      }

      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/status": {
          const env = loadEnv();
          const uploadReady = Boolean(platform.capabilities?.upload);
          json(res, 200, {
            platform: { id: platform.id, name: platform.name },
            version: APP_VERSION,
            cookieOk: Boolean(env[platform.ENV_KEY]),
            appMode: globalThis.__LOGIN_DRIVER__ ? "app" : "console",
            uploadReady, // 章节上传是否已落地（起点=true；七猫=接口未逆向，false）
            notImplemented: uploadReady ? "" : `${platform.name}章节上传接口尚未挖到（见 platforms/${platform.id}.mjs 说明）`,
          });
          return;
        }

        // GitHub 新版本检测（任何失败都回 {ok:false,error} JSON，不抛错；?force=1 跳过 10 分钟缓存）
        case "GET /api/update-check": {
          const force = url.searchParams.get("force") === "1";
          const data = await checkGitHubUpdate(force);
          json(res, 200, data);
          return;
        }

        case "POST /api/login/attach": {
          const body = await readBody(req);
          const id = Number(body.webContentsId);
          if (!id) throw new AppError(-2, "缺少 webContentsId");
          if (!globalThis.__ON_LOGIN_ATTACH__) throw new AppError(-2, "当前运行模式不支持应用内登录");
          globalThis.__ON_LOGIN_ATTACH__(id);
          json(res, 200, { attached: true });
          return;
        }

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

        case "POST /api/logout": {
          if (login.phase === "waiting" || login.phase === "saving") finishLogin(null, "已取消登录");
          removeEnvKey(platform.ENV_KEY);
          try {
            globalThis.__ON_LOGOUT__?.();
          } catch {
            /* 清会话失败不影响退出主流程 */
          }
          json(res, 200, { ok: true });
          return;
        }

        case "POST /api/home/show": {
          const body = await readBody(req);
          const id = Number(body.webContentsId);
          if (!id) throw new AppError(-2, "缺少 webContentsId");
          if (!globalThis.__ON_HOME_SHOW__) throw new AppError(-2, "当前运行模式不支持内嵌首页");
          await globalThis.__ON_HOME_SHOW__(id);
          json(res, 200, { ok: true });
          return;
        }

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

        case "GET /api/book-dir": {
          json(res, 200, { dir: loadState().bookDir ?? null });
          return;
        }
        case "POST /api/book-dir": {
          const body = await readBody(req);
          const dir = String(body.dir ?? "").trim();
          if (!dir) throw new AppError(-1, "dir 不能为空");
          json(res, 200, saveState({ bookDir: dir }));
          return;
        }

        // 目录浏览（与番茄版同构：子目录标「是否像书目录」、可点文档、Windows 盘符）
        case "GET /api/browse": {
          let p = path.resolve(url.searchParams.get("path") || os.homedir());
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
                sub.some((s) => s.isFile() && FLAT_FILE_RE.test(s.name))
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
          const drives =
            process.platform === "win32"
              ? Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i) + ":\\").filter((d) => {
                  try {
                    return fs.existsSync(d);
                  } catch {
                    return false;
                  }
                })
              : [];
          let parent = path.dirname(p);
          if (parent === p) parent = null;
          json(res, 200, { path: p, parent, drives, isBook: isBookDir(p), from_file: fromFile, dirs, files });
          return;
        }

        // 本地章节加载（三平台共用解析核心：嵌套/平铺/单文档自动分流）
        case "GET /api/book-chapters": {
          const p = url.searchParams.get("path");
          if (!p) throw new AppError(-2, "请先指定书目录或文档");
          const chapters = listBookChapters(p);
          const md = readVolumeMd(p);
          let singleDoc = false;
          try {
            singleDoc = fs.statSync(p).isFile();
          } catch { /* 不存在时 listBookChapters 已经报过错 */ }
          json(res, 200, {
            path: p,
            single_doc: singleDoc,
            chapters,
            volumes: localVolumesOf(p, chapters),
            volume_md: md.file,
            warnings: getWarnings(),
          });
          return;
        }

        // ---------- 平台业务接口（我的书籍 / 建书信息 / 创建新书） ----------
        // 书籍（起点 getNovelList / 七猫 book-list-v2；均已实测连通）
        case "GET /api/novels": {
          const books = await platform.listBooks();
          json(res, 200, { ok: true, books });
          return;
        }
        case "GET /api/novel-info": {
          const site = url.searchParams.get("site") ?? "1";
          const info = await platform.getNovelInfo(site);
          json(res, 200, { ok: true, ...info });
          return;
        }
        case "POST /api/book/create": {
          const body = await readBody(req);
          const r = await platform.createBook(body);
          json(res, 200, r);
          return;
        }

        // 远端卷 + 章节树（起点 getVolumeChapters / 七猫 volume-list + chapter/list）
        case "GET /api/remote-chapters": {
          if (!platform.capabilities?.upload) throw new AppError(-1, `${platform.name}章节接口尚未挖到`);
          const CBID = url.searchParams.get("book");
          if (!CBID) throw new AppError(-2, "缺少 book 参数（书籍 ID）");
          const volumes = await platform.listRemoteChapters(CBID);
          json(res, 200, { ok: true, volumes });
          return;
        }

        // 卷对照：dry_run=1 只出计划（不改远端）；否则执行认领改名（远端卷名 → 本地卷名，与番茄 syncVolumes 同规则）
        // body: {book_id(CBID), volume_names:[本地卷名…], dry_run?}；volume_names 缺省时从最近加载的书目录推导
        case "POST /api/volumes/sync": {
          if (!platform.capabilities?.upload) throw new AppError(-1, `${platform.name}章节/卷接口尚未挖到`);
          const body = await readBody(req);
          const CBID = String(body.book_id ?? "").trim();
          if (!CBID) throw new AppError(-2, "缺少目标书籍");
          let names = (Array.isArray(body.volume_names) ? body.volume_names : []).map((n) => String(n ?? "").trim()).filter(Boolean);
          if (!names.length) {
            const dir = loadState().bookDir; // 前端没传 → 从最近加载的书目录推导（卷.md 声明 + 平铺结构）
            if (dir) {
              try {
                names = localVolumesOf(dir, listBookChapters(dir)).map((v) => v.name);
              } catch { /* 推导失败按无本地卷处理 */ }
            }
          }
          if (!names.length) throw new AppError(-2, "没有本地卷可对照（请先加载书稿，或传 volume_names）");
          const r = await syncVolumes(CBID, names, { dryRun: Boolean(body.dry_run) });
          logApp(`[volumes] ${body.dry_run ? "预检" : "同步"} CBID=${CBID} 本地卷=${names.join(",")} → ${r.volumes.map((v) => `${v.local}=>${v.CVID || "(待建)"}(${v.action})`).join(" ")}`);
          json(res, 200, { ok: true, volumes: r.volumes, actions: r.actions });
          return;
        }

        /**
         * 批量发布章节。⚠️ 真实写操作：会在目标书籍下追加/更新章节。
         * body: {book_id(CBID), booktitle, items:[{title, content, vol?, ccid?}], gap_sec?, stream?}
         *   items 顺序 = 发布顺序 = 最终阅读顺序（起点章节只能追加，与番茄同规则）。
         *   vol = 本地卷名：发布前自动卷对照——同名复用；对不上的按位置认领远端卷并**改名成本地卷名**；
         *         认领不到才懒建（发到该卷第一章时才建）。改名动作逐条写进 log 事件。
         *   ccid = 已对应到远端章节 → 走更新（type=update），否则追加（type=add）。
         * stream:1 → NDJSON 流：start / chap(start|结果) / log / done；客户端断开即停止（与番茄同构）。
         * gap_sec：章节间隔秒数（0~300，默认 1），停止时不白等。
         */
        case "POST /api/publish": {
          if (!platform.capabilities?.upload) throw new AppError(-1, `${platform.name}章节上传接口尚未挖到（需逆向加密接口，见 platforms/${platform.id}.mjs）`);
          const body = await readBody(req);
          const items = Array.isArray(body.items) ? body.items : [];
          if (!items.length) throw new AppError(-2, "没有要发布的章节");
          const CBID = String(body.book_id ?? "").trim();
          const booktitle = String(body.booktitle ?? "").trim();
          if (!CBID) throw new AppError(-2, "缺少目标书籍");
          const gapMs = Math.min(300, Math.max(0, Number(body.gap_sec ?? 1) || 0)) * 1000;
          const stream = Boolean(body.stream);

          let stopped = false;
          req.on("aborted", () => { stopped = true; });
          res.on("close", () => { if (!res.writableEnded) stopped = true; });

          // 发布前刷新远端卷/章节树，做本地卷名 → CVID 对照
          const remote = await platform.listRemoteChapters(CBID);
          const volMap = new Map(remote.map((v) => [(v.volumename || v.showtitle || "").trim(), v]));
          let lastNewCVID = "";
          const results = [];

          const send = stream
            ? (ev) => { try { if (!res.writableEnded) res.write(JSON.stringify(ev) + "\n"); } catch { stopped = true; } }
            : () => {};
          if (stream) res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache" });
          send({ type: "start", total: items.length, gap_ms: gapMs });
          if (gapMs) send({ type: "log", text: `章节间隔 ${gapMs / 1000} 秒；${platform.publishRuleNote || "发布顺序 = 阅读顺序"}` });

          // 卷对照（与番茄 syncVolumes 同规则）：同名复用 → 按位置认领远端卷并改名成本地卷名 → 待新建（懒建）。
          // 改名动作逐条写 log 事件；整体失败（如卷接口异常）退回「同名匹配 + 懒建」，不阻塞发布。
          const localVolNames = [...new Set(items.map((it) => String(it.vol ?? it.local_volume ?? "").trim()).filter(Boolean))];
          if (localVolNames.length) {
            try {
              const sync = await syncVolumes(CBID, localVolNames, { dryRun: false, remote });
              for (const text of sync.actions) send({ type: "log", text });
              for (const [n, m] of sync.map) {
                if (m.pending || !m.CVID) continue;
                volMap.set(n, { CVID: m.CVID, volumename: n, volumetype: 1, chapters: [] });
                const rv = remote.find((v) => v.CVID === m.CVID);
                if (rv) rv.volumename = n; // 同步改名结果（后续默认卷判断/懒建位置用）
              }
            } catch (e) {
              send({ type: "log", text: `卷对照/改名失败：${e.message}（退回同名匹配 + 懒建）` });
              logApp(`[发布] 卷对照失败：${e.message}`);
            }
          }

          try {
            for (let i = 0; i < items.length; i++) {
              if (stopped) break;
              const it = items[i] || {};
              const title = String(it.title ?? "").trim();
              send({ type: "chap", i: i + 1, total: items.length, title, action: "start" });
              try {
                // 目标卷：调用方指定 CVID > 本地卷名对照（懒建） > 无卷名 → 第一个正文章卷/默认卷
                let CVID = String(it.CVID ?? "").trim();
                const volName = String(it.vol ?? it.local_volume ?? "").trim();
                let volume = volName;
                if (!CVID) {
                  if (volName) {
                    let v = volMap.get(volName);
                    if (!v) {
                      const after = lastNewCVID || remote.find((x) => x.volumetype === 1)?.CVID || remote[0]?.CVID || "";
                      const nv = await platform.volumeManageSubmit(CBID, { type: "add", CVID: after, volumename: volName });
                      v = { CVID: nv.CVID, volumename: volName, volumetype: 1, chapters: [] };
                      volMap.set(volName, v);
                      remote.push(v);
                      lastNewCVID = nv.CVID;
                      send({ type: "log", text: `已新建卷「${volName}」` });
                    }
                    CVID = v.CVID;
                    volume = v.volumename || volName;
                  } else {
                    const v = remote.find((x) => x.volumetype === 1) ?? remote[0];
                    if (!v) throw new AppError(-2, "书籍没有任何卷，且章节未指定卷名");
                    CVID = v.CVID;
                    volume = v.volumename || v.showtitle || "";
                  }
                }
                const r = await platform.publishChapter({
                  CBID,
                  CVID,
                  booktitle,
                  chaptertitle: title,
                  publishTitle: String(it.publishTitle ?? ""), // 带章号标题透传；用不用由平台决定（起点要、七猫不要）
                  content: String(it.content ?? ""),
                  CCID: it.ccid ?? "",
                });
                const updated = Boolean(String(it.ccid ?? "").trim());
                // 平台可能把章节放进了与目标不同的卷（如七猫自定义卷拒收→兜底正文卷）：volume_name/note 回传实际去向
                const volShown = r.volume_name || volume;
                const note = r.note ? String(r.note) : "";
                if (note) send({ type: "log", text: `《${title}》${note}` });
                results.push({ i: i + 1, ok: true, title, volume: volShown, updated, words: r.words, note });
                send({ type: "chap", i: i + 1, total: items.length, ok: true, updated, volume: volShown, title, words: r.words, note });
              } catch (e) {
                const code = Number(e.code);
                results.push({ i: i + 1, ok: false, title, error: e.message });
                send({ type: "chap", i: i + 1, total: items.length, ok: false, title, error: e.message });
                logApp(`[发布] 《${title}》失败：${e.message}`);
                // 登录态失效继续发没有意义，立即停；其它错误（如字数不足）记录后继续
                if (code === 4001 || /登录|Cookie/i.test(String(e.message))) {
                  send({ type: "log", text: `登录态失效，停止发布（已提交 ${results.length}/${items.length} 章）` });
                  stopped = true;
                  break;
                }
              }
              if (i < items.length - 1 && !stopped && gapMs > 0) {
                // 分段睡，停止请求不白等
                let left = gapMs;
                while (left > 0 && !stopped) {
                  await new Promise((r) => setTimeout(r, Math.min(200, left)));
                  left -= 200;
                }
              }
            }
          } catch (e) {
            // 流已开头：错误也走 NDJSON 行，不能再 writeHead/json
            send({ type: "error", error: e.message || String(e) });
            logApp(`[发布] 中断：${e.message}`);
          }
          const doneStopped = stopped;
          if (doneStopped) logApp(`[发布] 已停止上传：提交到 ${results.length}/${items.length} 章（客户端断开或遇登录失效）`);
          send({ type: "done", results, stopped: doneStopped });
          if (stream) {
            res.end();
          } else {
            json(res, 200, { ok: true, results, stopped: doneStopped });
          }
          return;
        }

        // 删除远端章节（起点：removeChpater 软删、回收站可找回）。⚠️ 破坏性操作：前端已双重确认，服务端再校验参数非空。
        // body: {book_id(CBID), ccids:[远端章节 CCID…]}——CCID 由前端按「本地章 ↔ 远端章」匹配好后传入。
        case "POST /api/chapters/delete": {
          if (!platform.capabilities?.upload) throw new AppError(-1, `${platform.name}章节接口尚未挖到`);
          if (typeof platform.deleteChapter !== "function") throw new AppError(-1, `${platform.name}暂不支持删除章节`);
          const body = await readBody(req);
          const CBID = String(body.book_id ?? "").trim();
          const ccids = (Array.isArray(body.ccids) ? body.ccids : []).map((x) => String(x ?? "").trim()).filter(Boolean);
          if (!CBID) throw new AppError(-2, "缺少目标书籍");
          if (!ccids.length) throw new AppError(-2, "没有要删除的章节");
          const results = [];
          for (const CCID of ccids) {
            try {
              const r = await platform.deleteChapter(CBID, CCID);
              results.push({ CCID, ok: true, message: r.message || "" });
            } catch (e) {
              results.push({ CCID, ok: false, error: e.message });
            }
          }
          const okN = results.filter((r) => r.ok).length;
          logApp(`[删除章节] ${CBID} 请求 ${ccids.length} 章，成功 ${okN}`);
          json(res, 200, { ok: true, total: ccids.length, deleted: okN, failed: ccids.length - okN, results });
          return;
        }

        default:
          throw new AppError(-2, `未知接口：${req.method} ${url.pathname}`);
      }
    } catch (e) {
      const status = e instanceof AppError ? 400 : 500;
      if (!res.headersSent) json(res, status, { ok: false, error: e.message || String(e) });
      else {
        try { res.end(); } catch { /* 已断开 */ }
      }
    }
  });

  // ---------- 启动（端口被占自动往后试；同实例已在跑则提示） ----------
  function isOurInstance(port) {
    return fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) })
      .then((r) => (r.ok ? r.text() : ""))
      .then((t) => t.includes(appTitle)) // 与页面 <title> 一致
      .catch(() => false);
  }

  let currentPort = 0;
  server.on("listening", () => {
    console.log(`${appTitle}已启动：http://127.0.0.1:${currentPort}`);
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
          console.log(`已有一个${appTitle}在运行：http://127.0.0.1:${port} —— 无需重复启动，直接用浏览器打开即可`);
          globalThis.__ALREADY_RUNNING__?.(port);
          process.exit(0);
          return;
        }
        if (tries < 9) {
          console.log(`端口 ${port} 已被其他程序占用，改用 ${port + 1} 重试…`);
          return listen(port + 1, tries + 1);
        }
        console.error(`启动失败：端口 ${PORT}~${port} 均被占用`);
        process.exit(1);
        return;
      }
      console.error(`启动失败：${e.message}`);
      process.exit(1);
    });
    server.listen(port, "127.0.0.1");
  }

  listen(PORT, 0);
  return { server, platform };
}
