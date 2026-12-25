// 起点小说发布工具 —— Electron 应用入口（应用内窗口版）
//
// 与番茄版（electron/main.mjs）同构但独立：专属会话分区、专属 Cookie 域（write.qq.com）、
// 专属数据目录（<程序目录>/qidian，三个 app 放同一目录也不抢 .env）。
// 业务服务由 qidian/server.mjs → platforms/shared/appserver.mjs 提供；
// server 通过 globalThis.__LOGIN_DRIVER__ / __ON_LOGIN_ATTACH__ / __ON_LISTEN__ / __ON_HOME_SHOW__ /
// __ON_LOGOUT__ / __GET_COOKIE__ / __APP_ROOT__ 接入。
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, dialog, ipcMain, session, shell, webContents } from "electron";
import { QIDIAN } from "../../platforms/qidian.mjs";

// Win10 集显/老驱动下 Chromium 合成器可能画不出页面 → 整窗纯白（页面其实没渲染）。
// 本工具界面不需要 GPU，强制软件渲染修掉这类白屏（必须在 app ready 前调用）。
app.disableHardwareAcceleration();

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
app.setName("qidian-writer-app"); // 开发模式也用自己的 userData（与番茄的锁/数据隔开）

// 数据目录：打包版放 <程序目录>/qidian 子目录（AppImage 用 APPIMAGE 取真实路径）；
// macOS 的 .app 是目录包（改名/更新会丢数据），放 ~/Library/Application Support/qidian-writer；
// 开发模式放 qidian/data/（与控制台版 node qidian/server.mjs 同一处）
const exeDir = app.isPackaged
  ? process.platform === "darwin"
    ? path.join(app.getPath("appData"), "qidian-writer")
    : path.dirname(process.env.APPIMAGE || process.execPath)
  : path.resolve(SELF_DIR, "..", "data");
const DATA_DIR = app.isPackaged && process.platform !== "darwin" ? path.join(exeDir, "qidian") : exeDir;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch { /* 已存在或无权限，写文件时再报错 */ }

// 抹掉 UA 里的 Electron 标识，避免登录页识别
const UA = QIDIAN.UA;
const LOGIN_PARTITION = "persist:qidian-login";

let mainWin = null;
let attachedGuest = null; // 界面内嵌登录 webview 的 webContents（前端经 /api/login/attach 上报）

// 每次登录从干净 Cookie 开始：残留的过期会话会干扰「登录成功」判定
function loginSession() {
  return session.fromPartition(LOGIN_PARTITION);
}

// 登录驱动（server.mjs 调用）：驱动界面内嵌 webview + 专属会话提取 Cookie
function makeLoginDriver() {
  let guest = null;
  const ses = loginSession();
  return {
    async open(loginUrl) {
      if (!attachedGuest || attachedGuest.isDestroyed())
        throw new Error("登录视图未就绪（界面内嵌登录页未打开）");
      guest = attachedGuest;
      await ses.clearStorageData({ storages: ["cookies"] });
      guest.loadURL(loginUrl).catch(() => {});
    },
    alive: () => Boolean(guest && !guest.isDestroyed()),
    currentUrl: () => {
      try {
        return guest && !guest.isDestroyed() ? guest.getURL() : null;
      } catch {
        return null;
      }
    },
    async cookies() {
      if (!guest || guest.isDestroyed()) return null;
      // 按 URL 取：会带上 .qidian.com 等父域 Cookie（与浏览器实际发送的一致）
      const cs = await ses.cookies.get({ url: QIDIAN.BASE });
      return cs.length ? cs.map((c) => `${c.name}=${c.value}`).join("; ") : null;
    },
    // 不主动销毁内嵌页：登录成功后界面要显示作家后台首页；取消/出错时前端移除元素即销毁
    close() {},
  };
}

