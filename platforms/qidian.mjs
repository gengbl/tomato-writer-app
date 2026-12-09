/**
 * 起点中文网平台适配层。
 *
 * 现状（2026-12 用真实 Cookie 逆向 write.qq.com 前端 chunk + 真实浏览器抓包）：
 *   ✅ 扫码登录 + 登录判定
 *   ✅ 我的书籍（getNovelList）、建书信息（getInfoWhenNewNovel）、创建新书（createnovel）——均实测连通
 *   ✅ 章节上传：卷列表（getVolumeChapters）、建卷（volumeManageSubmit）、发章（publishChapter）、
 *      章节正文（getChapter）——接口从编辑器 chunk（editor/static/js/main.*.chunk.js）逆向 + Firefox 抓包印证
 * 重要：/ccauthorweb/ 这批接口**不需要 encipher/HMAC 签名**（encipher.js 被加载但没用到），Cookie 即可。
 *       **两套成功码**：书籍管理类（getNovelList/createnovel/getnovelgrouplist）returnCode===2000；
 *       章节/卷/字数类（/Chapter/*、/Volume/*、/words/*）returnCode===**1000000**（编辑器 axios 拦截器只认 1e6）。
 *       章节/卷/字数类 POST 走 **x-www-form-urlencoded**（不是 JSON！）且 body 必须带 `_token=<pubtoken>`。
 *
 * 登录判定（实测，2026-12）：
 *   GET /ccauthorweb/novel/iscancreatenovel  匿名 → {"returnCode":4001,"returnMsg":"登录状态失效，请重新登录",...}
 *   登录态 → returnMsg=成功（但 returnCode 未必是 0/200，实测是其它值）。判定以「returnCode≠4001 且
 *   （returnCode∈{0,200} 或 returnMsg 含『成功』）」为准——只认 0/200 会把扫码成功漏判、Cookie 不落盘。
 *
 * 登录页：https://write.qq.com/portal/login?retUrl=%2F
 *   内嵌 iframe 加载阅文/QQ 统一 passport（passport.yuewen.com / passport.qidian.com / QQ 扫码），
 *   扫码成功后回跳 write.qq.com。Cookie 以「能发给 write.qq.com 的那些」为准。
 */
import { AppError } from "./shared/errors.mjs";

export const QIDIAN = {
  id: "qidian",
  name: "起点中文网",
  appTitle: "起点小说发布工具",
  BASE: "https://write.qq.com",
  LOGIN_URL: "https://write.qq.com/portal/login?retUrl=%2F",
  HOME_URL: "https://write.qq.com/",
  COOKIE_DOMAIN: "write.qq.com", // Electron 会话里按这个域取 Cookie
  CHECK_LOGIN_PATH: "/ccauthorweb/novel/iscancreatenovel",
  ENV_KEY: "QIDIAN_COOKIE",
  UA: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
  // ---------- 共享界面（app.html）占位符用的平台文案 ----------
  channelLabel: "发布站点（频道）",
  channelTitle: "起点官方建书站点：site 值来自建书页站点卡片（data-site），不是男频1/女频0",
  channelOptions: [
    { value: "5", label: "起点-男生" },
    { value: "1", label: "QQ阅读-男生" },
    { value: "3", label: "起点-女生" },
    { value: "2", label: "QQ阅读-女生" },
    { value: "22", label: "潇湘书院" },
    { value: "23", label: "红袖添香" },
    { value: "37", label: "昆仑中文网-男生" },
    { value: "38", label: "昆仑中文网-女生" },
    { value: "32", label: "九天中文网-男生" },
    { value: "33", label: "九天中文网-女生" },
  ],
  deleteChapterHint: "删除勾选章节在远端已上传的部分（软删进起点回收站、可找回）；本地文件不受影响",
  deleteConfirmNote: "软删进起点回收站、可找回；本地文件不受影响",
  publishTitle: "把勾选的本地章节批量发布到目标书籍（起点章节只能追加，发布顺序=阅读顺序；远端已有的自动跳过）",
  publishRuleNote: "起点章节只能追加，发布顺序 = 阅读顺序",
  chapWordMin: 1, // 编辑器校验：单章 1~20000 字
  chapWordMax: 20000,
};

