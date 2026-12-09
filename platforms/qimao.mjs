/**
 * 七猫作家中心平台适配层。
 *
 * 现状（2026-12 用真实 Cookie 逆向 zuozhe.qimao.com 前端 chunk + 真实账号全链路 E2E 验证）：
 *   ✅ 扫码登录 + 登录判定
 *   ✅ 我的书籍（book-list-v2 游标分页）、建书选项（book-option）、创建新书（save-book-info）
 *   ✅ 章节上传：卷列表/建卷/改名（volume-list、save-volume、del-volume）、
 *      发章（**V2** upload-chapter）、更新章（save-chapter）、章节列表（list）、
 *      正文预览（preview-chapter）、删章（del-chapter，仅限最新一章草稿）
 *
 * 签名方案（逆向自 app.811d3478.js 的 axios 拦截器，全链路实测通过）：
 *   - 请求体**不需要** AES 加密：y.encrypt 只对 needApiInfo 登记的敏感接口加密，
 *     书籍/章节这批接口原样返回明文 JSON。
 *   - `sign` 头 = md5("AUTHORIZATION=" + SIGN_KEY)（恒定值）。
 *   - POST 另加 `b-sign` 头 = md5(JSON.stringify(body) + SIGN_KEY)，**键序关键**：
 *     时间戳 t 必须是 body 的最后一个键（官方拦截器把 t 追加在末尾再签名）。
 *   - GET 把 t 拼在 query 末尾即可，不带 URL sign。
 *   - 成功判定：响应**没有** errors 字段；失败形如 {errors:{code,title}}。
 *
 * 平台规则（全部真实账号实测，2026-12）：
 *   - 章节上传必须走 **V2** 端点 /api/pc/v2/book-chapter/upload-chapter：新建书的
 *     chapter_index_rule="1"（新规则）→ 官方 useChapterNameV2=true → V1 报
 *     40003261「编辑器改版升级」。chapter_name 传空串、全标题放 chapter_name_v2。
 *   - volume_content_type 必须传 "0"（空串报 40003074）。
 *   - **分卷约束**：正文（默认）卷永远可收章；自定义卷需书里先有 ≥1 章已发布章节
 *     才能收章（全草稿状态传自定义卷一律 40003074，与 publish_type 无关）。
 *     → publishChapter 捕获 40003074 后兜底重试第一个卷（volume-list 首位=建书自带
 *     的「正文」卷；volume_type 字段恒为 "0" 分不出默认卷，只能按位置），note 回传提示。
 *   - 正文限 1000~50000 字（chapter_config.words_min_limit/max，比起点严）；
 *     chapter_content 是 HTML（官方编辑器是 Quill 富文本）；整段重复报 40002001。
 *   - 删章 del-chapter **仅限最新一章草稿**（已发布/审核中报 40003023）；
 *     删卷 del-volume 仅限空卷（非空报 40003054）。
 *   - 删书 del-book 无视章/卷残留直接整本删（E2E 清理手段，实测可靠）。
 *   - 章节列表已发布/草稿要分两次查（is_draft=0 / is_draft=1+chapter_type=1），
 *     且**草稿条目 volume_id 恒为 0**（按卷过滤也查不到草稿归属）→ 树里草稿挂默认卷。
 *   - 已发布列表缺 chapter_name/search_type/order_type/tab_type/volume_id 任一参数
 *     报 40001002；chapter_name_txt 是服务端自动加章号的展示名（会重复标题里已有的
 *     「第N章」），匹配一律用 chapter_name（原样标题）。
 *
 * 登录判定（实测，2026-12）：
 *   GET /api/pc/v1/book/book-list-v2  匿名 → {"errors":{"code":"40002013","title":"登录已失效，请重新登录"}}
 *   登录态 → 无 errors。用这个接口轮询判断扫码是否成功。
 *
 * 登录页：https://zuozhe.qimao.com/front/register-login/login（SPA 路由，扫码后回跳作家中心）
 */
import crypto from "node:crypto";
import { AppError } from "./shared/errors.mjs";

