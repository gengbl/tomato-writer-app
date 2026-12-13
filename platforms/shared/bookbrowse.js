/**
 * 浏览本地书稿目录 / 加载章节 —— 番茄 / 起点 / 七猫三个界面共用的前端逻辑。
 *
 * 页面需要提供的东西：
 *  1. 静态面板骨架（本模块只负责往里渲染与绑事件）：
 *     <div class="browse-panel" id="browse-panel" style="display:none">
 *       <div class="path" id="browse-path"></div>
 *       <div class="browse-list" id="browse-list"></div>
 *       <div class="browse-actions">
 *         <button id="btn-browse-pick">选为书目录并加载章节</button>
 *         <button id="btn-browse-close" class="ghost">关闭</button>
 *       </div>
 *     </div>
 *     以及书目录输入框 <input id="bk-dir"> 与「浏览…」按钮 <button id="btn-browse">。
 *  2. 样式类（各页面按自己的主题定义）：
 *     .browse-panel / .path / .browse-list / .bi / .bi:hover / .bookmark / .hint / .file-legacy / .browse-actions
 *  3. createBookBrowser({ api, onLoad, onRemember })：
 *     - api(path)        页面的 fetch 封装（GET /api/browse 等）
 *     - onLoad()         选中书目录 / 点文档后触发加载（番茄=点「加载章节」，起点/七猫=loadChapters）
 *     - onRemember(dir)  记住书目录（POST /api/book-dir；程序赋值不触发 change，须显式上报）
 *
 * 交互规则（三端一致）：
 *  - 「浏览…」智能入口：当前值本身是书目录 → 上跳一级方便点选兄弟目录；是文档 → 留在文档所在目录
 *  - 子目录标「📖 像书目录」、当前目录是书目录标「★ 是书目录」；Windows 列盘符、非盘根给「⬆ 上一级」
 *  - 点文档名 = 单文档模式加载（旧版 .doc 点了没反应）；「选为书目录并加载章节」= 把当前目录填进输入框并加载
 */
function createBookBrowser(opts) {
  const { api, onLoad, onRemember } = opts;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  let browsePath = null; // 面板当前停着的目录（「选为书目录」取它）

  async function render(p) {
    try {
      const r = await api("/api/browse" + (p ? "?path=" + encodeURIComponent(p) : ""));
      browsePath = r.path;
      const base = r.path.endsWith("/") || r.path.endsWith("\\") ? r.path : r.path + "/";
      $("browse-path").innerHTML = `📁 ${esc(r.path)}${r.isBook ? ' <span class="bookmark">★ 是书目录</span>' : ""}`;
      let html = "";
      // Windows 多磁盘：一键切换磁盘（C:\ D:\ …）
      if (r.drives && r.drives.length)
        html += r.drives.map((d) => `<div class="bi" data-path="${esc(d)}">💽 ${esc(d)}</div>`).join("");
      if (r.parent) html += `<div class="bi" data-path="${esc(r.parent)}">⬆ 上一级</div>`;
      html += r.dirs.map((d) => `<div class="bi" data-path="${esc(base + d.name)}">📁 ${esc(d.name)}${d.isBook ? ' <span class="bookmark">📖 像书目录</span>' : ""}</div>`).join("");
      if ((r.files ?? []).some((f) => !f.legacy))
        html += `<div class="bi hint">📄 文档：点文件名即按「单文档模式」加载（按「第N章」拆章）</div>`;
      html += (r.files ?? []).map((f) => `<div class="bi" data-file="${esc(base + f.name)}">${f.legacy ? "⚠️" : "📄"} ${esc(f.name)}${f.legacy ? ' <span class="file-legacy">旧版 .doc，请先另存为 .docx</span>' : ""}</div>`).join("");
      if (!r.parent && !r.dirs.length && !(r.files ?? []).length)
        html += `<div class="bi hint">${r.drives && r.drives.length ? "盘根无子目录，可点上方磁盘切换" : "（空目录）"}</div>`;
      $("browse-list").innerHTML = html;
      $("browse-list").querySelectorAll(".bi[data-path]").forEach((el) => (el.onclick = () => render(el.dataset.path)));
      $("browse-list").querySelectorAll(".bi[data-file]").forEach((el) => (el.onclick = () => {
        if (el.querySelector(".file-legacy")) return; // 旧版 .doc 读不了，点它不关闭面板也不加载
        pickFile(el.dataset.file);
      }));
    } catch (e) {
      $("browse-list").innerHTML = `<div class="bi hint" style="color:var(--err)">❌ ${esc(e.message)}</div>`;
    }
  }

  function pickFile(full) {
    $("bk-dir").value = full;
    $("browse-panel").style.display = "none"; // 选完文档就收起面板，不挡住下面的章节列表
    onRemember(full);
    onLoad();
  }

  function pickDir() {
    if (!browsePath) return;
    $("bk-dir").value = browsePath;
    $("browse-panel").style.display = "none";
    onRemember(browsePath); // 程序赋值不触发 change，这里显式记住
    onLoad();
  }

  // 「浏览…」智能入口：当前值本身是书目录 → 上跳一级（盘根书目录则留在本盘）；是文档 → 留在所在目录
  async function open() {
    $("browse-panel").style.display = "";
    const cur = $("bk-dir").value.trim();
    try {
      const probe = await api("/api/browse" + (cur ? "?path=" + encodeURIComponent(cur) : ""));
      render(probe.from_file ? probe.path : probe.isBook ? probe.parent || probe.path : cur || undefined);
    } catch { render(cur || undefined); }
  }

  function bind() {
    $("btn-browse").onclick = open;
    $("btn-browse-close").onclick = () => ($("browse-panel").style.display = "none");
    $("btn-browse-pick").onclick = pickDir;
    $("bk-dir").addEventListener("change", () => { // 手动输入也记住
      const v = $("bk-dir").value.trim();
      if (v) onRemember(v);
    });
  }

  return { open, bind, render };
}