// 浏览面板共享模块（platforms/shared/bookbrowse.js）真实渲染进程验证
// 用法: npx electron --no-sandbox --user-data-dir=/tmp/opencode/e-uikit /tmp/opencode/browse-ui-test.mjs -- --url=... --book=... --fixture=... --msg=...
import { app, BrowserWindow } from "electron";

const args = {};
for (const a of process.argv.slice(2)) {
  const m = a.match(/^--([^=]+)=(.*)$/s);
  if (m) args[m[1]] = m[2];
}
app.commandLine.appendSwitch("no-sandbox");

const CFG = {
  url: args.url,
  book: args.book,
  fixture: args.fixture,
  plainparent: args.plainparent,
  msg: args.msg || "msg-split",
};

const TEST_JS = `
(async () => {
  const CFG = ${JSON.stringify(CFG)};
  const R = [];
  const ok = (name, cond, info) => R.push({ name, ok: !!cond, info: String(info ?? "").slice(0, 120) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const listEls = (sel) => [...$( "browse-list").querySelectorAll(sel)];
  try {
    ok("createBookBrowser 已加载", typeof createBookBrowser === "function");
    $("card-4").style.display = "";
    ok("面板初始隐藏", $("browse-panel").style.display === "none");

    // 1. 智能入口（受控夹具 plainparent/plainbook）：当前值不是书目录 → open 显示该目录本身，子书目录带 📖 标记
    $("bk-dir").value = CFG.plainparent;
    await bookBrowser.open();
    await sleep(400);
    ok("open→面板显示", $("browse-panel").style.display !== "none");
    ok("open(非书目录)→显示自身", $("browse-path").textContent.includes(CFG.plainparent), $("browse-path").textContent);
    const pbEl = listEls(".bi[data-path]").find((el) => el.textContent.includes("plainbook"));
    ok("open→子书目录带📖像书目录标记", !!pbEl && pbEl.textContent.includes("像书目录"), listEls(".bi[data-path]").map((e) => e.textContent.trim()).join(" | "));

    // 2. 智能入口：当前值本身是书目录 → 上跳一级（设计行为，方便点选兄弟目录）
    $("bk-dir").value = CFG.plainparent + "/plainbook";
    await bookBrowser.open();
    await sleep(400);
    ok("open(书目录)→上跳一级", $("browse-path").textContent.includes(CFG.plainparent) && !$("browse-path").textContent.endsWith("plainbook"), $("browse-path").textContent);

    // 3. 点书目录进入 → 路径头更新
    const pbEl2 = listEls(".bi[data-path]").find((el) => el.textContent.includes("plainbook"));
    if (pbEl2) { pbEl2.click(); await sleep(400); }
    ok("点书目录→进入", $("browse-path").textContent.includes("plainparent/plainbook"), $("browse-path").textContent);

    // 4. 真实书籍：回到书根并「选为书目录并加载章节」（160 章端到端）
    await bookBrowser.render(CFG.book);
    await sleep(200);
    $("btn-browse-pick").click();
    ok("pick→输入框回填书根", $("bk-dir").value === CFG.book, $("bk-dir").value);
    ok("pick→面板收起", $("browse-panel").style.display === "none");
    let loaded = false;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const t = $(CFG.msg).textContent;
      if (t.includes("160 章")) { loaded = true; break; }
    }
    ok("pick→触发加载（160 章）", loaded, $(CFG.msg).textContent);

    // 4. 浏览夹具目录 → 点文档名（单文档模式）
    await bookBrowser.render(CFG.fixture);
    await sleep(400);
    const fileEls = listEls(".bi[data-file]");
    const fEl = fileEls.find((el) => el.textContent.includes("01-甲.md"));
    ok("夹具列出文档 01-甲.md", !!fEl, fileEls.map((e) => e.textContent.trim()).join(" | "));
    if (fEl) { fEl.click(); await sleep(300); }
    ok("点文档→输入框=文档路径", $("bk-dir").value === CFG.fixture + "/01-甲.md", $("bk-dir").value);
    let one = false;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const t = $(CFG.msg).textContent;
      if (t.includes("拆出 1 章") || t.includes("共 1 章")) { one = true; break; }
    }
    ok("点文档→单文档拆章加载（1 章）", one, $(CFG.msg).textContent);

    // 5. 旧版 .doc 提示 + 错误路径
    await bookBrowser.render("/nonexistent/xyz");
    await sleep(400);
    ok("坏目录→面板内报错", $("browse-list").textContent.includes("目录不存在"), $("browse-list").textContent);
  } catch (e) {
    ok("EXCEPTION", false, (e && e.stack) || String(e));
  }
  return R;
})()
`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  try {
    await win.loadURL(CFG.url);
    await new Promise((r) => setTimeout(r, 4000)); // 等页面 init（回填/状态拉取）落定
    const results = await win.webContents.executeJavaScript(TEST_JS, true);
    let fail = 0;
    for (const r of results) {
      if (!r.ok) fail++;
      console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.info ? `  [${r.info}]` : ""}`);
    }
    console.log(`[uikit] 结果：${fail === 0 ? "PASS" : "FAIL"}（${results.length - fail}/${results.length}）`);
    app.exit(fail === 0 ? 0 : 1);
  } catch (e) {
    console.error("[uikit] 驱动器异常：", e);
    app.exit(2);
  }
});