// 官方前端拦截器里的签名密钥（app.811d3478.js 的 O 常量，逆向所得；恒定不变）
const SIGN_KEY = "e4dgHJb831kSWNw4";
const md5 = (s) => crypto.createHash("md5").update(s, "utf8").digest("hex");
// 七猫中文网 client_id（奇妙=2、纵横=3、脑洞=4、短故事=5、剧本=6；本 app 服务 zuozhe.qimao.com=1）
const CLIENT_ID = "1";

export const QIMAO = {
  id: "qimao",
  name: "七猫作家中心",
  appTitle: "七猫小说发布工具",
  BASE: "https://zuozhe.qimao.com",
  LOGIN_URL: "https://zuozhe.qimao.com/front/register-login/login",
  HOME_URL: "https://zuozhe.qimao.com/",
  COOKIE_DOMAIN: "qimao.com", // 登录 Cookie 挂在 .qimao.com / zuozhe.qimao.com，按 URL 取（见 appserver）
  CHECK_LOGIN_PATH: "/api/pc/v1/book/book-list-v2?page=1&count=1",
  ENV_KEY: "QIMAO_COOKIE",
  UA: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
  // ---------- 共享界面（app.html）占位符用的平台文案 ----------
  channelLabel: "发布频道",
  channelTitle: "七猫按男频/女频分流，作品类别下拉随频道变化",
  channelOptions: [
    { value: "0", label: "男频" },
    { value: "1", label: "女频" },
  ],
  deleteChapterHint: "删除勾选章节在远端已上传的部分。⚠️ 七猫只允许删除「最新一章草稿」（已发布/审核中的删不了）；删除不可恢复，本地文件不受影响",
  deleteConfirmNote: "七猫只允许删除最新一章草稿，删除后不可恢复；本地文件不受影响",
  publishTitle: "把勾选的本地章节批量发布到目标书籍（发布顺序=阅读顺序；远端已有的自动跳过；单章正文限 1000~50000 字）",
  publishRuleNote: "七猫章节按发布顺序追加；自定义卷需书里已有已发布章节才能收章（否则自动落入正文卷）",
  chapWordMin: 1000, // chapter_config.words_min_limit/max：单章 1000~50000 字（比起点严）
  chapWordMax: 50000,
};

export class QimaoApiError extends AppError {
  constructor(code, message) {
    super(code, message);
    this.name = "QimaoApiError";
  }
}

/**
 * 判断一串 Cookie 是否是有效的七猫登录态。
 * 返回 { ok:boolean, code?, message? }；网络/解析异常按「未登录」处理（ok:false），不抛出。
 */
