// 番茄小说发布工具 —— Electron 应用入口（应用内窗口版）
//
// 与 console 版（bun 单文件 exe）共用同一套 server.mjs 业务代码：
//   - 主窗口直接加载 http://127.0.0.1:PORT 的工具界面，用户无需再开浏览器
//   - 「登录番茄账号」不弹新窗口：登录页内嵌在「登录状态」页下方（<webview> 标签），
//     扫码成功后内嵌区自然跳转到已登录的番茄作家后台首页
//   - server.mjs 通过 globalThis.__LOGIN_DRIVER__ / __ON_LOGIN_ATTACH__ / __ON_LISTEN__ / __APP_ROOT__ 接入
import path from "node:path";
import fs from "node:fs";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, dialog, ipcMain, session, shell, webContents } from "electron";

// Win10 集显/老驱动下 Chromium 合成器可能画不出页面 → 整窗纯白（页面其实没渲染）。
// 本工具界面不需要 GPU，强制软件渲染修掉这类白屏（必须在 app ready 前调用）。
app.disableHardwareAcceleration();

// 自检用：造一个最小合法的 .docx（zip + deflateRaw），用来验证 Word 正文读取（不依赖外部文件）
function makeDocxBuffer(paras) {
  const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  const crc32 = (b) => {
    let c = -1;
    for (const x of b) c = (c >>> 8) ^ crcTable[(c ^ x) & 0xff];
    return (c ^ -1) >>> 0;
  };
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const files = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras.map((t) => `<w:p><w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r></w:p>`).join("")}<w:sectPr/></w:body></w:document>`],
  ];
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const [name, text] of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const body = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(data), 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    const lhBuf = Buffer.concat([lh, nameBuf, body]);
    locals.push(lhBuf);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(data), 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(off, 42);
    centrals.push(Buffer.concat([ch, nameBuf]));
    off += lhBuf.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
// .env / web-state.json 存放处：打包版在 exe 旁边（整目录拷走即带走登录状态），开发模式在 web/ 下。
// 注意 AppImage 的 process.execPath 在临时挂载目录（退出即销毁），要用 APPIMAGE 变量取真实文件位置；
// macOS 的 .app 是个目录包（改名/更新都会丢数据），数据放 ~/Library/Application Support/tomato-writer
const exeDir = app.isPackaged
  ? process.platform === "darwin"
    ? path.join(app.getPath("appData"), "tomato-writer")
    : path.dirname(process.env.APPIMAGE || process.execPath)
  : path.resolve(SELF_DIR, "..");
const DATA_DIR = exeDir;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true }); // macOS 上首次运行时该目录还不存在
} catch { /* 已存在或无权限，写文件时再报错 */ }

// 抹掉 UA 里的 Electron 标识，避免番茄登录页识别
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split(".")[0]}.0.0.0 Safari/537.36`;
const LOGIN_PARTITION = "persist:tomato-login";

let mainWin = null;
let attachedGuest = null; // 界面内嵌登录 webview 的 webContents（前端经 /api/login/attach 上报）