export class QidianApiError extends AppError {
  constructor(code, message) {
    super(code, message);
    this.name = "QidianApiError";
  }
}

/**
 * 判断一串 Cookie 是否是有效的起点登录态。
 * 返回 { ok:boolean, code?, message? }；网络/解析异常按「未登录」处理（ok:false），不抛出。
 */
export async function checkQidianLogin(cookieStr, { log } = {}) {
  if (!cookieStr || !String(cookieStr).trim()) return { ok: false, message: "无 Cookie" };
  let res;
  try {
    res = await fetch(`${QIDIAN.BASE}${QIDIAN.CHECK_LOGIN_PATH}?t=${Date.now()}`, {
      headers: {
        Cookie: String(cookieStr),
        "User-Agent": QIDIAN.UA,
        Accept: "application/json, text/plain, */*",
        Referer: `${QIDIAN.BASE}/`,
      },
    });
  } catch (e) {
    return { ok: false, message: `请求失败：${e.message}` };
  }
  const text = await res.text().catch(() => "");
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    // 未登录时常被重定向到登录页（HTML），不是 JSON → 视为未登录
    return { ok: false, message: `非 JSON 响应（HTTP ${res.status}）` };
  }
  const code = j.returnCode ?? j.code;
  const msg = String(j.returnMsg ?? j.message ?? j.info ?? "");
  // 确认未登录：匿名 / 登录态失效（实测匿名回 returnCode=4001、returnMsg=登录状态失效）
  if (String(code) === "4001") return { ok: false, code, message: msg || "登录状态失效" };
  // 明确的成功码
  if (Number(code) === 0 || Number(code) === 200 || code === "0" || code === "200") {
    log?.(`[登录判定] 已登录：code=${code} msg=${msg}`);
    return { ok: true, code };
  }
  // returnMsg 明确「成功」即判已登录：起点登录态的 returnCode 未必是 0/200——实测 2026-12 扫码
  // 登录后接口回 returnMsg=成功 但 returnCode 是其它值，只认 0/200 会把有效 Cookie 漏判丢弃。
  if (msg.includes("成功")) {
    log?.(`[登录判定] 已登录（按 returnMsg 判定）：code=${code} msg=${msg} 字段=[${Object.keys(j).join(",")}]`);
    return { ok: true, code, message: msg };
  }
  // 其它：保守视为未登录，把响应形态记进日志便于诊断（响应体不含 Cookie/凭证）
  log?.(`[登录判定] 未识别响应：code=${code} msg=${msg} raw=${text.slice(0, 200)}`);
  return { ok: false, code, message: msg || `returnCode=${code}` };
}

/**
 * 起点平台适配器。
 *
 * 接口形态（2026-12 用真实 Cookie 逆向 write.qq.com 前端 chunk 实测）：
 *   - 全部走 /ccauthorweb/ 下的 JSON 接口，**无需 encipher/HMAC 签名**：
 *     encipher.js（js-md5 + hmac）虽被页面加载，但这批接口根本没调用它；
 *     前端只有全局 $.ajaxSetup({headers:{timestamp, ptform:"authorwrite"}})。
 *   - 成功判定：returnCode === 2000（或 2200，建书特定态）；登录态失效 returnCode === 4001。
 *   - POST 走 JSON body（前端 o 封装对 POST 做 JSON.stringify(data)）。
 * 已落地：书籍列表 getNovelList、建书信息 getInfoWhenNewNovel、建书 createnovel（均实测连通）。
 * 章节上传接口在书籍管理页、需先有书，尚未挖到（publishChapter 仍为骨架）。
 */