export async function checkQimaoLogin(cookieStr, { log } = {}) {
  if (!cookieStr || !String(cookieStr).trim()) return { ok: false, message: "无 Cookie" };
  let res;
  try {
    res = await fetch(`${QIMAO.BASE}${QIMAO.CHECK_LOGIN_PATH}`, {
      headers: {
        Cookie: String(cookieStr),
        "User-Agent": QIMAO.UA,
        Accept: "application/json, text/plain, */*",
        Referer: `${QIMAO.BASE}/`,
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
  const err = j && j.errors;
  if (err) {
    const code = String(err.code ?? "");
    if (code === "0" || code === "200") {
      log?.(`[登录判定] 已登录：errors.code=${code}`);
      return { ok: true, code };
    }
    if (code === "40002013") return { ok: false, code, message: err.title || "登录已失效，请重新登录" };
    return { ok: false, code, message: err.title || err.details || `code=${code}` };
  }
  // 没有 errors 字段：book-list 正常返回数据，视为已登录
  if (j && (j.data !== undefined || j.code !== undefined)) {
    log?.(`[登录判定] 已登录（无 errors 且有数据）：code=${j.code ?? "0"} 字段=[${Object.keys(j).join(",")}]`);
    return { ok: true, code: j.code ?? "0" };
  }
  log?.(`[登录判定] 未识别响应：raw=${text.slice(0, 200)}`);
  return { ok: false, message: `无法识别的响应：${text.slice(0, 80)}` };
}
/**
 * 七猫平台适配器。
 *
 * 接口形态（2026-12 用真实 Cookie 逆向 zuozhe.qimao.com 前端 chunk + 真实账号实测）：
 *   - 全部 JSON 接口（GET query / POST JSON body），带 sign 头；POST 另带 b-sign（键序敏感）。
 *   - 成功 = 响应无 errors 字段；失败 = {errors:{code,title}} → 抛 QimaoApiError。
 */
export function createQimaoPlatform(ctx) {
  const { loadEnv, log } = ctx || {};

  function auth() {
    const env = loadEnv ? loadEnv() : {};
    if (!env[QIMAO.ENV_KEY]) throw new QimaoApiError(-1, `.env 缺少 ${QIMAO.ENV_KEY}（请先扫码登录七猫）`);
    return env;
  }

  /**
   * 七猫接口统一请求封装。
   * GET：data 拼 query（t 放最后）；POST：JSON body（t 追加为最后一个键后 JSON.stringify，
   * b-sign = md5(body + SIGN_KEY)——键序必须与发送的 body 完全一致）。
   * 成功返回整个响应 JSON；失败抛 QimaoApiError（带 errors.code + title）。
   * 日志只记路径与 code/title（响应体不含凭证，但也不记全文，防意外）。
   */
  async function apiRequest(path, { method = "GET", data = null } = {}) {
    const env = auth();
    const cookie = String(env[QIMAO.ENV_KEY]);
    const headers = {
      Cookie: cookie,
      "User-Agent": QIMAO.UA,
      Accept: "application/json, text/plain, */*",
      Referer: `${QIMAO.BASE}/`,
      Origin: QIMAO.BASE,
      "Content-Type": "application/json",
      "pc-version": "1.0.0",
      screen: "1920,1080",
      sign: md5("AUTHORIZATION=" + SIGN_KEY),
    };
    let url = `${QIMAO.BASE}${path}`;
    const opts = { method, headers }; // signal 每次尝试单独建（重试时不共享已耗时的超时器）
    if (method === "GET") {
      const p = { ...(data || {}), t: Date.now() }; // t 放最后（与官方拦截器一致）
      const qs = new URLSearchParams(Object.entries(p).map(([k, v]) => [k, String(v)])).toString();
      url += (url.includes("?") ? "&" : "?") + qs;
    } else {
      const body = { ...(data || {}) };
      delete body.t;
      body.t = Date.now(); // t 必须是最后一个键：b-sign 对序列化后的字符串签名，键序变了就验签失败
      const text = JSON.stringify(body);
      headers["b-sign"] = md5(text + SIGN_KEY);
      opts.body = text;
    }
    let res;
    let lastNetErr = null;
    // 瞬时网络故障：连接阶段错误（UND_ERR_CONNECT* = 连接没建立、请求没到服务器）最多重试 2 次（带退避）；
    // 读写阶段错误不重试（请求可能已被服务器处理，重试会重复发章）
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
        lastNetErr = null;
        break;
      } catch (e) {
        const ncode = String(e?.cause?.code || "");
        if (!/^UND_ERR_CONNECT/i.test(ncode)) throw new QimaoApiError(-1, `七猫接口请求失败：${e.message}`);
        lastNetErr = e;
        if (attempt < 2) {
          log?.(`[七猫接口] ${method} ${path.split("?")[0]} 连接失败（${ncode}），重试（第 ${attempt + 1}/2 次）…`);
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        }
      }
    }
    if (!res) throw new QimaoApiError(-1, `七猫接口请求失败：${lastNetErr?.message || "连接失败"}`);
    const text = await res.text().catch(() => "");
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new QimaoApiError(-1, `七猫接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    const err = j && j.errors;
    if (err) {
      const code = String(err.code ?? "");
      const title = String(err.title || err.details || "");
      log?.(`[七猫接口] ${method} ${path.split("?")[0]} → code=${code} ${title}`);
      throw new QimaoApiError(Number(code) || -1, `七猫 code=${code} ${title}`.trim());
    }
    log?.(`[七猫接口] ${method} ${path.split("?")[0]} → ok`);
    return j;
  }

  /** 我的书籍：GET /api/pc/v1/book/book-list-v2（游标分页 next_id，官方书籍管理页同款） */
  async function listBooks() {
    const all = [];
    let nextId = "";
    for (let page = 0; page < 50; page++) {
      const j = await apiRequest("/api/pc/v1/book/book-list-v2", { data: { next_id: nextId } });
      const list = Array.isArray(j.data?.list) ? j.data.list : [];
      all.push(...list);
      nextId = String(j.data?.next_id || "");
      if (!nextId || !list.length) break;
    }
    // 列表接口不返回作者名/章节数/更新时间（pen_name 是全局状态、不在书条目里），留空；raw 保留全字段
    return all.map((b) => ({
      id: String(b.book_id ?? ""),
      title: String(b.title ?? "（未命名）"),
      author: "",
      status: String(b.is_over) === "1" ? "已完结" : "连载中",
      wordCount: b.total_words ?? "", // 官方口径：作品已审字数
      chapterCount: "",
      updatedAt: "",
      raw: b,
    }));
  }

  /**
   * 建书信息：GET /api/pc/v1/book/book-option?client_id=1
   * data.category_list = [男频频道, 女频频道]，各 {category:[{category_name,id,children:[{category_name,id}]}], tag_info}；
   * data.is_girl_list = [{label:男生,value:"0"},{label:女生,value:"1"}]。
   * 共享界面的「发布站点」下拉在七猫就是男频/女频（site 参数按 is_girl 解释）。
   */
  async function getNovelInfo(site = 0) {
    const isGirl = String(site) === "1" ? 1 : 0;
    const j = await apiRequest("/api/pc/v1/book/book-option", { data: { client_id: CLIENT_ID } });
    const d = j.data || {};
    const channels = Array.isArray(d.category_list) ? d.category_list : [];
    const ch = channels[isGirl] || {};
    const categories = (Array.isArray(ch.category) ? ch.category : []).map((c) => ({
      id: String(c.id ?? ""),
      name: String(c.category_name ?? ""),
      subcategories: (Array.isArray(c.children) ? c.children : []).map((s) => ({
        id: String(s.id ?? ""),
        name: String(s.category_name ?? ""),
      })),
    }));
    return { categories, sites: d.is_girl_list || [], raw: d };
  }
  /**
   * 取某分类的标签组，每组选第 1 个 tag_id 拼成 tag_ids。
   * 七猫建书必填 tag_ids：每个标签组至少 1 个（tag-list-option 返回的组随分类变化——
   * 玄幻这类分类没有「现实题材」组，硬传反而报 40003010；每组可选 1~3 个，选 1 个即满足下限）。
   * GET /api/pc/v1/book/tag-list-option（category_id = category_2 子类 id，官方建书 chunk 同款参数）。
   */
  async function pickTags(category2) {
    const tj = await apiRequest("/api/pc/v1/book/tag-list-option", {
      data: { book_id: "", category_id: String(category2), client_id: CLIENT_ID, activity_id: "" },
    });
    const groups = Array.isArray(tj.data?.tag_list) ? tj.data.tag_list : [];
    const picks = groups
      .map((g) => (Array.isArray(g.data) ? g.data : [])[0]?.tag_id)
      .filter((x) => x !== undefined && x !== null && String(x) !== "");
    if (!picks.length) throw new QimaoApiError(-2, "没取到该分类的标签组（tag-list-option 返回空），无法自动选标签建书");
    return picks.join(",");
  }

  /**
   * 创建新书：POST /api/pc/v1/book/save-book-info（JSON body）。⚠️ 真实写操作。
   * 字段对齐官方建书表单 formData（chunk-4279bc6a.js 逆向 + 真实账号实测成功建书）：
   *   client_id / book_id("") / title / is_girl / category_1 / category_2 / tag_ids /
   *   is_over("0" 连载中) / book_desc / cover_num("1") / cover_type("2"=用官方默认封面、免上传) /
   *   book_updated_at("") / characters("") / book_status("") / book_activity_id("") /
   *   is_training("0") / modify_num(3) / pay_wishes_content("")
   * 成功回 data.book_id。若七猫校验不通过会把 errors.title 原样抛出，便于按提示补字段。
   */
  async function createBook(params = {}) {
    const title = String(params.title ?? "").trim();
    if (!title) throw new QimaoApiError(-2, "书名不能为空");
    const isGirl = String(params.site ?? params.is_girl ?? "0") === "1" ? "1" : "0";
    const category1 = String(params.category ?? params.category_1 ?? "").trim();
    const category2 = String(params.subcategory ?? params.category_2 ?? "").trim();
    if (!category1 || !category2) throw new QimaoApiError(-2, "请选择作品类别与子类别");
    const tagIds = String(params.tag_ids ?? "").trim() || (await pickTags(category2));
    const data = {
      client_id: CLIENT_ID,
      book_id: "",
      title,
      is_girl: isGirl,
      category_1: category1,
      category_2: category2,
      tag_ids: tagIds,
      is_over: "0",
      book_desc: String(params.intro ?? params.book_desc ?? "").trim() || "作品简介即将更新，敬请期待。",
      cover_num: "1",
      cover_type: "2",
      book_updated_at: "",
      characters: "",
      book_status: "",
      book_activity_id: "",
      is_training: "0",
      modify_num: 3,
      pay_wishes_content: "",
    };
    const j = await apiRequest("/api/pc/v1/book/save-book-info", { method: "POST", data });
    return {
      ok: true,
      code: 0,
      message: "",
      result: j.data ?? null,
      book_id: String(j.data?.book_id ?? ""),
      book_name: title, // 建书成功提示用《书名》（book_id 不回显，见 AGENTS.md）
    };
  }

  // ==================== 卷 / 章节 ====================

  /** 章节列表拉全（分页）：is_draft=0 已发布 / is_draft=1+chapter_type=1 草稿。
   * ⚠️ 已发布查询缺 chapter_name/search_type/order_type/tab_type/volume_id 任一参数报 40001002。 */
  async function listAllChapters(bookId, extra = {}) {
    const out = [];
    let page = 1;
    for (;;) {
      const j = await apiRequest("/api/pc/v1/book-chapter/list", {
        data: {
          book_id: String(bookId),
          page,
          page_size: 50,
          chapter_name: "",
          search_type: "2",
          order_type: "2",
          tab_type: "0",
          volume_id: "",
          is_draft: 0,
          ...extra,
        },
      });
      const list = Array.isArray(j.data?.list) ? j.data.list : [];
      out.push(...list);
      const total = Number(j.data?.data_total ?? 0);
      if (!list.length || out.length >= total || page >= 200) break;
      page++;
    }
    return out;
  }

  /**
   * 卷 + 章节树（共享 appserver 契约：[{CVID, volumename, showtitle, volumedesc, volumesort,
   * volumetype, isvip, chapters:[{CCID, chaptertitle, status, …}]}]）。
   * 卷：GET volume-list（volume_type 恒 "0" 分不出默认卷 → 建书自带的第一个卷「正文」映射 volumetype=1，
   * 供共享层「无卷名章节进默认卷」逻辑用；改名后仍是首位、不受影响）。
   * 章：已发布（带真实 volume_id）按卷归位；草稿 volume_id 恒 0（官方列表不给归属）→ 全挂第一个卷、
   * status_name=草稿箱（匹配靠标题，归属不准只影响展示分组、不影响去重）。
   */
  async function listRemoteChapters(bookId) {
    const id = String(bookId ?? "").trim();
    if (!id) throw new QimaoApiError(-2, "缺少 book_id（书籍 ID）");
    const vj = await apiRequest("/api/pc/v1/book-chapter/volume-list", { data: { book_id: id } });
    const rawVols = Array.isArray(vj.data?.list) ? vj.data.list : [];
    const [published, drafts] = await Promise.all([
      listAllChapters(id, { is_draft: 0 }),
      listAllChapters(id, { is_draft: 1, chapter_type: 1 }),
    ]);
    const mapChap = (c, isDraft) => ({
      CCID: String(c.chapter_id ?? ""),
      chapter_id: String(c.chapter_id ?? ""),
      // chapter_name 是原样标题；chapter_name_txt 是服务端自动加章号的展示名（会重复「第N章」），不用它匹配
      chaptertitle: String(c.chapter_name || c.chapter_name_txt || ""),
      status: c.chapter_status, // "3"=待审核 "1"=草稿
      status_name: String(c.status_name || (isDraft ? "草稿箱" : "")),
      is_draft: isDraft ? 1 : 0,
      chaptersort: Number(c.chapter_index ?? 0),
      chapter_index: String(c.chapter_index ?? ""),
      actualwords: Number(c.words_num ?? 0),
      updatetime: c.publish_time ?? "",
      raw: c,
    });
    return rawVols.map((v, idx) => ({
      CVID: String(v.volume_id ?? ""),
      volume_id: String(v.volume_id ?? ""),
      volumename: String(v.volume_title ?? ""),
      showtitle: String(v.volume_title ?? ""),
      volumedesc: "", // 七猫卷没有简介字段
      volumesort: Number(v.volume_index ?? idx + 1),
      volumetype: idx === 0 ? 1 : 0,
      isvip: -1,
      raw: v,
      chapters: [
        ...published.filter((c) => String(c.volume_id ?? "") === String(v.volume_id ?? "")).map((c) => mapChap(c, false)),
        ...(idx === 0 ? drafts.map((c) => mapChap(c, true)) : []),
      ],
    }));
  }
  /**
   * 建卷 / 改卷 / 删卷。七猫官方是一个接口两用：
   *   POST /api/pc/v1/book-chapter/save-volume
   *     新建 = {book_id, volume_title}（响应 data 为空 {} → 前后 diff volume-list 拿新卷 ID）
   *     改名 = {book_id, volume_title, volume_id}（官方 chunk：options[t].volume_id && (a.volume_id=…)）
   *   删除 = POST del-volume {volume_id}（仅限空卷，非空报 40003054）
   * CVID（插入位置）是起点概念，七猫卷按创建顺序追加、忽略该参数；volumedesc 七猫无此字段、忽略。
   */
  async function volumeManageSubmit(bookId, { type, CVID = "", volumename = "", volumedesc = "" } = {}) {
    const id = String(bookId ?? "").trim();
    const name = String(volumename ?? "").trim();
    if (!id) throw new QimaoApiError(-2, "缺少 book_id（书籍 ID）");
    if (!name) throw new QimaoApiError(-2, "卷名不能为空");
    if (type === "delete") {
      await apiRequest("/api/pc/v1/book-chapter/del-volume", { method: "POST", data: { volume_id: String(CVID) } });
      return { CVID: String(CVID), volumename: name, volumesort: 0, volumetype: 0, successMsg: "已删除", raw: {} };
    }
    if (type === "update") {
      await apiRequest("/api/pc/v1/book-chapter/save-volume", {
        method: "POST",
        data: { book_id: id, volume_title: name, volume_id: String(CVID) },
      });
      return { CVID: String(CVID), volumename: name, volumesort: 0, volumetype: 1, successMsg: "已改名", raw: {} };
    }
    // add：先快照卷 ID，建完再 diff 出新卷（save-volume 响应不带新卷 ID）
    const before = await apiRequest("/api/pc/v1/book-chapter/volume-list", { data: { book_id: id } });
    const beforeIds = new Set((Array.isArray(before.data?.list) ? before.data.list : []).map((v) => String(v.volume_id)));
    await apiRequest("/api/pc/v1/book-chapter/save-volume", { method: "POST", data: { book_id: id, volume_title: name } });
    const after = await apiRequest("/api/pc/v1/book-chapter/volume-list", { data: { book_id: id } });
    const vols = Array.isArray(after.data?.list) ? after.data.list : [];
    const nv =
      vols.find((v) => !beforeIds.has(String(v.volume_id))) ||
      vols.find((v) => String(v.volume_title ?? "") === name) ||
      null;
    if (!nv) throw new QimaoApiError(-1, `已提交建卷「${name}」，但 volume-list 里找不到新卷（稍后重试或到官方后台查看）`);
    return {
      CVID: String(nv.volume_id ?? ""),
      volumename: String(nv.volume_title ?? name),
      volumesort: Number(nv.volume_index ?? 0),
      volumetype: 0,
      successMsg: "已新建",
      raw: nv,
    };
  }

  /** 本地纯文本 → 七猫要的 HTML 段落（官方编辑器是 Quill 富文本，正文按 <p> 存） */
  function textToHtml(text) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const paras = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      paras.push(`<p>${t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`);
    }
    return paras.join("");
  }

  /**
   * 发布/更新章节。⚠️ 真实写操作。
   * 新章：POST /api/pc/v2/book-chapter/upload-chapter（V2 端点；V1 对新规则书报 40003261）。
   *   chapter_index 取 chapter-index 接口的「下一号」（全书连续）；chapter_name 空串、
   *   全标题放 chapter_name_v2；publish_type "1"=立即发布 "3"=草稿（默认立即，对齐起点的 status=2）。
   * 更新（带 CCID=chapter_id）：POST /api/pc/v2/book-chapter/save-chapter，
   *   需 version（官方编辑器同路径：chapter-index 带 chapter_id → chapter_info.version）。
   * **分卷兜底**：书里还没有已发布章节时自定义卷收章必报 40003074 → 自动改投默认卷
   * （volume-list 首位）重试一次，note 里说明（共享层写进上传日志）。
   */
  async function publishChapter(params = {}) {
    const bookId = String(params.CBID ?? params.book_id ?? "").trim();
    const chaptertitle = String(params.chaptertitle ?? params.title ?? "").trim();
    if (!bookId) throw new QimaoApiError(-2, "缺少 book_id（书籍 ID）");
    if (!chaptertitle) throw new QimaoApiError(-2, "章节标题不能为空");
    const content = textToHtml(params.content);
    if (!content) throw new QimaoApiError(-2, `《${chaptertitle}》正文为空，跳过`);
    const chapterId = String(params.CCID ?? params.ccid ?? "").trim();
    const publishType = String(params.publish_type ?? "1");

    if (chapterId && chapterId !== "-1") {
      // 更新已有章：version / 原 chapter_index / 原卷 都从 chapter-index 取
      const info = await apiRequest("/api/pc/v1/book-chapter/chapter-index", { data: { book_id: bookId, chapter_id: chapterId } });
      const ci = info.data?.chapter_info || {};
      const data = {
        book_id: bookId,
        chapter_id: chapterId,
        chapter_type: "1",
        chapter_index: String(ci.chapter_index ?? params.chapter_index ?? ""),
        chapter_name: "",
        chapter_name_v2: chaptertitle,
        is_vip: "",
        chapter_content: content,
        author_say: String(params.author_say ?? ci.author_say ?? ""),
        publish_type: publishType,
        volume_id: String(params.CVID ?? ci.volume_id ?? ""),
        volume_content_type: "0",
        disclaimer_type: "0",
        is_update_chapter_name: 1,
        pc_version: "1.0.0",
        version: String(ci.version ?? params.version ?? ""),
      };
      const j = await apiRequest("/api/pc/v2/book-chapter/save-chapter", { method: "POST", data });
      return { ok: true, code: 0, message: "", result: j.data ?? null, words: Number(j.data?.words_num ?? 0) };
    }

    // 新章
    const volumeId = String(params.CVID ?? "").trim();
    if (!volumeId) throw new QimaoApiError(-2, "缺少 CVID（卷 ID）");
    const ci = await apiRequest("/api/pc/v1/book-chapter/chapter-index", { data: { book_id: bookId, chapter_id: "" } });
    const data = {
      book_id: bookId,
      chapter_id: "",
      chapter_type: "1",
      chapter_index: String(ci.data?.chapter_info?.chapter_index ?? ""),
      chapter_name: "",
      chapter_name_v2: chaptertitle,
      is_vip: "",
      chapter_content: content,
      author_say: String(params.author_say ?? ""),
      publish_type: publishType,
      volume_id: volumeId,
      volume_content_type: "0", // 必须 "0"，空串报 40003074
      disclaimer_type: "0",
      is_update_chapter_name: 0,
      pc_version: "1.0.0",
    };
    try {
      const j = await apiRequest("/api/pc/v2/book-chapter/upload-chapter", { method: "POST", data });
      return { ok: true, code: 0, message: "", result: j.data ?? null, words: Number(j.data?.words_num ?? 0), volume_id: volumeId };
    } catch (e) {
      // 40003074 = 分卷不收章：书里还没有已发布章节时自定义卷一律拒收 → 兜底投默认卷（volume-list 首位）
      if (String(e.code) === "40003074") {
        const vl = await apiRequest("/api/pc/v1/book-chapter/volume-list", { data: { book_id: bookId } });
        const defVol = (Array.isArray(vl.data?.list) ? vl.data.list : [])[0];
        if (defVol && String(defVol.volume_id) !== volumeId) {
          log?.(`[七猫发布] 《${chaptertitle}》目标卷 ${volumeId} 拒收（40003074），兜底改投默认卷「${defVol.volume_title}」(${defVol.volume_id})`);
          data.volume_id = String(defVol.volume_id);
          const j = await apiRequest("/api/pc/v2/book-chapter/upload-chapter", { method: "POST", data });
          return {
            ok: true,
            code: 0,
            message: "",
            result: j.data ?? null,
            words: Number(j.data?.words_num ?? 0),
            volume_id: String(defVol.volume_id),
            volume_name: String(defVol.volume_title ?? ""),
            note: `目标卷暂不能收章（七猫要求书里已有已发布章节），本章已放入「${defVol.volume_title}」卷`,
          };
        }
      }
      throw e;
    }
  }

  /** 章节正文（下载用）：GET preview-chapter → data.content 纯文本（\n\r 分段）；兼容 HTML 兜底剥标签 */
  async function getChapterContent(bookId, chapterId) {
    const j = await apiRequest("/api/pc/v1/book-chapter/preview-chapter", {
      data: { book_id: String(bookId ?? ""), chapter_id: String(chapterId ?? "") },
    });
    const d = j.data || {};
    let content = String(d.content ?? d.chapter_content ?? "");
    if (/<[a-z][\s\S]*>/i.test(content)) {
      content = content
        .replace(/<\s*br\s*\/?\s*>/gi, "\n")
        .replace(/<\/p>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ");
    }
    return content.replace(/\r\n?/g, "\n");
  }

  /**
   * 删除章节：POST del-chapter {book_id, volume_id, chapter_id}。⚠️ 破坏性操作。
   * **七猫限制：只能删除最新一章草稿**（已发布/待审核报 40003023），删除不可恢复。
   * volume_id 从 chapter-index 取该章实际归属（草稿在列表接口里 volume_id 恒 0）。
   */
  async function deleteChapter(bookId, chapterId) {
    const id = String(bookId ?? "").trim();
    const cid = String(chapterId ?? "").trim();
    if (!id || !cid) throw new QimaoApiError(-2, "缺少 book_id 或 chapter_id");
    let volumeId = "";
    try {
      const info = await apiRequest("/api/pc/v1/book-chapter/chapter-index", { data: { book_id: id, chapter_id: cid } });
      volumeId = String(info.data?.chapter_info?.volume_id ?? "");
    } catch {
      /* 取不到就传空串，让服务端校验 */
    }
    await apiRequest("/api/pc/v1/book-chapter/del-chapter", {
      method: "POST",
      data: { book_id: id, volume_id: volumeId, chapter_id: cid },
    });
    return { ok: true, code: 0, message: "" };
  }

  /**
   * 删除整本书：POST del-book {book_id}（无视章/卷残留直接整本删，实测可靠）。
   * ⚠️⚠️ 最破坏性的操作：共享层没有接它的路由，仅供 E2E 清理与将来的「删书」功能使用。
   */
  async function deleteBook(bookId) {
    const id = String(bookId ?? "").trim();
    if (!id) throw new QimaoApiError(-2, "缺少 book_id");
    const j = await apiRequest("/api/pc/v1/book/del-book", { method: "POST", data: { book_id: id } });
    return { ok: true, code: 0, message: "", result: j.data ?? null };
  }

  return {
    ...QIMAO,
    capabilities: { upload: true }, // 章节上传已落地（共享 appserver 用它决定 uploadReady）
    checkLogin: (cookieStr) => checkQimaoLogin(cookieStr, { log }),
    apiRequest,
    listBooks,
    getNovelInfo,
    createBook,
    listRemoteChapters,
    volumeManageSubmit,
    publishChapter,
    getChapterContent,
    deleteChapter,
    deleteBook,
  };
}