// 每次登录从干净 Cookie 开始：残留的过期 sessionid 会干扰「登录成功」判定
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
      const cs = await ses.cookies.get({ domain: "fanqienovel.com" });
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
      mainWin.show(); // 被最小化到任务栏等情况：再双击图标也恢复出来
      mainWin.focus();
    }
  });

  globalThis.__LOGIN_DRIVER__ = makeLoginDriver;
  // 已登录启动时：内嵌页直接显示作家后台首页；会话里没有登录 Cookie（如手动拷贝的 .env）就先把 .env Cookie 注入会话
  globalThis.__ON_HOME_SHOW__ = async (id) => {
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) return;
    attachedGuest = wc;
    const ses = loginSession();
    const cs = await ses.cookies.get({ domain: "fanqienovel.com" });
    if (!cs.some((c) => /^sessionid(_ss)?$/.test(c.name))) {
      const cookieStr = globalThis.__GET_COOKIE__?.() || "";
      for (const p of cookieStr.split(";")) {
        const i = p.indexOf("=");
        if (i <= 0) continue;
        try {
          await ses.cookies.set({ url: "https://fanqienovel.com", name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() });
        } catch { /* 个别 Cookie 属性不合规则跳过 */ }
      }
    }
    wc.loadURL("https://fanqienovel.com/main/writer/").catch(() => {});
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
      title: "番茄小说发布工具",
      autoHideMenuBar: true,
      webPreferences: { spellcheck: false, webviewTag: true, preload: path.join(SELF_DIR, "preload.cjs") },
    });
    mainWin.webContents.setUserAgent(UA);
    // 页面 <title> 会随番茄页面变，锁死为工具名
    mainWin.on("page-title-updated", (e) => e.preventDefault());
    // 关窗即退出（2026-12-26 按用户要求移除「定时任务关窗问 关闭/最小化到托盘」与托盘）：
    // 窗口销毁 → window-all-closed → app.quit()，定时任务在跑也一样——剩余章节不再提交，
    // 但已设番茄端定时的章由番茄服务器到点自动发布，不依赖本机
    mainWin.on("closed", () => (mainWin = null));
    // 应用菜单被移除（见下方 setApplicationMenu(null)），DevTools 的默认快捷键失效，这里自己接 F12 / Ctrl+Shift+I
    mainWin.webContents.on("before-input-event", (_e, input) => {
      const k = String(input.key || "").toLowerCase();
      if (input.type === "keyDown" && (k === "f12" || (input.control && input.shift && k === "i")))
        mainWin.webContents.toggleDevTools();
    });
    if (process.env.TOMATO_DEVTOOLS === "1" || process.argv.includes("--devtools"))
      mainWin.webContents.openDevTools({ mode: "detach" });
    // 页面里的 window.open（如「🖼 打开封面设置页」）交给系统浏览器，应用内不开新窗口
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

    if (process.env.TOMATO_SELFTEST) {
      mainWin.webContents.once("did-finish-load", async () => {
        try {
          await new Promise((r) => setTimeout(r, 800)); // 等首屏渲染完
          if (process.env.TOMATO_SELFTEST === "login") {
            // 自动登录流验证：初始化时未登录 → 前端自动 attach → start → waiting
            const base = `http://127.0.0.1:${listenPort}`;
            await new Promise((r) => setTimeout(r, 5000)); // 等自动登录流程起来
            const st = await (await fetch(`${base}/api/login/status`)).json();
            console.log(`[selftest] 登录状态: phase=${st.phase} message=${st.message || st.error || ""} diag=${st.diag || ""}`);
            if (st.phase === "waiting") {
              const cs = await loginSession().cookies.get({ domain: "fanqienovel.com" });
              console.log(`[selftest] 内嵌页会话 Cookie 数: ${cs.length}（应>0，证明登录页已加载且会话可读）`);
              const c = await (await fetch(`${base}/api/login/cancel`, { method: "POST" })).json();
              console.log(`[selftest] 取消后: phase=${c.phase} error=${c.error}`);
            }
          } else if (process.env.TOMATO_SELFTEST === "cookie") {
            // 全链路（除扫码）：自动登录流起来后，把已有有效 Cookie 注入内嵌会话（等效扫码成功）
            // → 服务端轮询检测 sessionid → 签发 Token → 写 .env → status 变绿 → 点退出 → 回到未登录+自动登录页
            const base = `http://127.0.0.1:${listenPort}`;
            await new Promise((r) => setTimeout(r, 4000)); // 等自动登录 attach+open（清 Cookie、加载登录页）
            const envText = fs.readFileSync(process.env.TOMATO_TEST_COOKIE_FILE, "utf8");
            const m = envText.match(/^TOMATO_COOKIE=(.*)$/m);
            if (!m) throw new Error("测试文件里没有 TOMATO_COOKIE");
            const pairs = m[1].trim().replace(/^"|"$/g, "").split("; ");
            let n = 0;
            for (const p of pairs) {
              const i = p.indexOf("=");
              if (i <= 0) continue;
              try {
                await loginSession().cookies.set({ url: "https://fanqienovel.com", name: p.slice(0, i), value: p.slice(i + 1) });
                n++;
              } catch { /* 个别 Cookie 属性不合规则跳过 */ }
            }
            console.log(`[selftest] 已注入 ${n} 个 Cookie 到登录会话`);
            await new Promise((r) => setTimeout(r, 7000)); // 等一轮轮询（检测→签发→写盘）
            const st = await (await fetch(`${base}/api/login/status`)).json();
            console.log(`[selftest] login: phase=${st.phase} error=${st.error || ""} diag=${st.diag || ""}`);
            if (st.phase === "done") console.log(`[selftest] result=${JSON.stringify(st.result)}`);
            const s2 = await (await fetch(`${base}/api/status`)).json();
            console.log(`[selftest] status: cookieOk=${s2.cookieOk} tokenOk=${s2.tokenOk}`);
            // 退出流程验证：登录后按钮应变成「退出番茄账号」→ 点击退出 → 状态回到未登录 → 前端自动重新打开登录页
            await new Promise((r) => setTimeout(r, 1000)); // 等前端轮询刷新按钮形态
            const btns = await mainWin.webContents.executeJavaScript(
              `JSON.stringify({login: getComputedStyle(document.getElementById("btn-login")).display, logout: getComputedStyle(document.getElementById("btn-logout")).display})`);
            console.log(`[selftest] 登录后按钮: ${btns}（应为 login=none, logout=block）`);
            await mainWin.webContents.executeJavaScript(`window.confirm = () => true; document.getElementById("btn-logout").click(); true`);
            await new Promise((r) => setTimeout(r, 4000)); // 退出 + 前端自动重新登录
            const s3 = await (await fetch(`${base}/api/status`)).json();
            const st3 = await (await fetch(`${base}/api/login/status`)).json();
            const cs3 = await loginSession().cookies.get({ domain: "fanqienovel.com" });
            console.log(`[selftest] 退出后: cookieOk=${s3.cookieOk} tokenOk=${s3.tokenOk} loginPhase=${st3.phase} 会话Cookie数=${cs3.length}`);
            app.exit(s2.cookieOk && st.phase === "done" && s3.cookieOk === false && s3.tokenOk === false && st3.phase === "waiting" && !cs3.some((c) => c.name.startsWith("sessionid")) ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "home") {
            // 已登录启动场景：.env 已有 Cookie/Token → 初始化应自动内嵌并显示作家后台首页
            const base = `http://127.0.0.1:${listenPort}`;
            await new Promise((r) => setTimeout(r, 4000));
            const s = await (await fetch(`${base}/api/status`)).json();
            const embedShown = await mainWin.webContents.executeJavaScript(
              `getComputedStyle(document.getElementById("login-embed")).display !== "none"`);
            await new Promise((r) => setTimeout(r, 3000)); // 等首页加载
            const guestUrl = attachedGuest && !attachedGuest.isDestroyed() ? attachedGuest.getURL() : null;
            const hasLogin = (await loginSession().cookies.get({ domain: "fanqienovel.com" })).some((c) => /^sessionid(_ss)?$/.test(c.name));
            console.log(`[selftest] home: cookieOk=${s.cookieOk} embed=${embedShown} guestUrl=${guestUrl} 会话含sessionid=${hasLogin}`);
            app.exit(s.cookieOk && embedShown && guestUrl && guestUrl.includes("fanqienovel.com") && hasLogin ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "categories") {
            // 建书分类下拉验证：打开第 3 屏 → 番茄字典填充 4 个下拉框 → 提交值取 id；切换频道应换字典
            const opts = () =>
              mainWin.webContents.executeJavaScript(
                `JSON.stringify(["bk-cat-main","bk-cat-theme","bk-cat-role","bk-cat-plot"].map((id) => {` +
                  `const s = document.getElementById(id); return id + "=" + s.options.length + "项" + (s.value ? "(已选" + s.value + ")" : "");}))`
              );
            await mainWin.webContents.executeJavaScript(`showTab(3); true`); // 打开「③ 创建新书」（会取分类字典、填示例简介）
            await new Promise((r) => setTimeout(r, 3500));
            const a = JSON.parse(await opts());
            const val = await mainWin.webContents.executeJavaScript(
              `(() => { const s = document.getElementById("bk-cat-main"); s.selectedIndex = 1; s.dispatchEvent(new Event("change")); return categoryValue(); })()`
            );
            console.log(`[selftest] 女频分类: ${a.join(" ")}`);
            console.log(`[selftest] 选中主分类后 categoryValue = ${val}`);
            const rolesOut = await mainWin.webContents.executeJavaScript(
              `(() => { const s = document.getElementById("bk-roles"); s.value = "王晓晓、刘馨,陈桓 / 李沁"; return rolesValue(); })()`
            );
            console.log(`[selftest] 角色「王晓晓、刘馨,陈桓 / 李沁」→ rolesValue = ${rolesOut}`);
            const coverUrl = await mainWin.webContents.executeJavaScript(`coverPageUrl("1234567890")`);
            console.log(`[selftest] 封面页 URL = ${coverUrl}`);
            const abstractInfo = JSON.parse(
              await mainWin.webContents.executeJavaScript(
                `(() => { const t = document.getElementById("bk-abstract"); const m = document.getElementById("msg-abstract");` +
                  `const 示例 = { 是真实文字: t.value.includes("王晓晓") && !t.value.includes("①"), 字数: [...t.value.trim()].length };` +
                  `t.value = "试".repeat(60); t.dispatchEvent(new Event("input"));` +
                  `return JSON.stringify({ 示例, 字数提示: m.textContent, 预填按钮还在: !!document.getElementById("btn-pending"), 日志按钮: !!document.getElementById("btn-log") }); })()`
              )
            );
            console.log(
              `[selftest] 简介: 真实文字示例=${abstractInfo.示例.是真实文字}（${abstractInfo.示例.字数} 字） 字数提示=${abstractInfo.字数提示} 预填按钮还在=${abstractInfo.预填按钮还在} 诊断日志按钮=${abstractInfo.日志按钮}`
            );
            await mainWin.webContents.executeJavaScript(
              `(() => { const g = document.getElementById("bk-gender"); g.value = "1"; g.dispatchEvent(new Event("change")); return true; })()`
            );
            await new Promise((r) => setTimeout(r, 3500));
            const b = JSON.parse(await opts());
            console.log(`[selftest] 男频分类: ${b.join(" ")}`);
            const okCount = (arr) => arr.every((s) => Number((/\d+/.exec(s) || [0])[0]) > 5);
            let rolesOk = false;
            try { rolesOk = JSON.parse(rolesOut).join(",") === "王晓晓,刘馨,陈桓,李沁"; } catch { /* 非法 JSON，判失败 */ }
            const pass =
              okCount(a) && okCount(b) && /^\d+(,\d+)*$/.test(val) && !b[0].includes("(已选") && rolesOk &&
              coverUrl.includes("/book-info/1234567890") && abstractInfo.示例.是真实文字 &&
              abstractInfo.示例.字数 >= 50 && abstractInfo.示例.字数 <= 200 &&
              abstractInfo.字数提示.includes("✓") && !abstractInfo.预填按钮还在 && abstractInfo.日志按钮;
            console.log(`[selftest] 结果：${pass ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(pass ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "books") {
            // 「② 我的书籍」联动验证：登录后主动刷新（表格+下拉）、签约书删除置灰、删除后全页面联动
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              let 远端刷新 = 0;
              const origRemote = window.loadRemoteChapters;
              window.loadRemoteChapters = () => { 远端刷新++; };
              let 书目 = [
                { book_id: "101", book_name: "测试书A", word_count: 1200 },
                { book_id: "102", book_name: "测试书B", is_signing: true },
              ];
              const origApi = window.api;
              window.api = async (p, o) => {
                if (p === "/api/novels") return 书目;
                if (p === "/api/book/delete") { const id = JSON.parse(o.body).book_id; 书目 = 书目.filter((b) => b.book_id !== id); return { book_id: id }; }
                return null;
              };
              const log = [];
              // 等启动时那次真实「② 我的书籍」加载结束，否则它会覆盖下面的假数据（自检竞态，非应用 bug）
              for (let i = 0; i < 20; i++) {
                const t = document.getElementById("msg-novels").textContent;
                if (t.includes("本") || t.includes("失败")) break;
                await new Promise((r) => setTimeout(r, 500));
              }
              refreshNovelsAfterLogin("登录成功后");
              await new Promise((r) => setTimeout(r, 200));
              const tr = () => document.querySelectorAll("#tbl-novels tbody tr");
              log.push("登录后表格行=" + tr().length);
              log.push("表格可见=" + (getComputedStyle(document.getElementById("tbl-novels")).display !== "none"));
              log.push("目标书籍下拉项=" + document.getElementById("pub-book").options.length);
              log.push("签约书删除置灰=" + tr()[1].querySelectorAll("button")[2].disabled); // 每行按钮：⬇下载/封面/删除
              window.confirm = () => true;
              document.getElementById("bk-dir").value = "";
              await deleteBook(书目.find((b) => b.book_id === "101") || { book_id: "101", book_name: "测试书A" });
              await new Promise((r) => setTimeout(r, 200));
              log.push("删除后表格行=" + tr().length);
              log.push("删除后提示=" + document.getElementById("msg-novels").textContent);
              log.push("删除后联动刷新远端章节=" + 远端刷新);
              window.api = origApi;
              window.loadRemoteChapters = origRemote;
              return JSON.stringify(log);
            })()`);
            const lines = JSON.parse(out);
            for (const l of lines) console.log("[selftest] " + l);
            const ok =
              lines[0] === "登录后表格行=2" && lines[1] === "表格可见=true" && lines[2] === "目标书籍下拉项=2" &&
              lines[3] === "签约书删除置灰=true" && lines[4] === "删除后表格行=1" &&
              lines[5].includes("已删除《测试书A》") && lines[5].includes("现有 1 本") && lines[6] === "删除后联动刷新远端章节=1";
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "volumes") {
            // 卷模式前端逻辑验证：本地卷展示、按「卷+标题 / 同卷同章号」对齐、卷顺序、item 带 local_volume、卷对照预检
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const 本地章 = [
                { index: 1, num: 1, title: "序章", vol: null, file: "f0.md", wordCount: 10, content: "c0", publishTitle: "第1章 序章" },
                { index: 2, num: 1, title: "广告", vol: "新生", file: "f1.md", wordCount: 11, content: "c1", publishTitle: "第1章 广告" },
                { index: 3, num: 2, title: "上传", vol: "新生", file: "f2.md", wordCount: 12, content: "c2", publishTitle: "第2章 上传" },
                { index: 4, num: 3, title: "新家", vol: "新生", file: "f3.md", wordCount: 13, content: "c3", publishTitle: "第3章 新家" },
                { index: 5, num: 1, title: "文档", vol: "独立", file: "f4.md", wordCount: 14, content: "c4", publishTitle: "第1章 文档" },
                { index: 6, num: 2, title: "单干", vol: "独立", file: "f5.md", wordCount: 15, content: "c5", publishTitle: "第2章 单干" },
              ];
              const origApi = window.api;
              window.api = async (p, o) => {
                if (p.startsWith("/api/book-chapters"))
                  return { path: "/x/书稿", chapters: 本地章, volume_md: "/x/卷.md",
                    volumes: [{ name: "新生", order: 1, declared: true, count: 3 }, { name: "独立", order: 2, declared: true, count: 2 }] };
                if (p.startsWith("/api/volumes/sync")) {
                  const b = JSON.parse(o.body);
                  return { actions: ["将把番茄卷「第一卷：默认」(v1) 改名为「独立」"],
                    volumes: [{ local: "新生", volume_id: "v9", volume_name: "新生", action: "复用同名卷" },
                              { local: "独立", volume_id: "v1", volume_name: "第一卷：默认", action: "改名 → 独立" }] };
                }
                if (p.startsWith("/api/volumes?"))
                  return { volumes: [{ volume_id: "v9", volume_name: "新生", item_count: 3, can_delete: false },
                                     { volume_id: "v1", volume_name: "第一卷：默认", item_count: 4, can_delete: true }] };
                if (p.startsWith("/api/chapters?"))
                  return [
                    { item_id: "9001", title: "第1章 广告", volume_id: "v9" },
                    { item_id: "9002", title: "第2章 上传", volume_id: "v9" },
                    { item_id: "9004", title: "第3章 新的家", volume_id: "v9" }, // 标题不同、章号相同 → 走「同卷同章号」回退
                    { item_id: "9005", title: "第7章 文档", volume_id: "v1" },   // 序号不同、标题相同 → 走「去序号标题」匹配
                    { item_id: "9003", title: "第9章 番外", volume_id: "v1" },   // 番茄独有 → 仅番茄端
                  ];
                return null;
              };
              const log = [];
              document.getElementById("bk-dir").value = "/x/书稿";
              document.getElementById("pub-book").innerHTML = '<option value="1">测试书</option>';
              document.getElementById("pub-book").value = "1";
              await document.getElementById("btn-split").onclick();
              await new Promise((r) => setTimeout(r, 400));
              log.push("加载提示=" + document.getElementById("msg-split").textContent);
              await loadRemoteChapters("1");
              await new Promise((r) => setTimeout(r, 400));
              log.push("合并行数=" + mergedRows.length);
              log.push("顺序=" + mergedRows.map((r) => (r.vol || "书根") + "#" + r.num).join(","));
              log.push("匹配上的本地行=" + mergedRows.filter((r) => r.local && r.remote).length);
              log.push("仅番茄端行=" + mergedRows.filter((r) => !r.local).length);
              log.push("番外所在卷=" + (mergedRows.find((r) => !r.local) || {}).vol);
              const it书根 = rowItem(mergedRows.find((r) => r.local && !r.vol));
              const it新生 = rowItem(mergedRows.find((r) => r.local && r.vol === "新生" && r.num === 1));
              const it独立 = rowItem(mergedRows.find((r) => r.local && r.vol === "独立" && r.num === 1));
              log.push("local_volume=" + JSON.stringify([it书根.local_volume, it新生.local_volume, it独立.local_volume]));
              log.push("更新路径带item_id=" + (mergedRows.find((r) => r.local && r.remote)?.remote ? "yes" : "no"));
              log.push("卷列内容=" + [...document.querySelectorAll("#tbl-merged tbody tr")].slice(0, 3).map((tr) => tr.children[2].textContent.trim()).join("|"));
              await document.getElementById("btn-vol-plan").onclick();
              await new Promise((r) => setTimeout(r, 300));
              log.push("卷对照预检=" + document.getElementById("msg-publish").textContent.replace(/\\n/g, " / "));
              window.api = origApi;
              return JSON.stringify(log);
            })()`);
            const lines = JSON.parse(out);
            for (const l of lines) console.log("[selftest] " + l);
            const ok =
              lines[0].includes("卷 2 个") && lines[0].includes("新生(3章)") &&
              lines[1] === "合并行数=7" &&
              lines[2] === "顺序=书根#1,新生#1,新生#2,新生#3,独立#1,独立#2,独立#9" &&
              lines[3] === "匹配上的本地行=4" && lines[4] === "仅番茄端行=1" && lines[5] === "番外所在卷=独立" &&
              lines[6] === 'local_volume=["","新生","独立"]' && lines[7] === "更新路径带item_id=yes" &&
              lines[8].includes("新生") && lines[9].includes("改名 → 独立");
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "flatvols") {
            // 平铺模式「NN卷-NN章-标题」命名解析回归：真临时目录 + 真 /api/book-chapters（不碰番茄）
            const dir = path.join(app.getPath("temp"), "tomato-flat-selftest");
            fs.rmSync(dir, { recursive: true, force: true });
            fs.mkdirSync(path.join(dir, "书稿"), { recursive: true });
            fs.writeFileSync(
              path.join(dir, "卷.md"),
              "# 自检 卷\n\n## vol_1\n- 名称：甲卷\n- 顺序：1\n\n## vol_2\n- 名称：乙卷\n- 顺序：2\n"
            );
            for (const n of [
              "01卷-01章-甲一.md", // 卷号-章号
              "第一卷-02章-甲二.md", // 中文卷号
              "第2卷-01章-乙一.md",
              "02-02-两段数字.md", // 纯两段数字
              "卷王的诞生.md", // 干扰项：不是卷
              "01卷-02章-甲二-大纲.md", // 干扰项：辅助文件，不算章节
            ])
              fs.writeFileSync(path.join(dir, "书稿", n), `# ${n.replace(/\.(md|txt)$/, "")}\n\n正文段落。\n`);
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const r = await window.api("/api/book-chapters?path=" + encodeURIComponent(${JSON.stringify(path.join(dir, "书稿"))}));
              return JSON.stringify({
                卷: (r.volumes ?? []).map((v) => v.name + "(" + v.count + "章)"),
                章: (r.chapters ?? []).map((c) => (c.vol ?? "书根") + "|" + c.publishTitle),
              });
            })()`);
            const got = JSON.parse(out);
            console.log("[selftest] 本地卷=" + got["卷"].join(" "));
            for (const l of got["章"]) console.log("[selftest] 章 " + l);
            const ok =
              got["卷"].join(",") === "甲卷(2章),乙卷(2章)" &&
              got["章"].join(",") ===
                "书根|第1章 卷王的诞生,甲卷|第2章 甲一,甲卷|第3章 甲二,乙卷|第4章 乙一,乙卷|第5章 两段数字";
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "publish") {
            // 上传过程实时状态 / 当前页跟随 / 上传日志窗口（清除·关闭·重开·1/4 高·滚动跟随）/ 刷新保留当前页 —— 全程假数据，不碰番茄
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const $ = (id) => document.getElementById(id);
              $("card-4").style.display = ""; // 自检里让第 ④ 步卡片可见，才能量到上传日志窗口的实际高度
              // 45 章本地章节（每页 20 行 → 3 页）
              chapters = Array.from({ length: 45 }, (_, i) => ({
                index: i + 1, num: i + 1, title: "章" + (i + 1), vol: null, file: "f" + (i + 1) + ".md",
                content: "正文", wordCount: 100, publishNum: i + 1, publishTitle: "第" + (i + 1) + "章 章" + (i + 1),
              }));
              remoteList = [];
              remoteVols = [];
              localVolumes = [];
              mPageSize = 20;
              mPage = 1;
              mPageBook = "9";
              buildMerged();
              renderMerged();
              $("pub-book").innerHTML = '<option value="9">测试书</option>';
              $("pub-book").value = "9";
              // 全选按钮：初始全勾→文字「取消全选」；点一下全不勾→「全选」；再点一下恢复全勾
              const selAll初始 = $("btn-mselall").textContent;
              $("btn-mselall").click();
              const selAll取消 = mSelSet.size === 0 && $("btn-mselall").textContent === "全选";
              $("btn-mselall").click();
              const selAll恢复 = mSelSet.size === chapters.length && $("btn-mselall").textContent === "取消全选";
              // 章节预览（每行「👁 预览」）：45 行都有按钮；点第 1 行 → 弹窗显示发布标题 + mdToHtml 渲染的正文
              // （走真 /api/chapter-preview——假 fetch 桩还没装，这里是真 fetch）；✕ 关闭
              const prevBtns = [...document.querySelectorAll("#tbl-merged tbody tr .m-prev")];
              prevBtns[0].click();
              await new Promise((r) => setTimeout(r, 250));
              const 预览弹窗 = {
                按钮数: prevBtns.length,
                打开: getComputedStyle($("preview-mask")).display !== "none",
                标题: $("preview-title").textContent,
                正文: $("preview-body").innerHTML,
              };
              $("btn-preview-close").click();
              const 预览已关 = getComputedStyle($("preview-mask")).display === "none";
              clearUplog();
              const origApi = window.api;
              const origFetch = window.fetch;
              const origConfirm = window.confirm;
              window.confirm = () => true;
              let remoteN = 45; // 假番茄端章节数（继续上传场景会改成 40）
              window.api = async (p) => {
                if (p.startsWith("/api/volumes")) return { volumes: [] };
                if (p.startsWith("/api/chapters"))
                  return Array.from({ length: remoteN }, (_, i) => ({ item_id: "900" + i, title: "第" + (i + 1) + "章 章" + (i + 1), volume_id: "", volume_name: "" }));
                return null;
              };
              // 假的流式发布：按请求体里的 items 数逐章推 NDJSON 事件（每 10ms 一行，第 5 个故意失败）
              let pubLast = null; // 记录最近一次 /api/publish 的请求体，供「继续上传」断言
              const stateSeen = new Set(); // 记录状态列出现过的文案（⏳ 是瞬间态，靠快照抓不稳，直接记录）
              const rowSeen = []; // 记录每章写进状态列的文案（定时发布的「HH:MM:SS」上传时间也是瞬态：发布结束后合并表会刷新、状态列回远端态）
              const origSetRowState = window.setRowState;
              window.setRowState = (row, kind, text) => {
                stateSeen.add(text);
                rowSeen.push({ li: row.localIdx, text });
                return origSetRowState(row, kind, text);
              };
              // 「计划」列（children[5]）也是瞬态：定时任务开跑时一次性写满、发布结束合并表重建就清空 → 靠钩子抓
              const planSeen = []; // 每章写进计划列的记录：li=本地章号、text=fmtPlanned 文案、dom=写入后单元格里真实的文字（验证 children[5] 确实写进去了）、ms=计划时刻原始毫秒
              const origSetPlanCell = window.setPlanCell;
              window.setPlanCell = (row, ms) => {
                const text = ms == null ? "" : fmtPlanned(ms);
                const r = origSetPlanCell(row, ms);
                const tr = mergedTrByKey.get(row.key);
                planSeen.push({ li: row.localIdx, text, ms, dom: tr && tr.children[5] ? (tr.children[5].textContent || "").trim() : null });
                return r;
              };
              let 收到signal = false; // 前端有没有把 AbortController 的 signal 传下来（停止按钮的通路）
              const fakeFetch = (path, opts) => {
                if (!String(path).startsWith("/api/publish")) return origFetch(path, opts);
                const body = JSON.parse(opts.body);
                pubLast = body;
                const stopper = { aborted: false }; // 每次请求各自记「是否被停止」
                if (opts && opts.signal) {
                  收到signal = true;
                  if (opts.signal.aborted) stopper.aborted = true;
                  else opts.signal.addEventListener("abort", () => (stopper.aborted = true));
                }
                const n = (body.items || []).length;
                const titleOf = (i) => (body.items[i] && body.items[i].title) || "第" + (i + 1) + "章";
                let k = 0;
                let sentDone = false;
                const enc = new TextEncoder();
                const next = () => {
                  if (stopper.aborted) {
                    // 模拟后端「收到停止 → 收尾 done 事件后断开」
                    if (sentDone) return null;
                    sentDone = true;
                    return JSON.stringify({ type: "done", results: [], stopped: true });
                  }
                  if (k > n * 2) return null;
                  if (k === 0) { k++; return JSON.stringify({ type: "start", total: n }); }
                  const j = k - 1;
                  k++;
                  if (j % 2 === 0) {
                    const i = j / 2;
                    return JSON.stringify({ type: "chap", i, total: n, title: titleOf(i), action: "start" });
                  }
                  const i = (j - 1) / 2;
                  return JSON.stringify({
                    type: "chap", i, total: n, title: titleOf(i), ok: i !== 4,
                    updated: false, volume: "甲卷", itemId: "900" + i, checks: { base: { risks: [] } },
                    error: i === 4 ? "模拟失败：字数不足" : undefined,
                    at: Date.now(), // 真服务端在每章结果里带上传时刻（毫秒）；定时模式下前端据此显示「HH:MM:SS」
                  });
                };
                return Promise.resolve(
                  new Response(
                    new ReadableStream({
                      pull(c) {
                        return new Promise((res) =>
                          setTimeout(() => {
                            const line = next();
                            if (line === null) c.close();
                            else c.enqueue(enc.encode(line + "\\n"));
                            res();
                          }, 10)
                        );
                      },
                    }),
                    { status: 200, headers: { "Content-Type": "application/x-ndjson" } }
                  )
                );
              };
              window.fetch = fakeFetch;
              const cells = () => [...document.querySelectorAll("#tbl-merged tbody tr")].map((tr) => (tr.children[4] || {}).textContent || "");
              const snap = () => ({
                页码: $("merged-pager").textContent,
                视口高: window.innerHeight,
                元素高: $("uplog-body").clientHeight,
                内容高: $("uplog-body").scrollHeight,
                上传中: cells().filter((t) => t.includes("上传中")).length,
                已上传: cells().filter((t) => t.includes("已上传")).length,
                失败: cells().filter((t) => t.includes("失败")).length,
                日志行: $("uplog-body").childElementCount,
                日志滚到底: $("uplog-body").scrollHeight > $("uplog-body").clientHeight && $("uplog-body").scrollTop > 0,
                面板: getComputedStyle($("uplog-panel")).display,
                高度比: Math.round(($("uplog-body").clientHeight / window.innerHeight) * 100),
                pub停: getComputedStyle($("btn-pub-stop")).display, // 「⏹ 停止定时任务」可见性：只有定时任务进行中才显示
              });
              $("pub-gap").value = "2"; // 上传间隔（秒）：界面配置应原样带给后端
              $("pub-batch").value = "10"; // 定时发布：每批章数
              $("pub-batch-gap").value = "5"; // 定时发布：章间隔（秒）
              $("pub-start-at").value = "23:59"; // 定时发布：开始时间（HH:MM）
              $("pub-batch").dispatchEvent(new Event("input")); // 触发定时发布分组的实时预览
              $("pub-batch-gap").dispatchEvent(new Event("input"));
              $("pub-start-at").dispatchEvent(new Event("input"));
              // —— 批次安排条目 UI（2026-12-26 加，同日改「只展开第 1 批 + 逐章可改」）：45 章 / 每批 10 → 第 1 批 10 条；
              //    手改的章保留时间、改每批章数只调第 1 批行数不重算手改 ——
              const bpList = () => [...document.querySelectorAll("#pub-batch-plan-list input[type=datetime-local]")];
              const 批次显示 = getComputedStyle($("pub-batch-plan")).display !== "none";
              const 批次条数 = bpList().length;
              const 手改时刻 = Date.now() + 5 * 3600 * 1000;
              window.chapterManual.set(1, 手改时刻);
              $("pub-batch").dispatchEvent(new Event("input")); // 重渲染：第 2 章用手动时刻、带「已改」标记
              const 手改行一致 = bpList()[1].value === window.toLocalInputValue(手改时刻);
              const 已改标记 = $("pub-batch-plan-list").textContent.includes("已改");
              const 摘要带第1批 = $("pub-batch-plan-sum").textContent.includes("第1批");
              $("pub-batch").value = "5"; // 改每批章数 → 第 1 批只剩 5 行，手改的章（下标 1）时间保留
              $("pub-batch").dispatchEvent(new Event("input"));
              const 改后条数 = bpList().length;
              const 改后手改保留 = bpList()[1].value === window.toLocalInputValue(手改时刻);
              // 恢复现场：清手改 + 每批章数回 10（别影响后面全书上传的计划列/请求体断言）
              window.chapterManual.clear();
              $("pub-batch").value = "10";
              $("pub-start-at").dispatchEvent(new Event("input"));
              const 恢复条数 = bpList().length;
              const 预览开 = $("pub-batch-preview").textContent;
              const rowSeenBase1 = rowSeen.length; // 全书上传（立即发布）基线：之后的 setRowState 不应带「HH:MM:SS」上传时间
              const planBase1 = planSeen.length; // 计划列基线：全书上传（立即发布）不该写计划列
              const p = $("btn-publish-all").onclick();
              await new Promise((r) => setTimeout(r, 150));
              const s1 = snap();
              await new Promise((r) => setTimeout(r, 350));
              const mid = snap();
              await p;
              const 间隔秒 = pubLast.gap_sec; // 全书上传带过去的间隔
              // 全书上传 = 立即发布（2026-12-26 改：只有定时发布分组的「▶ 确定」走番茄端定时）：
              // 定时发布配置填着（批=10/章间隔=5/开始 23:59）请求体也应是 batch_size=0 / start_at=""
              const 批章数 = pubLast.batch_size;
              const 批间隔秒 = pubLast.batch_gap_sec;
              const 开始时刻 = pubLast.start_at;
              const 立即 = {
                计划未写: planSeen.length === planBase1, // 计划列一格不写（只有定时任务才写）
                章无时间: !rowSeen.slice(rowSeenBase1).some((x) => /[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/.test(x.text)), // 每章状态不带上传时间
              };
              await new Promise((r) => setTimeout(r, 250)); // 发布结束后服务端会自动刷新一次（只刷状态、保留当前页）
              const after = snap();
              const 勾选 = mSelSet.size;
              const 摘要 = $("msg-publish").textContent;
              window.fetch = origFetch;
              window.confirm = origConfirm;
              // 日志窗口控件：清除 → 关闭 → 重新打开 → 恢复高度
              $("btn-uplog-clear").click();
              const 清除后 = $("uplog-body").childElementCount;
              $("btn-uplog-close").click();
              const 关闭后面板 = getComputedStyle($("uplog-panel")).display;
              const 关闭后按钮 = getComputedStyle($("btn-uplog-open")).display;
              $("btn-uplog-open").click();
              const 重开后面板 = getComputedStyle($("uplog-panel")).display;
              const 高度 = $("uplog-body").style.height;
              $("uplog-body").style.height = "400px";
              $("btn-uplog-reset").click();
              const 恢复高度 = $("uplog-body").style.height;
              // —— 继续上传全书：番茄端假设为只有前 40 章 → 应跳过前 40 章、从第 41 章起发 5 章（第 5 个失败）——
              remoteN = 40;
              clearUplog();
              window.fetch = fakeFetch; // 上一场景结束后 fetch 已还原，这里再打桩（否则会打真接口）
              window.confirm = () => true; // 上一场景结束后 confirm 已还原，这里再打桩
              const rowOf = (li) => mergedTrByKey.get(mergedRows.find((r) => r.localIdx === li).key);
              const cellOf = (li) => ((rowOf(li).children[4] || {}).textContent || "").trim();
              const r1前 = cellOf(0);
              $("pub-gap").value = ""; // 间隔清空 → 应回落到默认 1 秒
              $("pub-batch").value = ""; // 每批章数清空 → 应回落到默认 0（不分批）
              $("pub-batch-gap").value = ""; // 章间隔清空 → 应回落到默认 3600 秒
              $("pub-start-at").value = ""; // 开始时间清空 → 应回落为空（不等待）
              $("pub-batch").dispatchEvent(new Event("input")); // 清空后预览应回到「未开启」
              $("pub-batch-gap").dispatchEvent(new Event("input"));
              $("pub-start-at").dispatchEvent(new Event("input"));
              const 预览关 = $("pub-batch-preview").textContent;
              const planBase2 = planSeen.length; // 计划列基线：定时配置全清空时 setPlanCell 应一次都不被调
              const p2 = $("btn-publish-resume").onclick();
              await new Promise((r) => setTimeout(r, 120));
              const 续传中 = { r41: cellOf(40), r1: cellOf(0) };
              await p2;
              const 续传 = {
                请求章数: pubLast.items.length,
                请求首章: pubLast.items[0].title,
                r41: 续传中.r41, // 进行中快照，仅参考：打包版可能 120ms 还没发到第 41 章
                r41完成: cellOf(40),
                r41无时间: !/[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/.test(cellOf(40)), // 定时配置全清空 → 每章状态不带上传时间
                r1未动: 续传中.r1 === r1前,
                摘要: $("msg-publish").textContent,
                间隔秒: pubLast.gap_sec,
                批章数: pubLast.batch_size,
                批间隔秒: pubLast.batch_gap_sec,
                开始时刻: pubLast.start_at, // 开始时间清空后应传空串（后端视为不等待）
                日志: [...$("uplog-body").children].some((d) => d.textContent.includes("继续上传全书")),
                计划未写: planSeen.length === planBase2, // 定时配置全清空（开始时刻空 + 不分批）→ 计划列一格都不写
              };
              // —— 停止按钮：上传进行中点「⏹ 停止上传」→ 后续章节不再提交 ——
              // （全书上传 = 立即发布，与定时发布配置无关：配置保持续传场景的清空状态；「⏹ 停止定时任务」也不应出现）
              clearUplog();
              const rowKeep = rowOf(19); // 第 20 章：停在第 1 页时它一定还没轮到
              const cellKeep前 = (rowKeep.children[4] || {}).textContent || "";
              const p3 = $("btn-publish-all").onclick();
              await new Promise((r) => setTimeout(r, 120));
              const 停止按钮显示中 = getComputedStyle($("btn-publish-stop")).display;
              const 停止2显示中 = getComputedStyle($("btn-publish-stop2")).display; // 章节总表操作行的第二个停止按钮
              const 定时停隐藏 = getComputedStyle($("btn-pub-stop")).display === "none"; // 立即发布不显示「⏹ 停止定时任务」
              const 已上传中 = cells().filter((t) => t.includes("已上传")).length;
              $("btn-publish-stop2").click(); // 点新加的第二个按钮，验证它也能停
              await p3;
              const 停止 = {
                进行中显示: 停止按钮显示中,
                进行中显示2: 停止2显示中,
                定时停隐藏,
                收到signal: 收到signal,
                已上传中,
                状态: $("pub-status").textContent, // 定时任务状态栏：被停止后应显示「已停止」
                摘要: $("msg-publish").textContent,
                未提交数: Number(($("msg-publish").textContent.match(/后续 ([0-9]+) 章未提交/) || [])[1] || -1), // 摘要里「后续 N 章未提交」的 N（注入脚本里别用 \d，模板串会吞反斜杠）
                日志: [...$("uplog-body").children].some((d) => d.textContent.includes("收到停止请求")),
                结束后显示: getComputedStyle($("btn-publish-stop")).display,
                结束后显示2: getComputedStyle($("btn-publish-stop2")).display,
                按钮文字: $("btn-publish-stop").textContent,
                按钮文字2: $("btn-publish-stop2").textContent,
                未轮到的行未动: ((rowOf(19).children[4] || {}).textContent || "") === cellKeep前,
              };
              // —— ▶ 确定（定时发布分组，唯一走番茄端定时的入口；2026-12-26 改「只有确定走定时」）——
              // 重新填上定时发布配置（续传场景清空过；后面的确定 B/重设/停止定时任务都沿用这套）
              $("pub-batch").value = "10";
              $("pub-batch-gap").value = "5";
              $("pub-start-at").value = "23:59";
              $("pub-batch").dispatchEvent(new Event("input"));
              $("pub-batch-gap").dispatchEvent(new Event("input"));
              $("pub-start-at").dispatchEvent(new Event("input"));
              // A：remoteN=0 → 45 章全要传 → 定时配置透传 + 计划列写满 45 章（批内 5000ms / 批边界 86355000ms）
              remoteN = 0;
              await new Promise((r) => setTimeout(r, 250)); // 等停止场景结束时的自动刷新落定
              clearUplog();
              const planBaseA = planSeen.length; // 确定 A 的计划列基线
              const pA = $("btn-pub-go").onclick();
              await pA;
              const planA = planSeen.slice(planBaseA);
              const 确定A = {
                请求章数: pubLast.items.length,
                批章数: pubLast.batch_size,
                批间隔秒: pubLast.batch_gap_sec,
                开始时刻: pubLast.start_at,
                状态: $("pub-status").textContent,
                摘要: $("msg-publish").textContent,
              };
              await new Promise((r) => setTimeout(r, 250)); // 等确定 A 收尾的自动刷新落定
              // B：番茄端仍是前 40 章 → 应从第 41 章起发 5 章（发布范围=第一个未上传章起）；状态栏显示最终进度
              remoteN = 40;
              clearUplog();
              // 每章状态的「HH:MM:SS」上传时间靠 rowSeen 钩子抓（发布结束后 doPublish 会不 await 地刷新合并表、状态列回远端态，await 后再读单元格是竞态）
              const planBase4 = planSeen.length; // 计划列基线：确定场景应新写 5 章（第 41~45 章）
              const p4 = $("btn-pub-go").onclick();
              await p4;
              const plan4 = planSeen.slice(planBase4); // 确定场景的计划列：5 章、单批（5≤10）、章间隔 5 秒（pub-batch-gap=5）→ 相邻章恰差 5000ms
              const 章41文案 = rowSeen.filter((x) => x.li === 40).map((x) => x.text).join("|");
              const 章45文案 = rowSeen.filter((x) => x.li === 44).map((x) => x.text).join("|");
              const 确定 = {
                请求章数: pubLast.items.length,
                请求首章: pubLast.items[0].title,
                批章数: pubLast.batch_size,
                开始时刻: pubLast.start_at,
                章41状态: 章41文案,
                章41带时间: /[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/.test(章41文案), // 定时模式开着 → 每章状态带「HH:MM:SS」上传时间
                章45带时间: /[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/.test(章45文案), // 失败的那章也带时间
                状态: $("pub-status").textContent,
                日志: [...$("uplog-body").children].some((d) => d.textContent.includes("继续上传全书")),
                摘要: $("msg-publish").textContent,
              };
              // —— ▶ 确定重设：已有上传任务（立即发布）在跑时点「▶ 确定」→ 确认框写明「按定时发布配置重新开始」→ 中断旧任务、按定时配置重开（续传范围 5 章）——
              clearUplog();
              const confirms2 = []; // 收集全部确认框文案（旧任务/重设/新任务各弹一次，重设那条要单独认出来）
              window.confirm = (t) => { confirms2.push(String(t)); return true; };
              const 状态seen = []; // setPubStatus 钩子：「重设中」是瞬间态（会被新任务覆盖），靠钩子记录
              const origSetPubStatus = window.setPubStatus;
              window.setPubStatus = (text, cls) => { 状态seen.push(text); return origSetPubStatus(text, cls); };
              const p5 = $("btn-publish-all").onclick(); // 旧任务：45 章全书上传（立即发布；10ms/事件，150ms 时还在跑）
              await new Promise((r) => setTimeout(r, 150));
              const p6 = $("btn-pub-go").onclick();
              await p6;
              await p5;
              const 重设框 = confirms2.find((t) => t.includes("按定时发布配置重新开始")) || ""; // 旧任务是立即发布 → 措辞区分「上传任务」
              const 重设 = {
                确认框: 重设框 !== "",
                新配置文案: 重设框.includes("23:59 开始，每 10 章一批（一批一天）、章间隔 5 秒"),
                请求章数: pubLast.items.length,
                请求首章: pubLast.items[0].title,
                状态: $("pub-status").textContent,
                日志: [...$("uplog-body").children].some((d) => d.textContent.includes("按定时发布配置重新开始")),
                摘要: $("msg-publish").textContent,
                见过运行中: 状态seen.some((t) => t.includes("定时任务运行中")),
                见过重设中: 状态seen.some((t) => t.includes("正在按新配置重新开始")),
              };
              window.confirm = origConfirm;
              window.setPubStatus = origSetPubStatus;
              // —— ⏹ 停止定时任务（btn-pub-stop）：定时任务进行中可见可点 → 停止后状态「已停止」、按钮隐藏 ——
              // 用「▶ 确定」（唯一走定时的入口；remoteN=0 → 45 章全量，10ms/事件）跑定时任务，150ms 时还在跑，够点停止
              remoteN = 0;
              await new Promise((r) => setTimeout(r, 250)); // 等重设场景结束时的自动刷新落定
              clearUplog();
              window.confirm = () => true;
              const p7 = $("btn-pub-go").onclick();
              await new Promise((r) => setTimeout(r, 150));
              const 停中显示 = getComputedStyle($("btn-pub-stop")).display;
              const 停中文案 = $("btn-pub-stop").textContent;
              const 停中可用 = $("btn-pub-stop").disabled === false;
              const 停中状态 = $("pub-status").textContent;
              $("btn-pub-stop").click(); // 点「⏹ 停止定时任务」
              await p7;
              await new Promise((r) => setTimeout(r, 50)); // 等收尾的自动刷新落定
              const 停定时 = {
                进行中显示: 停中显示,
                进行中文案: 停中文案,
                进行中可用: 停中可用,
                进行中状态: 停中状态,
                状态: $("pub-status").textContent,
                结束后显示: getComputedStyle($("btn-pub-stop")).display,
              };
              window.confirm = origConfirm;
              // —— ⏮ 撤销定时发布：全书/所选 → POST /api/timer/cancel（请求体形态）+ 确认框拦截 + 结果报告 ——
              const undoAllBtn = $("btn-timer-cancel-all");
              const undoSelBtn = $("btn-timer-cancel-sel");
              const undoBtnsExist = !!undoAllBtn && !!undoSelBtn &&
                undoAllBtn.textContent.includes("撤销全书定时") && undoSelBtn.textContent.includes("撤销所选定时");
              // 扩展 window.api 桩：/api/timer/cancel 记请求体、按 cancelResp 回假结果（其余走原桩）
              const prevApiUndo = window.api;
              const cancelReqs = [];
              let cancelResp = { total: 2, cancelled: 2, failed: 0, skipped: [], results: [
                { item_id: "9000", title: "第1章 章1", ok: true },
                { item_id: "9001", title: "第2章 章2", ok: true },
              ] };
              window.api = async (p, opts) => {
                if (String(p).startsWith("/api/timer/cancel")) {
                  cancelReqs.push(JSON.parse(opts.body));
                  return cancelResp;
                }
                return prevApiUndo(p, opts);
              };
              // 全书：确认框取消 → 不发请求
              let undoConfirmText = "";
              window.confirm = (t) => { undoConfirmText = t; return false; };
              await undoAllBtn.onclick();
              const undoNoConfirm = cancelReqs.length === 0;
              // 全书：确认 → 请求体只有 book_id（无 item_ids，服务端全书扫描）；报告含撤销章数
              window.confirm = (t) => { undoConfirmText = t; return true; };
              await undoAllBtn.onclick();
              await new Promise((r) => setTimeout(r, 80)); // 等收尾的自动刷新落定
              const undoAll = {
                请求数: cancelReqs.length,
                书: cancelReqs[0]?.book_id,
                无itemIds: cancelReqs[0] && !("item_ids" in cancelReqs[0]),
                报告: $("msg-publish").textContent,
                确认框带撤销: undoConfirmText.includes("撤销"),
                日志: [...$("uplog-body").children].some((d) => d.textContent.includes("撤销全书定时")),
              };
              // 所选：先让远端章进表（remoteN=45），勾前 3 行 → 请求体带这 3 行的 item_ids
              remoteN = 45;
              await loadRemoteChapters("9", { keepPage: true, keepSel: true });
              await new Promise((r) => setTimeout(r, 80));
              mSelSet = new Set(mergedRows.slice(0, 3).map((r) => r.key));
              updateMSelCount();
              window.confirm = () => true;
              await undoSelBtn.onclick();
              await new Promise((r) => setTimeout(r, 80));
              const undoSel = {
                请求数: cancelReqs.length,
                itemIds: cancelReqs[1]?.item_ids,
                报告: $("msg-verify").textContent,
              };
              // 全跳过：回 total=0 + skipped=3 → 报告「3 章已跳过」
              cancelResp = { total: 0, cancelled: 0, failed: 0, results: [], skipped: [
                { item_id: "9000", title: "第1章 章1", message: "该章未设定定时，已跳过" },
                { item_id: "9001", title: "第2章 章2", message: "该章未设定定时，已跳过" },
                { item_id: "9002", title: "第3章 章3", message: "该章未设定定时，已跳过" },
              ] };
              mSelSet = new Set(mergedRows.slice(0, 3).map((r) => r.key));
              window.confirm = () => true;
              await undoSelBtn.onclick();
              await new Promise((r) => setTimeout(r, 80));
              const undoSelSkip = { 报告: $("msg-verify").textContent };
              window.api = prevApiUndo;
              window.confirm = origConfirm;
              // —— 底部状态栏：悬停按钮显示 title（无 title 显示按钮文字），移开非按钮区域恢复「就绪」——
              const hover = (el) => el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
              hover($("btn-split"));
              const 状态栏悬停split = $("statusbar").textContent;
              hover($("btn-publish"));
              const 状态栏悬停pub = $("statusbar").textContent;
              hover($("card-4").querySelector("h2"));
              const 状态栏移开 = $("statusbar").textContent;
              const 状态栏按钮无括号 = ["btn-split", "btn-publish-all", "btn-publish", "btn-publish-resume", "btn-publish-stop", "btn-publish-stop2"].every(
                (id) => !/[（(]/.test($(id).textContent)
              );
              window.api = origApi;
              window.setRowState = origSetRowState;
              return JSON.stringify({ s1, mid, after, 勾选, 摘要, 间隔秒, 批章数, 批间隔秒, 开始时刻, 批次安排: { 显示: 批次显示, 条数: 批次条数, 手改行一致, 已改标记, 摘要带第1批, 改后条数, 改后手改保留, 恢复条数 }, 立即, planA, plan4, 确定A, 预览开, 预览关, 清除后, 关闭后面板, 关闭后按钮, 重开后面板, 高度, 恢复高度, 状态文案: [...stateSeen], 续传, 停止, 确定, 重设, 停定时, 收到signal, 状态栏悬停split, 状态栏悬停pub, 状态栏移开, 状态栏按钮无括号, selAll初始, selAll取消, selAll恢复, 预览弹窗, 预览已关, undoBtnsExist, undoNoConfirm, undoAll, undoSel, undoSelSkip });
            })()`);
            const got = JSON.parse(out);
            console.log("[selftest] 150ms=" + JSON.stringify(got.s1));
            console.log("[selftest] 500ms=" + JSON.stringify(got.mid));
            console.log("[selftest] 结束=" + JSON.stringify(got.after));
            console.log(`[selftest] 勾选=${got.勾选} 清除后=${got.清除后} 关闭=${got.关闭后面板}/${got.关闭后按钮} 重开=${got.重开后面板} 高度=${got.高度}→${got.恢复高度}`);
            console.log("[selftest] 状态文案=" + JSON.stringify(got.状态文案));
            console.log("[selftest] 摘要=" + got.摘要);
            console.log("[selftest] 续传=" + JSON.stringify(got.续传));
            console.log(`[selftest] 上传间隔 全书=${got.间隔秒}s 续传(空输入回落)=${got.续传.间隔秒}s`);
            console.log(`[selftest] 立即发布 全书(定时配置填着也不走定时)=每批${got.批章数}章/间隔${got.批间隔秒}s/开始${got.开始时刻 || "(空)"}/计划未写=${got.立即.计划未写}/章无时间=${got.立即.章无时间} 续传=每批${got.续传.批章数}章/开始${got.续传.开始时刻 || "(空)"}`);
            console.log(`[selftest] 定时发布(仅「▶ 确定」) 确定A=每批${got.确定A.批章数}章/间隔${got.确定A.批间隔秒}s/开始${got.确定A.开始时刻}/计划列${got.planA.length}章 确定B=开始${got.确定.开始时刻}/计划列${got.plan4.length}章 续传未写=${got.续传.计划未写}`);
            console.log(`[selftest] 定时发布预览 开="${got.预览开}" 关="${got.预览关}"`);
            console.log("[selftest] 停止=" + JSON.stringify(got.停止));
            console.log("[selftest] 确定按钮=" + JSON.stringify(got.确定));
            console.log("[selftest] 确定重设=" + JSON.stringify(got.重设));
            console.log("[selftest] 停止定时任务=" + JSON.stringify(got.停定时));
            console.log("[selftest] 撤销定时=" + JSON.stringify({ 按钮: got.undoBtnsExist, 拦截: got.undoNoConfirm, 全书: got.undoAll, 所选: got.undoSel, 跳过: got.undoSelSkip }));
            console.log(`[selftest] 状态栏 split="${got.状态栏悬停split}" pub="${got.状态栏悬停pub}" 移开="${got.状态栏移开}" 按钮无括号=${got.状态栏按钮无括号}`);
            const 四分之一 = (n) => n >= 22 && n <= 28;
            const 计划格式 = (t) => /^([0-9]{2}:[0-9]{2}:[0-9]{2}|次日 [0-9]{2}:[0-9]{2}|[0-9]{1,2}-[0-9]{2} [0-9]{2}:[0-9]{2})$/.test(t); // fmtPlanned 三种格式：当天 HH:MM:SS / 次日 HH:MM / M-D HH:MM
            const ok =
              got.mid.面板 !== "none" &&
              got.s1.日志行 >= 8 &&
              got.状态文案.some((t) => t.includes("上传中")) && // ⏳ 靠 setRowState 钩子记录，不靠快照撞时机
              got.mid.已上传 + got.mid.失败 >= 5 &&
              got.mid.已上传 + got.mid.失败 < 45 &&
              got.mid.日志行 >= 20 &&
              got.mid.日志滚到底 === true &&
              四分之一(got.mid.高度比) &&
              got.after.页码.includes("第 3 / 3 页") &&
              got.after.已上传 === 45 &&
              got.勾选 === 45 &&
              // 章节预览：每行都有「👁 预览」按钮、点开弹窗（发布标题 + mdToHtml 正文）、✕ 关闭
              got.预览弹窗.按钮数 === 45 &&
              got.预览弹窗.打开 === true &&
              got.预览弹窗.标题 === "第1章 章1" &&
              got.预览弹窗.正文.includes("<p>正文</p>") &&
              got.预览已关 === true &&
              got.摘要.includes("成功 44 / 45") &&
              got.清除后 === 0 &&
              got.关闭后面板 === "none" &&
              got.关闭后按钮 !== "none" &&
              got.重开后面板 !== "none" &&
              got.恢复高度 === "25vh" &&
              // 继续上传全书：只从第一个未上传章节（第 41 章）起发 5 章，前面的行不动
              got.续传.请求章数 === 5 &&
              got.续传.请求首章 === "第41章 章41" &&
              got.续传.r41完成.includes("✅") &&
              got.续传.r1未动 === true &&
              got.续传.摘要.includes("成功 4 / 5") &&
              got.续传.日志 === true &&
              // 上传间隔：界面填 2 秒 → 请求体 gap_sec=2；清空 → 回落默认 1 秒
              got.间隔秒 === 2 &&
              got.续传.间隔秒 === 1 &&
              // 立即发布（2026-12-26 改：只有定时发布分组的「▶ 确定」走番茄端定时）：全书上传配置填着（批=10/章间隔=5/开始 23:59）
              // → 请求体仍 batch_size=0 / batch_gap_sec=3600 / start_at=""，计划列不写、章状态不带时间、不显示「⏹ 停止定时任务」；
              // 续传（空输入）→ 回落默认（0 不分批 / 3600 秒 / 空串）
              got.批章数 === 0 &&
              got.批间隔秒 === 3600 &&
              got.开始时刻 === "" &&
              got.s1.pub停 === "none" &&
              got.立即.计划未写 === true &&
              got.立即.章无时间 === true &&
              got.续传.批章数 === 0 &&
              got.续传.批间隔秒 === 3600 &&
              // 定时发布分组：实时预览随输入更新（开启写「每 N 章一批（一批一天）+ 批内章间隔」，清空回到「未开启」）
              got.预览开.includes("每 10 章一批") &&
              got.预览开.includes("批内章间隔 5 秒") &&
              got.预览关 === "未开启：全部章节一次发完" &&
              // 定时发布：开始时间——界面填 23:59 → 「▶ 确定」请求体 start_at="23:59"、预览带开始时刻；清空 → 空串（不等待）
              got.确定A.开始时刻 === "23:59" &&
              got.预览开.includes("23:59 开始") &&
              got.续传.开始时刻 === "" &&
              // 批次安排条目：45章/每批10→只展开第1批 10 条可见；手改章时间一致+「已改」标记+摘要带「第1批」；改每批章数 5→5 条且手改保留；清手改回 10 条
              got.批次安排.显示 === true &&
              got.批次安排.条数 === 10 &&
              got.批次安排.手改行一致 === true &&
              got.批次安排.已改标记 === true &&
              got.批次安排.摘要带第1批 === true &&
              got.批次安排.改后条数 === 5 &&
              got.批次安排.改后手改保留 === true &&
              got.批次安排.恢复条数 === 10 &&
              // 停止上传：进行中两个按钮都可见、signal 传到 fetch（点的是第二个按钮）、停止后措辞正确、两处按钮复位、确实没把剩下的章发完
              got.停止.进行中显示 !== "none" &&
              got.停止.进行中显示2 !== "none" &&
              got.停止.定时停隐藏 === true && // 立即发布不显示「⏹ 停止定时任务」
              got.停止.收到signal === true &&
              got.停止.已上传中 > 0 &&
              got.停止.摘要.includes("已停止") &&
              got.停止.未提交数 >= 30 &&
              got.停止.日志 === true &&
              got.停止.结束后显示 === "none" &&
              got.停止.结束后显示2 === "none" &&
              got.停止.按钮文字 === "⏹ 停止上传" &&
              got.停止.按钮文字2 === "⏹ 停止上传" &&
              got.停止.未轮到的行未动 === true &&
              // ▶ 确定 A（remoteN=0 → 45 章全量）：定时配置透传（批=10/章间隔=5/开始 23:59）、状态栏最终进度（第 5 章模拟失败）
              got.确定A.请求章数 === 45 &&
              got.确定A.批章数 === 10 &&
              got.确定A.批间隔秒 === 5 &&
              got.确定A.状态.includes("已提交 45/45") &&
              got.确定A.状态.includes("失败 1") &&
              got.确定A.摘要.includes("成功 44 / 45") &&
              // ▶ 确定 B：发布范围=从第一个未上传章起（第 41 章起共 5 章）、定时配置透传、状态栏显示最终进度（第 5 章模拟失败）
              got.确定.请求章数 === 5 &&
              got.确定.请求首章 === "第41章 章41" &&
              got.确定.批章数 === 10 &&
              got.确定.开始时刻 === "23:59" &&
              got.确定.状态.includes("已提交 5/5") &&
              got.确定.状态.includes("失败 1") &&
              got.确定.日志 === true &&
              got.确定.摘要.includes("成功 4 / 5") &&
              // 定时发布每章上传时间：开着定时（开始时间/分批）→ 每章状态带「HH:MM:SS」（失败的章也带）；配置全清空（续传场景）→ 不带
              got.确定.章41带时间 === true &&
              got.确定.章45带时间 === true &&
              got.续传.r41无时间 === true &&
              // 计划列（定时任务开跑时一次性写满）：「▶ 确定」A 写满 45 章、单元格文字=fmtPlanned 文案、批内相邻章恰差 5000ms（章间隔）、
              // 批边界差 86355000ms（= 1 天 - 9×章间隔，下一批向后顺延一天）；「▶ 确定」B 写第 41~45 章（单批、章间隔 5 秒 → 相邻差 5000ms）；
              // 全书上传（立即发布）/ 续传一格不写
              got.planA.length === 45 &&
              got.planA.every((x, i) => x.li === i && x.dom === x.text && 计划格式(x.text)) &&
              got.planA.every((x, i) => i === 0 || x.ms - got.planA[i - 1].ms === (i % 10 === 0 ? 86355000 : 5000)) &&
              got.plan4.length === 5 &&
              got.plan4.every((x, i) => x.li === 40 + i && x.dom === x.text && 计划格式(x.text)) &&
              got.plan4.every((x, i) => i === 0 || x.ms - got.plan4[i - 1].ms === 5000) &&
              got.续传.计划未写 === true &&
              // ▶ 确定重设：旧任务是立即发布（全书上传）→ 确认框写明「已有上传任务在跑。按定时发布配置重新开始？」+ 新配置摘要；
              // 旧任务被中断后按定时配置重开（续传范围 5 章）；状态栏见过「定时任务运行中」与「正在按新配置重新开始」两个瞬间态（靠 setPubStatus 钩子）
              got.重设.确认框 === true &&
              got.重设.新配置文案 === true &&
              got.重设.请求章数 === 5 &&
              got.重设.请求首章 === "第41章 章41" &&
              got.重设.状态.includes("已提交 5/5") &&
              got.重设.日志 === true &&
              got.重设.摘要.includes("成功 4 / 5") &&
              got.重设.见过运行中 === true &&
              got.重设.见过重设中 === true &&
              // ⏹ 停止定时任务：定时任务进行中按钮可见/可点/文字正确、状态栏「运行中」；点它 → 收尾「已停止」、结束后按钮隐藏
              got.停定时.进行中显示 !== "none" &&
              got.停定时.进行中文案 === "⏹ 停止定时任务" &&
              got.停定时.进行中可用 === true &&
              got.停定时.进行中状态.includes("定时任务运行中") &&
              got.停定时.状态.includes("已停止") &&
              got.停定时.结束后显示 === "none" &&
              // ⏮ 撤销定时发布：按钮存在；全书确认拦截/请求体只有 book_id/报告含章数；所选带 item_ids；全跳过报告
              got.undoBtnsExist === true &&
              got.undoNoConfirm === true &&
              got.undoAll.请求数 === 1 &&
              got.undoAll.书 === "9" &&
              got.undoAll.无itemIds === true &&
              got.undoAll.确认框带撤销 === true &&
              got.undoAll.日志 === true &&
              got.undoAll.报告.includes("已撤销 2 章") &&
              got.undoSel.请求数 === 2 &&
              JSON.stringify(got.undoSel.itemIds) === '["9000","9001","9002"]' &&
              got.undoSel.报告.includes("已撤销 2 章") &&
              got.undoSelSkip.报告.includes("3 章已跳过") &&
              // 状态栏：悬停 btn-split 显示其 title、悬停 btn-publish 显示其 title、移开恢复「就绪」、按钮文字无括号
              got.状态栏悬停split === "成功后生成下方章节总表" &&
              got.状态栏悬停pub === "逐章提交，遇错即停" &&
              got.状态栏移开 === "就绪" &&
              got.状态栏按钮无括号 === true &&
              // 全选按钮：初始全勾→「取消全选」；点一下全不勾→「全选」；再点一下恢复全勾→「取消全选」
              got.selAll初始 === "取消全选" &&
              got.selAll取消 === true &&
              got.selAll恢复 === true;
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "docmode") {
            // 单文档拆章 + Word 读取回归：整本一个文件（txt/docx/md 结果要一致）、平铺 docx、旧版 .doc 提醒、浏览面板列出文档
            const dir = path.join(app.getPath("temp"), "tomato-doc-selftest");
            fs.rmSync(dir, { recursive: true, force: true });
            fs.mkdirSync(path.join(dir, "单文档"), { recursive: true });
            fs.mkdirSync(path.join(dir, "平铺docx"), { recursive: true });
            fs.writeFileSync(
              path.join(dir, "单文档", "卷.md"),
              "# 自检 卷\n\n## vol_1\n- 名称：甲卷\n- 顺序：1\n\n## vol_2\n- 名称：乙卷\n- 顺序：2\n"
            );
            const 本文 = [
              "书名：测试稿",
              "简介：整本放在一个文件里的自检稿。",
              "",
              "楔子",
              "",
              "楔子正文，足够长的一段，用来说明它也会被当成一章来处理。",
              "",
              "第一卷 新生",
              "",
              "第1章 甲一",
              "",
              "甲一正文第一段。",
              "7",
              "甲一正文第二段。",
              "",
              "第2章 甲二",
              "",
              "甲二正文。",
              "",
              "第二卷",
              "",
              "第三章 乙一",
              "",
              "乙一正文，属于第二卷。",
              "",
              "尾声",
              "",
              "收尾正文，这一段也够长，同样当成一章来处理。",
            ];
            fs.writeFileSync(path.join(dir, "单文档", "整本.txt"), 本文.join("\n"));
            fs.writeFileSync(path.join(dir, "单文档", "整本.docx"), makeDocxBuffer(本文));
            // md 版：同样的内容，标题行写成 ## 第N章 / ## 第N卷，拆章结果要与 txt 完全一致
            fs.writeFileSync(
              path.join(dir, "单文档", "整本.md"),
              本文.map((l) => (/^(楔子|尾声)$|^第[一二三123]章\s|^第[一二]卷(\s|$)/.test(l) ? `## ${l}` : l)).join("\n")
            );
            fs.writeFileSync(path.join(dir, "平铺docx", "01卷-01章-甲一.docx"), makeDocxBuffer(["甲一平铺正文第一段。", "甲一平铺正文第二段。"]));
            fs.writeFileSync(path.join(dir, "平铺docx", "01卷-02章-甲二.docx"), makeDocxBuffer(["甲二平铺正文。"]));
            fs.writeFileSync(path.join(dir, "平铺docx", "01卷-03章-甲三.doc"), "旧版 doc 内容");
            // 嵌套章节目录：正文 .txt（旁边有按名字排更前的 -大纲.txt 干扰）+ 章节.txt 兜底名 + md/txt 同名时 md 优先
            const nested = path.join(dir, "嵌套txt");
            for (const d of ["第01章-正文txt", "第02章-章节txt", "第03章-md优先"]) fs.mkdirSync(path.join(nested, d), { recursive: true });
            fs.writeFileSync(path.join(nested, "第01章-正文txt", "01-正文txt-大纲.txt"), "这是大纲，不能被当成正文。");
            fs.writeFileSync(path.join(nested, "第01章-正文txt", "01-正文txt.txt"), "第一章正文，来自 txt 文件。");
            fs.writeFileSync(path.join(nested, "第02章-章节txt", "章节.txt"), "第二章正文，章节.txt 兜底名。");
            fs.writeFileSync(path.join(nested, "第03章-md优先", "03-md优先.txt"), "不该被选中的 txt 正文。");
            fs.writeFileSync(path.join(nested, "第03章-md优先", "03-md优先.md"), "# 03-md优先\n\n第三章正文，md 优先。");
            // 编码自动识别：GBK/ANSI 的 txt（Windows 记事本常见）与 UTF-16LE BOM 的 txt 都要正确读出中文
            fs.mkdirSync(path.join(dir, "编码"), { recursive: true });
            fs.writeFileSync(
              path.join(dir, "编码", "gbk.txt"),
              Buffer.from("b5da31d5c220bcd70a0ad5e2cac72047424b20b1e0c2ebb5c4d5fdcec4a1a30a", "hex") // GBK：「第1章 甲\n\n这是 GBK 编码的正文。\n」
            );
            fs.writeFileSync(path.join(dir, "编码", "u16.txt"), Buffer.from("\ufeff第1章 乙\n\n这是 UTF-16 编码的正文。\n", "utf16le"));
            // 连写标题夹具：「第一卷争斗与善意」「第一章破碎」（章/卷后无空格、独立成行）应识别；
            // 「第二章再议」短且无标点、但上一行是正文（不独立成行），不能当标题
            fs.mkdirSync(path.join(dir, "连写"), { recursive: true });
            fs.writeFileSync(
              path.join(dir, "连写", "连写.md"),
              [
                "第一卷争斗与善意",
                "",
                "第一章破碎",
                "",
                "这是第一章的正文，足够长用来和标题行区分开。",
                "",
                "第二章收徒",
                "紧跟标题的正文，没有空行也应当识别为第二章。",
                "",
                "他翻开旧稿",
                "第二章再议",
                "",
                "## 第三章 正常",
                "",
                "第三章正常写法的正文，带标点。",
              ].join("\n")
            );
            // 章节标题行夹具（2026-12 用户要求：单独章节文件的正文里有章节标题 → 内容标题代替文件名/目录名标题、标题行从正文去掉）：
            // 平铺：01-文件名标题.md 正文开头「第一章 内容标题」→ 标题用「内容标题」、正文去掉标题行；02-无标题.md 正文无标题行 → 保持原行为
            fs.mkdirSync(path.join(dir, "正文标题"), { recursive: true });
            fs.writeFileSync(path.join(dir, "正文标题", "01-文件名标题.md"), "第一章 内容标题\n\n正文第一段。\n\n正文第二段。\n");
            fs.writeFileSync(path.join(dir, "正文标题", "02-无标题.md"), "这是普通正文开头，不是标题。\n");
            // 嵌套：目录名「目录名标题」、正文首行「# 第一章 内容标题」→ 标题用「内容标题」、章号仍按目录（第1章）
            const nestedTitle = path.join(dir, "嵌套标题");
            fs.mkdirSync(path.join(nestedTitle, "第01章-目录名标题"), { recursive: true });
            fs.writeFileSync(path.join(nestedTitle, "第01章-目录名标题", "01-目录名标题.md"), "# 第一章 内容标题\n\n正文内容。\n");
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const get = async (p) => {
                const r = await window.api("/api/book-chapters?path=" + encodeURIComponent(p));
                return {
                  single: r.single_doc,
                  卷: (r.volumes ?? []).map((v) => v.name + "(" + v.count + ")"),
                  章: (r.chapters ?? []).map((c) => (c.vol ?? "书根") + "|" + c.publishTitle),
                  提醒: r.warnings ?? [],
                };
              };
              const getRaw = async (p) => {
                const r = await window.api("/api/book-chapters?path=" + encodeURIComponent(p));
                return { 章: (r.chapters ?? []).map((c) => c.publishTitle + "|" + c.content), 提醒: r.warnings ?? [] };
              };
              return JSON.stringify({
                txt: await get(${JSON.stringify(path.join(dir, "单文档", "整本.txt"))}),
                docx: await get(${JSON.stringify(path.join(dir, "单文档", "整本.docx"))}),
                md: await get(${JSON.stringify(path.join(dir, "单文档", "整本.md"))}),
                flat: await get(${JSON.stringify(path.join(dir, "平铺docx"))}),
                浏览: (await window.api("/api/browse?path=" + encodeURIComponent(${JSON.stringify(path.join(dir, "平铺docx"))}))).files.map((f) => f.name + (f.legacy ? "(旧版)" : "")),
                浏览单文档: (await window.api("/api/browse?path=" + encodeURIComponent(${JSON.stringify(path.join(dir, "单文档"))}))).files.map((f) => f.name),
                编码GBK: await getRaw(${JSON.stringify(path.join(dir, "编码", "gbk.txt"))}),
                编码UTF16: await getRaw(${JSON.stringify(path.join(dir, "编码", "u16.txt"))}),
                嵌套正文: (await getRaw(${JSON.stringify(nested)}))["章"],
                连写: await get(${JSON.stringify(path.join(dir, "连写", "连写.md"))}),
                正文标题: (await getRaw(${JSON.stringify(path.join(dir, "正文标题"))}))["章"],
                嵌套标题: (await getRaw(${JSON.stringify(nestedTitle)}))["章"],
                预览: await (await fetch("/api/chapter-preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "第一段\\n\\n第二段" }) })).json(),
              });
            })()`);
            const got = JSON.parse(out);
            for (const k of ["txt", "docx", "md", "flat"]) {
              console.log(`[selftest] ${k} single=${got[k].single} 卷=${got[k]["卷"].join(" ")}`);
              for (const l of got[k]["章"]) console.log(`[selftest] ${k} 章 ${l}`);
              for (const w of got[k]["提醒"]) console.log(`[selftest] ${k} 提醒 ${w}`);
            }
            console.log(`[selftest] 浏览 ${got["浏览"].join(" ")}`);
            console.log(`[selftest] 浏览单文档 ${got["浏览单文档"].join(" ")}`);
            console.log(`[selftest] 编码GBK 章=${got["编码GBK"]["章"].join(" / ")} 提醒=${got["编码GBK"]["提醒"].join(" ")}`);
            console.log(`[selftest] 编码UTF16 章=${got["编码UTF16"]["章"].join(" / ")} 提醒=${got["编码UTF16"]["提醒"].join(" ")}`);
            console.log(`[selftest] 嵌套txt 正文=${got["嵌套正文"].join(" / ")}`);
            console.log(`[selftest] 连写 卷=${got["连写"]["卷"].join(" ")} 章=${got["连写"]["章"].join(" / ")} 提醒=${got["连写"]["提醒"].join(" ")}`);
            console.log(`[selftest] 正文标题 章=${got["正文标题"].join(" / ")}`);
            console.log(`[selftest] 嵌套标题 章=${got["嵌套标题"].join(" / ")}`);
            console.log(`[selftest] 预览 html=${JSON.stringify(got["预览"].html)} 字数=${got["预览"].word_count}`);
            const 期望章 = ["书根|第1章 楔子", "甲卷|第2章 甲一", "甲卷|第3章 甲二", "乙卷|第4章 乙一", "乙卷|第5章 尾声"];
            const ok =
              got.txt.single === true &&
              got.docx.single === true &&
              got.md.single === true &&
              got.txt["卷"].join(",") === "甲卷(2),乙卷(2)" &&
              got.txt["章"].join(",") === 期望章.join(",") &&
              got.docx["章"].join(",") === got.txt["章"].join(",") &&
              got.md["章"].join(",") === got.txt["章"].join(",") &&
              got.docx["提醒"].length === got.txt["提醒"].length &&
              got.docx["提醒"].every((w, i) => w.replace(/\d+/g, "#") === got.txt["提醒"][i].replace(/\d+/g, "#")) &&
              got.flat["章"].join(",") === "第1卷|第1章 甲一,第1卷|第2章 甲二" &&
              got.flat["提醒"].some((w) => w.includes(".doc")) &&
              got["浏览"].filter((f) => !f.endsWith("(旧版)")).length === 2 &&
              got["浏览"].some((f) => f.endsWith("(旧版)")) &&
              got["浏览单文档"].join(",") === "整本.docx,整本.md,整本.txt" &&
              got["编码GBK"]["章"].length === 1 &&
              got["编码GBK"]["章"][0].includes("这是 GBK 编码的正文。") &&
              got["编码GBK"]["提醒"].some((w) => w.includes("GBK")) &&
              got["编码UTF16"]["章"].length === 1 &&
              got["编码UTF16"]["章"][0].includes("这是 UTF-16 编码的正文。") &&
              got["编码UTF16"]["提醒"].length === 0 &&
              got["嵌套正文"].join(",") ===
                "第1章 正文txt|第一章正文，来自 txt 文件。,第2章 章节txt|第二章正文，章节.txt 兜底名。,第3章 md优先|第三章正文，md 优先。" &&
              got["连写"].single === true &&
              got["连写"]["卷"].join(",") === "争斗与善意(3)" &&
              got["连写"]["章"].join(",") === "争斗与善意|第1章 破碎,争斗与善意|第2章 收徒,争斗与善意|第3章 正常" &&
              got["连写"]["提醒"].length === 0 &&
              // 内容标题行代替文件名标题 + 标题行从正文去掉（平铺：01-文件名标题.md → 第1章 内容标题、正文只剩两段；02 无标题行 → 原行为）
              got["正文标题"].join(",") === "第1章 内容标题|正文第一段。\n\n正文第二段。,第2章 无标题|这是普通正文开头，不是标题。" &&
              // 嵌套：内容标题代替目录名标题、章号仍按目录（第1章）
              got["嵌套标题"].join(",") === "第1章 内容标题|正文内容。" &&
              // 预览接口：mdToHtml 空行分段 + 字数（去空白）
              got["预览"].html === "<p>第一段</p>\n<p>第二段</p>" &&
              got["预览"].word_count === 6;
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "update") {
            // GitHub 检测更新：前端渲染（新版本/最新/失败/静默）+ 后端 /api/update-check 返回形态（不依赖 GitHub 是否限流）
            const ver = app.getVersion();
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const $ = (id) => document.getElementById(id);
              const origApi = window.api, origOpen = window.open;
              let opened = "";
              window.open = (u) => { opened = u; return null; };
              const r = {};
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v0.2.0", latestVer: "0.2.0", hasUpdate: true, name: "v0.2.0", url: "https://github.com/gengbl/tomato-writer-app/releases/tag/v0.2.0", assets: [], guideFile: "/x/程序目录/新版本使用说明-v0.2.0.md" });
              await checkUpdate(false);
              r.新版本文案 = $("st-update").textContent;
              r.说明提示 = document.querySelector("#st-update .update-guide")?.title || "";
              const a = document.querySelector("#st-update a");
              r.有下载链接 = Boolean(a) && a.href === "https://github.com/gengbl/tomato-writer-app/releases/tag/v0.2.0";
              if (a) a.click();
              r.点链接打开 = opened;
              r.按钮已恢复 = $("btn-update").disabled === false && $("btn-update").textContent.includes("检测更新");
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v0.1.5", hasUpdate: false, url: "https://x" });
              await checkUpdate(false);
              r.最新文案 = $("st-update").textContent;
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v0.2.0", hasUpdate: true, url: "https://y", guideError: "GitHub 返回 HTTP 403" });
              await checkUpdate(false);
              r.说明失败文案 = $("st-update").textContent;
              window.api = async () => ({ ok: false, current: "0.1.5", error: "GitHub 返回 HTTP 403" });
              await checkUpdate(false);
              r.失败文案 = $("st-update").textContent;
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v0.1.5", hasUpdate: false });
              await checkUpdate(true);
              r.静默最新无提示 = $("st-update").textContent === "";
              window.api = async () => { throw new Error("断网"); };
              await checkUpdate(true);
              r.静默失败无提示 = $("st-update").textContent === "";
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v9.9.9", hasUpdate: true, url: "https://y" });
              await checkUpdate(true);
              r.静默有新版本提示 = $("st-update").textContent.includes("9.9.9");
              r.静默会闪烁 = $("st-update").classList.contains("blink");
              r.启动自动检查已触发 = Boolean(window.__updateAutoChecked);
              window.api = async () => ({ ok: true, current: "0.1.5", latest: "v9.9.8", hasUpdate: true, url: "https://y" });
              await checkUpdate(false);
              r.手动不闪烁 = !$("st-update").classList.contains("blink");
              window.api = origApi;
              const be = await fetch("/api/update-check").then((x) => x.json()).catch(() => null);
              r.后端形态 = Boolean(be && typeof be.ok === "boolean" && be.current === "${ver}" && typeof be.hasUpdate === "boolean");
              window.open = origOpen;
              return JSON.stringify(r);
            })()`);
            const got = JSON.parse(out);
            for (const [k, v] of Object.entries(got)) console.log(`[selftest] ${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
            const ok =
              got.新版本文案.includes("新版本 v0.2.0") &&
              got.新版本文案.includes("0.1.5") &&
              got.新版本文案.includes("已存到程序目录") &&
              got.说明提示 === "/x/程序目录/新版本使用说明-v0.2.0.md" &&
              got.说明失败文案.includes("使用说明自动下载失败") &&
              got.说明失败文案.includes("可在发布页手动下载") &&
              got.有下载链接 === true &&
              got.点链接打开 === "https://github.com/gengbl/tomato-writer-app/releases/tag/v0.2.0" &&
              got.按钮已恢复 === true &&
              got.最新文案.includes("已是最新") &&
              got.失败文案.includes("403") &&
              got.静默最新无提示 === true &&
              got.静默失败无提示 === true &&
              got.静默有新版本提示 === true &&
              got.静默会闪烁 === true &&
              got.启动自动检查已触发 === true &&
              got.手动不闪烁 === true &&
              got.后端形态 === true;
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "download") {
            // 下载已上传章节（② 我的书籍行内按钮）：假 api 渲染书籍行 + 假 NDJSON 流断言交互，再真调后端（limit=1 小拉）
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const $ = (id) => document.getElementById(id);
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const r = {};
              const origApi = window.api;
              const prefSaves = [];
              window.api = async (p, o) => {
                if (String(p).startsWith("/api/novels")) return [{ book_id: "bk-test", book_name: "自检书" }];
                if (String(p).startsWith("/api/prefs")) { prefSaves.push(JSON.parse(o.body || "{}")); return { ok: true }; } // 记忆保存走桩：别污染真 web-state.json
                return origApi(p, o);
              };
              uiPrefs.dl_dir = "/tmp/记忆目录"; // 模拟「上次下载选过目录」
              showTab(2);
              await loadNovels(true); // 渲染书籍表：每行应有「⬇ 下载」按钮
              const btn = document.querySelector('#tbl-novels button[data-book="bk-test"]');
              r.行内有下载按钮 = Boolean(btn);
              if (!btn) return JSON.stringify(r);
              const origFetch = window.fetch;
              let called = null;
              const fakeFetch = (path, opts) => {
                if (!String(path).startsWith("/api/chapters/download")) return origFetch(path, opts);
                called = JSON.parse(opts.body);
                const enc = new TextEncoder();
                const lines = [
                  JSON.stringify({ type: "start", total: 3, dir: "/tmp/x", mode: called.mode }),
                  JSON.stringify({ type: "chap", i: 0, total: 3, title: "第1章 甲", ok: true, file: "/tmp/x/第1章 甲.md" }),
                  JSON.stringify({ type: "chap", i: 1, total: 3, title: "第2章 乙", ok: false, error: "模拟失败" }),
                  JSON.stringify({ type: "chap", i: 2, total: 3, title: "第3章 丙", ok: true, file: "/tmp/x/第3章 丙.md" }),
                  JSON.stringify({ type: "done", ok: true, dir: "/tmp/x", mode: called.mode, count: 2, failed: 1, file: called.mode === "single" ? "/tmp/x/书名.txt" : undefined }),
                ];
                let k = 0;
                return Promise.resolve(new Response(new ReadableStream({ pull(c) {
                  return new Promise((res) => {
                    setTimeout(() => {
                      if (k < lines.length && k === 2) window.__midMsg = $("msg-dl").textContent; // 中途抓一次进度文案
                      if (k >= lines.length) c.close();
                      else c.enqueue(enc.encode(lines[k++] + "\\n"));
                      res();
                    }, 30);
                  });
                } }), { status: 200, headers: { "Content-Type": "application/x-ndjson" } }));
              };
              window.fetch = fakeFetch;
              r.预加载桥 = typeof window.pickDirectory === "function"; // preload 的 contextBridge 是否注入成功
              // 1) 目录对话框点「取消」→ 提示取消且不发请求、按钮不动；对话框应从「记忆目录」打开
              let pickOpts = null;
              window.pickDownloadDir = async (o) => { pickOpts = o; return null; }; // 对话框桩：绝不自检弹真窗
              btn.click();
              await sleep(120);
              r.取消提示 = $("msg-dl").textContent;
              r.取消不发请求 = called === null;
              r.取消后按钮如常 = btn.disabled === false && btn.textContent === "⬇ 下载";
              r.默认打开记忆目录 = Boolean(pickOpts && pickOpts.defaultPath === "/tmp/记忆目录");
              // 2) 正常下载（一章一文件）：对话框返回 /tmp/x；按钮锁定+进度文字、参数透传（不带 volume_id）、完成文案、失败行进日志
              r.默认格式Word = $("dl-format").value === "docx"; // 界面默认格式应为 Word（用户要求）
              window.pickDownloadDir = async () => "/tmp/x";
              $("dl-mode").value = "per_chapter";
              $("dl-format").value = "md";
              btn.click();
              await sleep(80);
              r.下载中按钮锁定 = btn.disabled === true;
              r.按钮显示进度 = /⬇ \\d+\\/3/.test(btn.textContent);
              await sleep(600);
              r.参数透传 = called && called.book_id === "bk-test" && called.dest === "/tmp/x" && called.mode === "per_chapter" && called.format === "md" && called.stream === 1 && called.volume_id === undefined;
              r.进度文案 = (window.__midMsg || "").includes("下载中");
              r.完成文案 = $("msg-dl").textContent;
              r.失败进日志 = $("uplog-body").textContent.includes("模拟失败");
              r.按钮已恢复 = btn.disabled === false && btn.textContent === "⬇ 下载";
              r.目录已记忆 = prefSaves.some((x) => x.dl_dir === "/tmp/x"); // 选过的目录会存进选项记忆
              // 3) 单文件模式：done 带 file → 完成文案显示合并文件名
              $("dl-mode").value = "single";
              btn.click();
              await sleep(600);
              r.单文件参数 = called && called.mode === "single";
              r.单文件文案 = $("msg-dl").textContent;
              // 收尾：还原并真调后端（打包版凭证真下载 1 章；开发版凭证过期则接受 error 形态）
              window.fetch = origFetch;
              window.api = origApi;
              const novels = await fetch("/api/novels").then((x) => x.json()).catch(() => null);
              const bid = Array.isArray(novels) && novels.length ? String(novels[0].book_id) : "bk-selftest-maybe-invalid";
              const be = await fetch("/api/chapters/download", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ book_id: bid, dest: "/tmp/opencode/dl_selftest", mode: "per_chapter", format: "docx", limit: 1 }),
              }).then((x) => x.json()).catch(() => null);
              r.后端形态 = Boolean(be && (typeof be.error === "string" || (be.ok === true && typeof be.count === "number" && typeof be.dir === "string")));
              r.后端下载成功 = Boolean(be && be.ok === true);
              return JSON.stringify(r);
            })()`);
            const got = JSON.parse(out);
            if (got.后端下载成功 === true) {
              // docx 真落盘校验（主进程）：zip 文件头是 PK、里面含 word/document.xml（store 法，文件名明文可检索）
              try {
                const dlDir = "/tmp/opencode/dl_selftest";
                const f = fs.readdirSync(dlDir).find((x) => x.endsWith(".docx"));
                const buf = f ? fs.readFileSync(path.join(dlDir, f)) : null;
                got.docx落盘 = Boolean(buf && buf[0] === 0x50 && buf[1] === 0x4b && buf.includes(Buffer.from("word/document.xml")));
              } catch {
                got.docx落盘 = false;
              }
            }
            for (const [k, v] of Object.entries(got)) console.log(`[selftest] ${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
            const ok =
              got.行内有下载按钮 === true &&
              got.预加载桥 === true &&
              got.取消提示.includes("取消") &&
              got.取消不发请求 === true &&
              got.取消后按钮如常 === true &&
              got.默认打开记忆目录 === true &&
              got.下载中按钮锁定 === true &&
              got.按钮显示进度 === true &&
              got.参数透传 === true &&
              got.默认格式Word === true &&
              got.进度文案 === true &&
              got.完成文案.includes("下载完成") &&
              got.完成文案.includes("自检书") &&
              got.完成文案.includes("2 章") &&
              got.完成文案.includes("失败 1 章") &&
              got.失败进日志 === true &&
              got.按钮已恢复 === true &&
              got.单文件参数 === true &&
              got.单文件文案.includes("书名.txt") &&
              got.后端形态 === true &&
              (got.后端下载成功 !== true || got.docx落盘 === true); // 凭证有效时额外验 docx 真落盘且形态正确
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else if (process.env.TOMATO_SELFTEST === "prefs") {
            // 界面选项记忆：假 api 验证控件回填 + 改动即存；真后端验证 web-state 往返与白名单
            const out = await mainWin.webContents.executeJavaScript(`(async () => {
              const $ = (id) => document.getElementById(id);
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const r = {};
              const origApi = window.api;
              const posts = [];
              window.api = async (p, o) => {
                if (String(p).startsWith("/api/prefs")) {
                  if (o && o.method === "POST") { posts.push(JSON.parse(o.body)); return { ok: true }; }
                  return { ok: true, prefs: { use_ai: "1", check_type: "full", dl_mode: "single", dl_format: "docx", pub_gap: "2.5", pub_batch: "10", pub_batch_gap: "5", pub_start_at: "09:30" } };
                }
                return origApi(p, o);
              };
              uiPrefs = {};
              await loadUiPrefs(); // 假 prefs → 控件应被填充
              r.记忆AI回填 = $("pub-ai").value === "1";
              r.记忆检测回填 = $("pub-check").value === "full";
              r.记忆模式回填 = $("dl-mode").value === "single";
              r.记忆格式回填 = $("dl-format").value === "docx";
              r.记忆间隔回填 = $("pub-gap").value === "2.5"; // 上传间隔（秒）也走同一套记忆
              r.记忆批章数回填 = $("pub-batch").value === "10"; // 定时发布：每批章数序列化保存、下次打开恢复
              r.记忆批间隔回填 = $("pub-batch-gap").value === "5"; // 定时发布：章间隔（秒）序列化保存、下次打开恢复
              r.记忆开始时间回填 = $("pub-start-at").value === "09:30"; // 定时发布：开始时间（HH:MM）序列化保存、下次打开恢复
              $("pub-ai").value = "2";
              $("pub-ai").dispatchEvent(new Event("change"));
              $("dl-format").value = "txt";
              $("dl-format").dispatchEvent(new Event("change"));
              $("pub-gap").value = "0.5";
              $("pub-gap").dispatchEvent(new Event("change"));
              $("pub-batch").value = "20";
              $("pub-batch").dispatchEvent(new Event("change"));
              $("pub-batch-gap").value = "600";
              $("pub-batch-gap").dispatchEvent(new Event("change"));
              $("pub-start-at").value = "20:15";
              $("pub-start-at").dispatchEvent(new Event("change"));
              await sleep(80);
              r.改AI即存 = posts.some((x) => x.use_ai === "2");
              r.改格式即存 = posts.some((x) => x.dl_format === "txt");
              r.改间隔即存 = posts.some((x) => x.pub_gap === "0.5");
              r.改批章数即存 = posts.some((x) => x.pub_batch === "20");
              r.改批间隔即存 = posts.some((x) => x.pub_batch_gap === "600");
              r.改开始时间即存 = posts.some((x) => x.pub_start_at === "20:15");
              r.间隔默认一秒 = (document.getElementById("pub-gap").defaultValue || "") === "1"; // 没记忆时界面上就是 1 秒
              // 真后端往返（测完把原值写回，不污染真实记忆）；垃圾键应被白名单挡掉
              window.api = origApi;
              const before = await fetch("/api/prefs").then((x) => x.json()).catch(() => null);
              const p1 = await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ check_type: "full", pub_gap: "3", pub_batch: "10", pub_batch_gap: "5", pub_start_at: "08:00", junk: "x" }) }).then((x) => x.json()).catch(() => null);
              const after = await fetch("/api/prefs").then((x) => x.json()).catch(() => null);
              r.后端往返 = Boolean(p1 && p1.ok === true && after && after.prefs && after.prefs.check_type === "full");
              r.后端间隔往返 = Boolean(after && after.prefs && after.prefs.pub_gap === "3"); // pub_gap 必须在白名单里
              r.后端批章数往返 = Boolean(after && after.prefs && after.prefs.pub_batch === "10"); // pub_batch 必须在白名单里
              r.后端批间隔往返 = Boolean(after && after.prefs && after.prefs.pub_batch_gap === "5"); // pub_batch_gap（章间隔）必须在白名单里
              r.后端开始时间往返 = Boolean(after && after.prefs && after.prefs.pub_start_at === "08:00"); // pub_start_at 必须在白名单里
              r.白名单挡垃圾键 = Boolean(after && after.prefs && after.prefs.junk === undefined);
              await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ check_type: (before && before.prefs && before.prefs.check_type) || "base", pub_gap: (before && before.prefs && before.prefs.pub_gap) || "1", pub_batch: (before && before.prefs && before.prefs.pub_batch) || "0", pub_batch_gap: (before && before.prefs && before.prefs.pub_batch_gap) || "3600", pub_start_at: (before && before.prefs && before.prefs.pub_start_at) || "" }) }).catch(() => {});
              return JSON.stringify(r);
            })()`);
            const got = JSON.parse(out);
            for (const [k, v] of Object.entries(got)) console.log(`[selftest] ${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
            const ok =
              got.记忆AI回填 === true && got.记忆检测回填 === true && got.记忆模式回填 === true && got.记忆格式回填 === true &&
              got.记忆间隔回填 === true && got.间隔默认一秒 === true &&
              got.记忆批章数回填 === true && got.记忆批间隔回填 === true && got.记忆开始时间回填 === true &&
              got.改AI即存 === true && got.改格式即存 === true && got.改间隔即存 === true &&
              got.改批章数即存 === true && got.改批间隔即存 === true && got.改开始时间即存 === true &&
              got.后端往返 === true && got.后端批章数往返 === true && got.后端批间隔往返 === true && got.后端开始时间往返 === true && got.白名单挡垃圾键 === true;
            console.log(`[selftest] 结果：${ok ? "PASS ✅" : "FAIL ❌"}`);
            app.exit(ok ? 0 : 1);
          } else {
            const text = await mainWin.webContents.executeJavaScript("document.body.innerText.slice(0, 300)");
            console.log("[selftest] 窗口加载成功，页面文本开头：\n" + text);
          }
          app.exit(0);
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
    // 「选择目录」原生对话框（页面经 preload 调 pickDirectory）：下载已上传章节点按钮即弹
    ipcMain.handle("pick-dir", async (e, opts = {}) => {
      const win = BrowserWindow.fromWebContents(e.sender) || mainWin || undefined;
      const r = await dialog.showOpenDialog(win, {
        title: String(opts.title || "选择下载目录"),
        defaultPath: String(opts.defaultPath || ""),
        buttonLabel: String(opts.buttonLabel || "下载到这里"),
        properties: ["openDirectory", "createDirectory"], // 可在对话框里现建新文件夹
      });
      return r.canceled ? null : r.filePaths[0];
    });
    loginSession().setUserAgent(UA); // 内嵌登录页用普通 Chrome UA
    globalThis.__APP_ROOT__ = DATA_DIR;
    await import("../server.mjs"); // server 监听成功后经 __ON_LISTEN__ 开主窗口
  })();

  app.on("window-all-closed", () => app.quit());
}