if (!app.requestSingleInstanceLock()) {
  app.quit(); // 已有实例：直接退出（双击多次不会出现两个窗口抢端口）
} else {
  app.on("second-instance", () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.focus();
    }
  });

  globalThis.__LOGIN_DRIVER__ = makeLoginDriver;
  // 已登录启动时：内嵌页直接显示作家后台首页；会话是空的（如手动拷贝的 .env）就先把 .env Cookie 注入会话
  globalThis.__ON_HOME_SHOW__ = async (id) => {
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) return;
    attachedGuest = wc;
    const ses = loginSession();
    const cs = await ses.cookies.get({ url: QIDIAN.BASE });
    if (!cs.length) {
      const cookieStr = globalThis.__GET_COOKIE__?.() || "";
      for (const p of cookieStr.split(";")) {
        const i = p.indexOf("=");
        if (i <= 0) continue;
        try {
          await ses.cookies.set({ url: QIDIAN.BASE, name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() });
        } catch { /* 个别 Cookie 属性不合规则跳过 */ }
      }
    }
    wc.loadURL(QIDIAN.HOME_URL).catch(() => {});
  };
  globalThis.__ON_LOGOUT__ = () => {
    // 退出登录：清除内嵌登录会话的 Cookie，让内嵌页回到未登录态
    if (attachedGuest && !attachedGuest.isDestroyed()) attachedGuest.loadURL("about:blank").catch(() => {});
    return loginSession().clearStorageData({ storages: ["cookies"] });
  };
  globalThis.__ON_LOGIN_ATTACH__ = (id) => {
    const wc = webContents.fromId(id);
    if (wc && !wc.isDestroyed()) attachedGuest = wc;
  };

  let listenPort = 0;
  globalThis.__ON_LISTEN__ = (port) => {
    listenPort = port;
    mainWin = new BrowserWindow({
      width: 1180,
      height: 860,
      minWidth: 940,
      minHeight: 620,
      title: QIDIAN.appTitle,
      autoHideMenuBar: true,
      webPreferences: { spellcheck: false, webviewTag: true, preload: path.join(SELF_DIR, "preload.cjs") },
    });
    mainWin.webContents.setUserAgent(UA);
    // 页面 <title> 会随登录页变，锁死为工具名
    mainWin.on("page-title-updated", (e) => e.preventDefault());
    mainWin.on("closed", () => (mainWin = null));
    // 应用菜单被移除，DevTools 的默认快捷键失效，这里自己接 F12 / Ctrl+Shift+I
    mainWin.webContents.on("before-input-event", (_e, input) => {
      const k = String(input.key || "").toLowerCase();
      if (input.type === "keyDown" && (k === "f12" || (input.control && input.shift && k === "i")))
        mainWin.webContents.toggleDevTools();
    });
    if (process.env.QIDIAN_DEVTOOLS === "1" || process.argv.includes("--devtools"))
      mainWin.webContents.openDevTools({ mode: "detach" });
    // 页面里的 window.open 交给系统浏览器，应用内不开新窗口
    mainWin.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    mainWin.loadURL(`http://127.0.0.1:${port}`);

    // 诊断：页面加载失败 / 渲染进程崩溃时写到程序旁的 electron-debug.log（不再无声白屏，便于远程排查）
    const diagLog = (msg) => {
      try {
        fs.appendFileSync(path.join(DATA_DIR, "electron-debug.log"), `[${new Date().toISOString()}] ${msg}\n`);
      } catch { /* 日志写不了就算了 */ }
    };
    mainWin.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame) diagLog(`页面加载失败: code=${code} desc=${desc} url=${url}`);
    });
    mainWin.webContents.on("render-process-gone", (_e, d) => diagLog(`渲染进程退出: reason=${d.reason} exitCode=${d.exitCode}`));

    // 自检时把渲染进程的控制台/崩溃转发到主进程日志（排查前端脚本错误）
    if (process.env.QIDIAN_SELFTEST) {
      mainWin.webContents.on("console-message", (_e, ...args) => {
        console.log(`[renderer] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" | ")}`);
      });
      mainWin.webContents.on("render-process-gone", (_e, d) => console.log(`[renderer] 进程退出: ${d.reason}`));
    }

    // 自检：QIDIAN_SELFTEST=login —— 未登录启动 → 前端自动 attach+start → 验证登录页已加载、会话有 Cookie、可取消
    if (process.env.QIDIAN_SELFTEST === "login") {
      mainWin.webContents.once("did-finish-load", async () => {
        const results = {};
        const ok = (name, cond, extra = "") => {
          results[name] = cond;
          console.log(`[selftest] ${name}=${cond ? "PASS" : "FAIL"}${extra ? " " + extra : ""}`);
        };
        try {
          if (fs.existsSync(path.join(DATA_DIR, ".env")))
            console.log(`[selftest] ⚠️ 检测到现成凭证（${path.join(DATA_DIR, ".env")}）：将以「已登录」启动，登录流断言会在无凭证目录跑`);
          await new Promise((r) => setTimeout(r, 800)); // 等首屏渲染完
          await new Promise((r) => setTimeout(r, 5000)); // 等自动登录流程起来（attach → open → waiting）
          const base = `http://127.0.0.1:${listenPort}`;
          // 前端状态诊断：登录行文字 + 内嵌 webview 是否已创建（排查自动登录流没起来的原因）
          try {
            const dom = await mainWin.webContents.executeJavaScript(
              `JSON.stringify({line: document.getElementById("login-line")?.textContent || "", hasWebview: Boolean(document.getElementById("login-webview")), embedDisplay: document.getElementById("login-embed")?.style.display || ""})`
            );
            console.log(`[selftest] 前端状态: ${dom}`);
          } catch (e) {
            console.log(`[selftest] 前端状态读取失败: ${e.message}`);
          }
          const st = await (await fetch(`${base}/api/login/status`)).json();
          console.log(`[selftest] 登录状态: phase=${st.phase} message=${st.message || st.error || ""} diag=${st.diag || ""}`);
          ok("登录流程进入 waiting", st.phase === "waiting");
          const cs = await loginSession().cookies.get({ url: QIDIAN.BASE });
          console.log(`[selftest] 内嵌页会话 Cookie 数: ${cs.length}（应>0，证明登录页已加载且会话可读）`);
          ok("登录页已加载（会话有 Cookie）", cs.length > 0, `count=${cs.length}`);
          const c = await (await fetch(`${base}/api/login/cancel`, { method: "POST" })).json();
          console.log(`[selftest] 取消后: phase=${c.phase} error=${c.error}`);
          ok("可取消登录", c.phase === "error");
          const s2 = await (await fetch(`${base}/api/status`)).json();
          ok("status 形态", Boolean(s2.platform && s2.platform.id === "qidian" && typeof s2.cookieOk === "boolean" && s2.uploadReady === true)); // 章节上传已落地 → uploadReady=true
          const allPass = Object.values(results).every(Boolean);
          console.log(`[selftest] 结果：${allPass ? "PASS ✅" : "FAIL ❌"}`);
          app.exit(allPass ? 0 : 1);
        } catch (e) {
          console.error("[selftest] 失败：", e.message);
          app.exit(1);
        }
      });
    }
  };

  (async () => {
    await app.whenReady();
    Menu.setApplicationMenu(null);
    // 「选择目录」原生对话框（页面经 preload 调 pickDirectory）
    ipcMain.handle("pick-dir", async (e, opts = {}) => {
      const win = BrowserWindow.fromWebContents(e.sender) || mainWin || undefined;
      const r = await dialog.showOpenDialog(win, {
        title: String(opts.title || "选择目录"),
        defaultPath: String(opts.defaultPath || ""),
        buttonLabel: String(opts.buttonLabel || "选择"),
        properties: ["openDirectory", "createDirectory"],
      });
      return r.canceled ? null : r.filePaths[0];
    });
    loginSession().setUserAgent(UA); // 内嵌登录页用普通 Chrome UA
    globalThis.__APP_ROOT__ = DATA_DIR;
    await import("../server.mjs"); // server 监听成功后经 __ON_LISTEN__ 开主窗口
  })();

  app.on("window-all-closed", () => app.quit());
}