export function createQidianPlatform(ctx) {
  const { loadEnv, saveEnvKey, log } = ctx || {};

  function auth() {
    const env = loadEnv ? loadEnv() : {};
    if (!env[QIDIAN.ENV_KEY]) throw new QidianApiError(-1, `.env 缺少 ${QIDIAN.ENV_KEY}（请先扫码登录起点）`);
    return env;
  }

  /**
   * 起点 /ccauthorweb/ 接口统一请求封装。
   * 带 Cookie + 浏览器头 + 前端全局的 ptform/ptfrom/timestamp 头 + X-TOKEN（=pubtoken Cookie）。
   * GET 把 data 拼 query；POST 默认 JSON body，`form:true` 时发 x-www-form-urlencoded。
   * 成功（returnCode 2000/2200/1000000）返回整个响应 JSON；否则抛 QidianApiError（带 code + returnMsg）。
   * ⚠️ 成功码分两套：书籍管理类 2000；章节/卷/字数类（/Chapter、/Volume、/words）1000000。
   */
  async function apiRequest(path, { method = "GET", data = null, form = false } = {}) {
    const env = auth();
    const cookie = String(env[QIDIAN.ENV_KEY]);
    // X-TOKEN：起点建书页/编辑器页都用 $.ajaxSetup beforeSend 给**所有**请求加 `X-TOKEN: getCookie("pubtoken")`，
    // 缺失会被服务端以通用错误拒绝（实测 createnovel 报 code=10027 信息错误）。从 Cookie 里取 pubtoken。
    const pubtoken = (cookie.match(/(?:^|;\s*)pubtoken=([^;]*)/) || [])[1] || "";
    const headers = {
      Cookie: cookie,
      "User-Agent": QIDIAN.UA,
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${QIDIAN.BASE}/portal/dashboard/create-novel?from=S1`,
      Origin: QIDIAN.BASE,
      "X-Requested-With": "XMLHttpRequest",
      ptform: "authorwrite", // 建书页 $.ajaxSetup 默认头
      ptfrom: "authorwrite", // 编辑器页 axios 全局头（官方两处拼写不一致，两个都带）
      timestamp: String(Date.now()),
    };
    if (pubtoken) headers["X-TOKEN"] = pubtoken;
    let url = `${QIDIAN.BASE}${path}`;
    const opts = { method, headers, redirect: "manual", signal: AbortSignal.timeout(20000) };
    if (method === "GET") {
      if (data && Object.keys(data).length) {
        const qs = new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)])).toString();
        url += (url.includes("?") ? "&" : "?") + qs;
      }
    } else if (form) {
      // 章节/卷/字数接口：form-urlencoded + body 里再带一份 _token（官方 S.a.stringify + _token:B("pubtoken")）
      headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      const body = { ...(data || {}) };
      if (pubtoken && !("_token" in body)) body._token = pubtoken;
      opts.body = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    } else {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data || {});
    }
    let res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      throw new QidianApiError(-1, `起点接口请求失败：${e.message}`);
    }
    const text = await res.text().catch(() => "");
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new QidianApiError(-1, `起点接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    const code = j.returnCode ?? j.code;
    const msg = String(j.returnMsg ?? j.message ?? "");
    log?.(`[起点接口] ${method} ${path.split("?")[0]} → code=${code} msg=${msg}`);
    if (Number(code) !== 2000 && Number(code) !== 2200 && Number(code) !== 1000000) {
      // 失败时把完整响应形态写进日志（业务响应不含凭证，安全），便于诊断
      try { log?.(`[起点接口] 失败响应 keys=[${Object.keys(j).join(",")}] 全文=${JSON.stringify(j).slice(0, 400)}`); } catch { /* ignore */ }
      throw new QidianApiError(Number(code) || -1, `起点 code=${code} ${msg}`.trim());
    }
    return j;
  }

  /** 我的书籍：GET /ccauthorweb/bookManage/getNovelList（实测登录态回 returnCode=2000，无书时 result=[]） */
  async function listBooks() {
    const j = await apiRequest("/ccauthorweb/bookManage/getNovelList");
    const raw = Array.isArray(j.result) ? j.result : Array.isArray(j.result?.list) ? j.result.list : [];
    // 字段名以起点实际返回为准（无书时拿不到样本），这里做防御式归一化，同时保留 raw
    return raw.map((b) => ({
      id: b.id ?? b.bookId ?? b.novelId ?? b.CBID ?? b.cbId ?? b.novelid ?? "",
      title: b.title ?? b.bookName ?? b.novelName ?? b.name ?? "（未命名）",
      author: b.authorName ?? b.author ?? b.penName ?? "",
      status: b.status ?? b.novelStatus ?? b.bookStatus ?? "",
      wordCount: b.wordCount ?? b.totalWordCount ?? b.words ?? "",
      chapterCount: b.chapterCount ?? b.articleCount ?? b.chapterNum ?? "",
      updatedAt: b.updateTime ?? b.lastUpdateTime ?? b.updatedAt ?? "",
      raw: b,
    }));
  }

  /**
   * 建书信息：GET /ccauthorweb/novel/getInfoWhenNewNovel?site=N
   * site=1 男频 / site=0 女频（实测）。返回分类树（含子类）+ 站点列表，供建书表单级联下拉。
   */
  async function getNovelInfo(site = 1) {
    const j = await apiRequest("/ccauthorweb/novel/getInfoWhenNewNovel", { data: { site: Number(site), t: Date.now() } });
    const r = j.result || {};
    const categories = (r.categoryVos || []).map((c) => ({
      id: c.categoryid ?? c.id,
      name: c.categoryname ?? c.name ?? "",
      desc: c.categorydesc ?? "",
      subcategories: (c.subcategoryList || []).map((s) => ({
        id: s.subcategoryid ?? s.id,
        name: s.subcategoryname ?? s.name ?? "",
      })),
    }));
    return { categories, sites: r.siteVOS || [], raw: r };
  }

  /**
   * 取账号在某站点/分类下的默认编辑组（getnovelgrouplist 的 lastNovelGroup）。
   * 失败不阻断建书（返回空串）——编辑组只是分配编辑，非建书必需。
   */
  async function defaultNovelGroup(site, categoryId, subcategoryId) {
    try {
      const j = await apiRequest("/ccauthorweb/novel/getnovelgrouplist", {
        data: { site, categoryid: categoryId, subcategoryid: subcategoryId, t: Date.now() },
      });
      return String(j.result?.lastNovelGroup ?? "");
    } catch {
      return "";
    }
  }

  /**
   * 创建新书：POST /ccauthorweb/novel/createnovel（JSON body）。
   * ⚠️ 这是会在用户账号上真实建书的写操作。
   * 字段名严格对齐起点前端 createBookStep 的数据组装函数 y()（逆向实测，2026-12）+ 真实浏览器抓包：
   *   site(int) / categoryid / subcategoryid / title / canduplicationtitle(0) / intro / novelgroup / isprecollection("0")
   * ——注意是 categoryid/subcategoryid（**不是** category/subcategory，传错会报「请选择作品分类」code=0），
   * 且**没有** limittype 字段。novelgroup 取账号默认编辑组（lastNovelGroup），isprecollection 固定 "0"（不预收藏）。
   * **关键**：请求必须带 X-TOKEN 头（=pubtoken Cookie，见 apiRequest），否则报 code=10027 信息错误。
   * 若起点校验不通过会把 returnMsg 原样抛出，便于按提示补字段。
   */
  async function createBook(params = {}) {
    const title = String(params.title ?? "").trim();
    if (!title) throw new QidianApiError(-2, "书名不能为空");
    const categoryId = String(params.categoryid ?? params.category ?? "").trim();
    const subcategoryId = String(params.subcategoryid ?? params.subcategory ?? "").trim();
    if (!categoryId) throw new QidianApiError(-2, "请选择作品类别");
    if (!subcategoryId) throw new QidianApiError(-2, "请选择子类别");
    const site = Number(params.site ?? 5); // 默认起点-男生（官方 site 卡片值，非男频1/女频0）
    // 编辑组：调用方没传就取账号默认组（与官方表单预填 lastNovelGroup 一致）
    const novelgroup = String(params.novelgroup ?? params.editorGroup ?? (await defaultNovelGroup(site, categoryId, subcategoryId)));
    const data = {
      site,
      categoryid: categoryId,
      subcategoryid: subcategoryId,
      title,
      canduplicationtitle: 0,
      intro: String(params.intro ?? "").trim() || "来阅文旗下网站阅读我的更多作品吧！",
      novelgroup,
      isprecollection: "0",
    };
    const j = await apiRequest("/ccauthorweb/novel/createnovel", { method: "POST", data });
    // returnCode 2000=成功；2200=建书特定态（重名书名确认，o 封装也视其为成功），把消息回传给界面提示
    return { ok: true, code: j.returnCode ?? j.code, message: j.returnMsg ?? "", result: j.result ?? null };
  }

  // ==================== 章节 / 卷（编辑器 chunk 逆向 + Firefox 抓包印证，2026-12） ====================
  // 编辑器 axios 实例：URL 以 /Chapter、/Volume、/volume、/words、/Bookset、/news 开头 → baseURL 改 /ccauthorweb；
  // 响应拦截器只认 returnCode===1000000 为成功（resolve(result)）。POST 一律 x-www-form-urlencoded + _token。

  /**
   * 卷 + 章节树：GET /ccauthorweb/Chapter/getVolumeChapters/CBID/<cb>?showVolumeNumber=-1
   * result.volumes = [{CVID, volumename, showtitle, volumesort, volumetype, isvip, chapters:[…]}]
   * 实测（《createnovel》）：returnCode=1000000；默认卷「作品相关」volumetype=0 sort=0，
   * 用户自建卷「第一卷」volumetype=1 sort=1；章节带 CCID/chaptertitle/status/chaptersort/actualwords。
   */
  async function listRemoteChapters(CBID) {
    const j = await apiRequest(`/ccauthorweb/Chapter/getVolumeChapters/CBID/${encodeURIComponent(String(CBID))}`, {
      data: { showVolumeNumber: -1, t: Date.now() },
    });
    const volumes = j.result?.volumes || [];
    return volumes.map((v) => ({
      CVID: String(v.CVID ?? ""),
      volumename: String(v.volumename ?? ""),
      showtitle: String(v.showtitle ?? ""),
      volumedesc: String(v.volumedesc ?? ""), // 改名（type=update）时要原样传回，否则卷简介被清空（官方 tt() 也带这字段）
      volumesort: Number(v.volumesort ?? 0),
      volumetype: Number(v.volumetype ?? 1),
      isvip: Number(v.isvip ?? -1),
      chapters: (v.chapters || []).map((c) => ({
        CCID: String(c.CCID ?? ""),
        chaptertitle: String(c.chaptertitle ?? ""),
        status: c.status,
        chaptersort: c.chaptersort,
        actualwords: Number(c.actualwords ?? c.totalwords ?? 0),
        updatetime: c.updatetime ?? "",
      })),
    }));
  }

  /**
   * 建卷 / 改卷 / 删卷：POST /ccauthorweb/Volume/volumeManageSubmit（form）。
   * 官方 UI（tt 函数）：新增 type="add"（CVID 传「排在其后」的卷 CVID，没有则空串）、
   * 改名/改简介 type="update"（带 CVID）、删除 type="delete"（volumename/volumedesc 传空）。
   * 返回归一化后的卷对象（result 里带新卷字段 + successMsg）。
   */
  async function volumeManageSubmit(CBID, { type, CVID = "", volumename = "", volumedesc = "" }) {
    const j = await apiRequest("/ccauthorweb/Volume/volumeManageSubmit", {
      method: "POST",
      form: true,
      data: { CBID: String(CBID), type, CVID: String(CVID), volumename, volumedesc },
    });
    const r = j.result || {};
    return {
      CVID: String(r.CVID ?? CVID ?? ""),
      volumename: String(r.volumename ?? volumename),
      volumesort: Number(r.volumesort ?? 0),
      volumetype: Number(r.volumetype ?? 1),
      successMsg: r.successMsg ?? "",
      raw: r,
    };
  }

  /**
   * 发布/更新章节：POST /ccauthorweb/Chapter/publishChapter（form）。⚠️ 真实写操作。
   * 字段严格对齐编辑器 chunk 的 h 组装函数 + Firefox 抓包（2026-12）：
   *   CBID / CVID / type(add|update) / [CCID 仅更新] / vipflag(-1 公众) / chaptertype(-1 公众) /
   *   status(2=立即发布, 5=定时) / chaptertitle / content / chapterextra(作者说,可空) / isconfirm(0) /
   *   _token(=pubtoken) / booktitle / chapterword(去空白字数)
   * content 归一化对齐官方 Y()：\n → \r\n、NBSP → 空格（抓包正文即 \r\n 分隔）。
   * chapterword = 去所有空白后的字符数（实测本地计算 = 服务端 actualwords，4760=4760）。
   */
  async function publishChapter(params = {}) {
    const CBID = String(params.CBID ?? params.book_id ?? "").trim();
    const CVID = String(params.CVID ?? "").trim();
    // 发布标题：优先用带章节号的 publishTitle（「第N章 标题」）——起点后台原样显示标题、
    // 不会自动加章号，不带号章节就没编号（2026-12 用户实测反馈）。
    // ⚠️ 七猫相反：服务端自动给展示名加章号（chapter_name_txt），必须继续用原标题，别学这里。
    const chaptertitle = String(params.publishTitle || params.chaptertitle || params.title || "").trim();
    if (!CBID) throw new QidianApiError(-2, "缺少 CBID（书籍 ID）");
    if (!CVID) throw new QidianApiError(-2, "缺少 CVID（卷 ID）");
    if (!chaptertitle) throw new QidianApiError(-2, "章节标题不能为空");
    const CCID = String(params.CCID ?? params.ccid ?? "").trim();
    const content = String(params.content ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/\u00A0/g, " ")
      .replace(/\n/g, "\r\n");
    if (!content.trim()) throw new QidianApiError(-2, `《${chaptertitle}》正文为空，跳过`);
    const data = {
      CBID,
      CVID,
      type: CCID && CCID !== "-1" ? "update" : "add",
      vipflag: Number(params.vipflag ?? -1),
      chaptertype: Number(params.chaptertype ?? -1),
      status: Number(params.status ?? 2), // 2=立即发布
      chaptertitle,
      content,
      chapterextra: String(params.chapterextra ?? ""),
      isconfirm: Number(params.isconfirm ?? 0),
      booktitle: String(params.booktitle ?? ""),
      chapterword: content.replace(/\s/g, "").length,
    };
    if (CCID && CCID !== "-1") data.CCID = CCID;
    const j = await apiRequest("/ccauthorweb/Chapter/publishChapter", { method: "POST", form: true, data });
    return { ok: true, code: j.returnCode ?? j.code, message: j.returnMsg ?? "", result: j.result ?? null, words: data.chapterword };
  }

  /** 章节正文（下载用）：GET /ccauthorweb/Chapter/getChapter/CBID/<cb>/CCID/<cc> → result.chapter */
  async function getChapterContent(CBID, CCID) {
    const j = await apiRequest(`/ccauthorweb/Chapter/getChapter/CBID/${encodeURIComponent(String(CBID))}/CCID/${encodeURIComponent(String(CCID))}`, {
      data: { t: Date.now() },
    });
    return j.result?.chapter ?? null;
  }

  /**
   * 删除章节（软删，可在起点回收站找回）：POST /ccauthorweb/Chapter/removeChpater（form）。
   * ⚠️ 真实写操作。官方编辑器 deleteChapter 方法走的就是这个（接口名官方拼写就是 removeChpater，少个 e）。
   * 注意 sureDelChapter 只是「预检」（判断删除后作品是否会被屏蔽，回 3000=会屏蔽），不真删。
   * 彻底删除（从回收站）另有 /Chapter/delChapter，要求章节已在回收站。
   */
  async function deleteChapter(CBID, CCID) {
    const j = await apiRequest("/ccauthorweb/Chapter/removeChpater", {
      method: "POST",
      form: true,
      data: { CBID: String(CBID), CCID: String(CCID) },
    });
    return { ok: true, code: j.returnCode ?? j.code, message: j.returnMsg ?? "" };
  }

  return {
    ...QIDIAN,
    capabilities: { upload: true }, // 章节上传已落地（共享 appserver 用它决定 uploadReady）
    checkLogin: (cookieStr) => checkQidianLogin(cookieStr, { log }),
    apiRequest,
    listBooks,
    getNovelInfo,
    createBook,
    listRemoteChapters,
    volumeManageSubmit,
    publishChapter,
    getChapterContent,
    deleteChapter,
  };
}
