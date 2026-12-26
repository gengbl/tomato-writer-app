/**
 * 番茄小说平台适配层。
 *
 * 只负责「番茄远端接口」这一件事：鉴权（Cookie + X-Secsdk-Csrf-Token）、书籍/卷/章节、
 * 发布前风险检查、卷对照与懒建卷。本地书稿解析一律用 platforms/shared/book.mjs，不在这里重复。
 *
 * 接口路径均来自作家后台前端 chunk 逆向（无公开文档），关键限制见 AGENTS.md「卷模式」一节。
 *
 * 用法：createTomatoPlatform({ loadEnv, saveEnvKey, removeEnvKey, log, logFile }) → adapter
 *   - loadEnv()  每次请求现读 .env（刷新 Token 后立即生效，不能缓存）
 *   - saveEnvKey(k, v) / removeEnvKey(k)  写/删 .env 单个键
 *   - log(...parts)  诊断日志（app.log）
 *   - logFile  日志文件路径（拼进错误消息，方便用户排查）
 */
import { AppError } from "./shared/errors.mjs";

const BASE = "https://fanqienovel.com";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
const COMMON = { aid: "2503", app_name: "muye_novel" };

export class TomatoApiError extends AppError {
  constructor(code, message) {
    super(code, message);
    this.name = "TomatoApiError";
  }
}

export function createTomatoPlatform(ctx) {
  const { loadEnv, saveEnvKey, log, logFile } = ctx;

  // ---------- 请求客户端 ----------

  function auth() {
    const env = loadEnv();
    if (!env.TOMATO_COOKIE) throw new TomatoApiError(-1, ".env 缺少 TOMATO_COOKIE");
    if (!env.TOMATO_CSRF_TOKEN) throw new TomatoApiError(-1, ".env 缺少 TOMATO_CSRF_TOKEN");
    return env;
  }

  function headers(env, extra = {}) {
    return {
      Cookie: env.TOMATO_COOKIE,
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      Origin: BASE,
      Referer: `${BASE}/main/writer/`,
      "X-Secsdk-Csrf-Token": env.TOMATO_CSRF_TOKEN,
      ...extra,
    };
  }

  async function parse(res, pathName) {
    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new TomatoApiError(res.status, `返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    if (j.code !== 0) {
      const msg = j.message || j.msg || "未知错误";
      // 按 code/message 给排查提示：-2033「章节不允许定时发文」（2026-12-26 真实定时任务被拒）——
      // 多方作者指南称番茄定时发布仅对签约作品开放（官方作品管理页按书籍 authorize_type 显示已签约徽章）；
      // 提示进错误消息（界面可见）也进 app.log（排障时一眼看到该往签约/立即发布方向查）
      const hint = /登录|登陆|csrf|权限|未授权|token/i.test(msg)
        ? "（鉴权可能失效，请先刷新 Token）"
        : j.code === -2033
          ? "（番茄规则：定时发文可能仅对签约作品开放——可改用立即发布，或先签约再定时）"
          : "";
      log(`[api-err] ${pathName} code=${j.code} msg=${msg}${hint} data=${JSON.stringify(j.data ?? null)}`);
      throw new TomatoApiError(j.code, `${msg}${hint}（番茄 code=${j.code}，详情见 ${logFile}）`);
    }
    return j.data;
  }

  function flat(p) {
    const r = {};
    for (const k of Object.keys(p)) r[k] = String(p[k]);
    return r;
  }

  async function apiGet(p, params = {}) {
    const env = auth();
    const qs = new URLSearchParams({ ...COMMON, ...flat(params) }).toString();
    const res = await fetch(`${BASE}${p}?${qs}`, { headers: headers(env) });
    return parse(res, p);
  }

  // 参数走 query 的 POST（番茄卷接口只认这种：实测 add_volume / modify/v0 传 JSON body 一律 code=-2 参数有误）
  async function apiPostQuery(p, params = {}) {
    const env = auth();
    const qs = new URLSearchParams({ ...COMMON, ...flat(params) }).toString();
    const res = await fetch(`${BASE}${p}?${qs}`, { method: "POST", headers: headers(env) });
    return parse(res, p);
  }

  async function apiPost(p, params = {}) {
    const env = auth();
    const body = new URLSearchParams({ ...COMMON, ...flat(params) }).toString();
    const res = await fetch(`${BASE}${p}`, {
      method: "POST",
      headers: headers(env, { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" }),
      body,
    });
    return parse(res, p);
  }

  // ---------- CSRF Token 刷新（与 refresh-token.sh 同原理） ----------

  // 用指定 Cookie 向番茄申请 CSRF Token（不写 .env；签发成功即证明 Cookie 有效）
  async function issueCsrf(cookie) {
    const res = await fetch(`${BASE}/api/author/book/book_list/v0?aid=2503&app_name=muye_novel`, {
      method: "HEAD",
      headers: {
        Cookie: cookie,
        "User-Agent": UA,
        Referer: `${BASE}/main/writer/`,
        "x-secsdk-csrf-request": "1",
        "x-secsdk-csrf-version": "1.2.22",
      },
    });
    const line = res.headers.get("x-ware-csrf-token");
    if (!line) throw new Error("响应里没有 x-ware-csrf-token 头——Cookie 可能已失效，请重新抓取");
    const [code, token, maxAge, , session] = line.split(",");
    if (code !== "0" || !token) throw new Error(`服务端拒绝签发 Token（code=${code}）——Cookie 可能已失效`);
    return { token, hours: Math.round(Number(maxAge) / 3600000), session: `${session ?? ""}`.slice(0, 8) };
  }

  async function refreshCsrf() {
    const env = loadEnv();
    if (!env.TOMATO_COOKIE) throw new Error(".env 缺少 TOMATO_COOKIE");
    const r = await issueCsrf(env.TOMATO_COOKIE);
    saveEnvKey("TOMATO_CSRF_TOKEN", r.token);
    log(`[token] CSRF Token 已刷新（有效期约 ${r.hours}h）`); // 只记状态，不记 Token 内容
    return { ok: true, hours: r.hours }; // 不把 Token 片段返回给界面/日志
  }

  // ---------- 卷 ----------

  async function fetchRemoteVolumeRaw(bookId) {
    const data = await apiGet("/api/author/volume/volume_list/v1", { book_id: bookId });
    return Array.isArray(data) ? data : (data?.volume_list ?? []);
  }

  // volume_list/v1 返回倒序（新卷在前），这里统一成显示顺序（第 1 卷在前）
  async function fetchRemoteVolumes(bookId) {
    return (await fetchRemoteVolumeRaw(bookId)).slice().reverse();
  }

  const volNameOf = (v) => String(v?.volume_name ?? "").trim();

  // 本地卷名 → 番茄卷的对照（规则）：
  // 1) 同名直接复用；2) 没同名的本地卷按位置认领番茄里未被认领的卷，并把番茄卷**改名成本地卷名**；
  // 3) 还多出来的本地卷 → add_volume 新建（dryRun 只报告不建：番茄不允许同时存在多个无章节的空卷）
  async function syncVolumes(bookId, names, { dryRun = false } = {}) {
    const raw = await fetchRemoteVolumeRaw(bookId); // 番茄原序（新卷在前）
    const display = raw.slice().reverse(); // 显示顺序（第 1 卷在前）
    const wanted = [...new Set(names.map((n) => String(n ?? "").trim()).filter(Boolean))];
    const taken = new Set();
    const matched = new Map(); // 本地卷名 → { volume_id, volume_name, action }
    for (const n of wanted) {
      const hit = display.find((v) => !taken.has(String(v.volume_id)) && volNameOf(v) === n);
      if (hit) {
        taken.add(String(hit.volume_id));
        matched.set(n, { volume_id: String(hit.volume_id), volume_name: volNameOf(hit), action: "复用同名卷" });
      }
    }
    const free = display.filter((v) => !taken.has(String(v.volume_id)));
    const toCreate = [];
    for (const n of wanted) {
      if (matched.has(n)) continue;
      const v = free.shift(); // 按位置认领：本地第 i 卷 ↔ 番茄第 i 卷
      if (v) {
        taken.add(String(v.volume_id));
        matched.set(n, { volume_id: String(v.volume_id), volume_name: volNameOf(v), action: `改名 → ${n}` });
      } else toCreate.push(n);
    }

    const actions = [];
    const renames = [...matched].filter(([, v]) => v.action !== "复用同名卷");
    if (renames.length) {
      if (dryRun) {
        for (const [n, v] of renames) actions.push(`将把番茄卷「${v.volume_name}」(${v.volume_id}) 改名为「${n}」`);
      } else {
        // modify/v0 要整卷列表（volume_data = 番茄**原序**，与官方 UI reverse 后一致），只改名字、不动 volume_id
        const nameById = new Map(renames.map(([n, v]) => [String(v.volume_id), n]));
        const vd = raw.map((v) => ({
          volume_id: String(v.volume_id),
          volume_name: nameById.get(String(v.volume_id)) ?? volNameOf(v),
        }));
        await apiPostQuery("/api/author/volume/modify/v0", { book_id: bookId, volume_data: JSON.stringify(vd) });
        for (const [n, v] of renames) {
          matched.set(n, { volume_id: v.volume_id, volume_name: n, action: `已改名「${v.volume_name}」→「${n}」` });
          actions.push(`已把番茄卷「${v.volume_name}」改名为「${n}」`);
        }
      }
    }

    for (const n of toCreate) {
      if (dryRun) actions.push(`番茄上没有可认领的卷：「${n}」将在发布该卷第一章前新建`);
      else actions.push(`番茄上没有可认领的卷：「${n}」将在发布该卷第一章前新建（番茄不许同时存在多个空卷）`);
      // 不在这里建：番茄 code=-4054 不让同时存在多个无章节的分卷，必须等该卷要发第一章时再建
      matched.set(n, { volume_id: "", volume_name: n, action: "待新建", pending: true });
    }

    const map = new Map();
    for (const n of wanted) map.set(n, matched.get(n));
    return { map, actions, volumes: wanted.map((n) => ({ local: n, ...matched.get(n) })) };
  }

  // 懒建卷：发布某卷的第一章前调用（add_volume 只认 query 参数）
  async function ensureRemoteVolume(bookId, name) {
    let createdId = "";
    try {
      const data = await apiPostQuery("/api/author/volume/add_volume/v0", { book_id: bookId, volume_name: name });
      createdId = String(data?.volume_id ?? "");
    } catch (e) {
      if (e.code === -4054)
        throw new TomatoApiError(
          -4054,
          `番茄不允许同时存在多个无章节的分卷，建卷「${name}」失败：先把前一卷的章节发出去（或删除空卷）`,
        );
      throw e;
    }
    if (!createdId) {
      const again = await fetchRemoteVolumes(bookId); // 接口没回 volume_id → 回查列表按名字找
      createdId = String(again.find((v) => volNameOf(v) === name)?.volume_id ?? "");
    }
    if (!createdId) throw new TomatoApiError(-1, `新建卷「${name}」失败：番茄没返回 volume_id`);
    log(`[volumes] 已新建卷「${name}」(volume_id=${createdId})`);
    return createdId;
  }

  // ---------- 章节 ----------

  // 章节列表：接口单页上限 100，自动翻页拉全量（满页才继续，最多 50 页兜底）
  async function fetchChapters(bookId, volumeId = "") {
    const items = [];
    for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
      const data = await apiGet("/api/author/chapter/chapter_list/v1", {
        book_id: bookId,
        volume_id: volumeId,
        page_index: pageIndex,
        page_count: 100,
        status: 0,
        must_have_correction_feedback: 0,
        need_correction_feedback_num: 1,
        sort: "",
      });
      const list = Array.isArray(data) ? data : (data?.item_list ?? []);
      items.push(...list);
      if (list.length < 100) break; // 不满一页 = 已取完
    }
    return items;
  }

  // 全书章节：逐卷取（实测 volume_id 传空不等于「全部卷」，逐卷取最稳），并补上 volume_id / volume_name
  async function fetchAllChapters(bookId) {
    const vols = await fetchRemoteVolumes(bookId);
    if (!vols.length) return fetchChapters(bookId, "");
    const out = [];
    for (const v of vols) {
      const id = String(v.volume_id);
      for (const it of await fetchChapters(bookId, id)) {
        if (!it.volume_id) it.volume_id = id;
        if (!it.volume_name) it.volume_name = volNameOf(v);
        out.push(it);
      }
    }
    return out;
  }

  // 章节正文：GET /api/author/edit_article/v0/（番茄前端 Publish chunk 的 GET_EDIT_ARTICLE，实测 code=0）。
  // data.content 是 HTML（每段一个 <p>，首段通常就是「第N章 标题」行），存盘前转纯文本段落。
  async function fetchChapterContent(bookId, itemId) {
    const data = await apiGet("/api/author/edit_article/v0/", { book_id: bookId, item_id: itemId, from_source: 1 });
    return {
      title: String(data?.title ?? "").trim(),
      content: String(data?.content ?? ""),
    };
  }

  // ---------- 发布前风险检查 ----------

  // 官网 UI「内容检测方式」同一端点：POST /app/book/pre_audit_article/v0/
  // pre_audit_type：1=基础检测（不限次数）、0=全面检测（每章节限 2 次）；返回 risk_texts 列表
  async function preAudit(itemId, html, type) {
    const data = await apiPost("/app/book/pre_audit_article/v0/", {
      item_id: itemId,
      content: html,
      pre_audit_type: type,
    });
    const r = data?.pre_audit_result ?? {};
    const risks = Array.isArray(r.risk_texts) ? r.risk_texts.filter((x) => x && x.text) : [];
    return { risks };
  }

  // 撤销定时发布（逆向自官方 ChapterManage chunk 4800 的「修改定时」弹框，2026-12-26）：
  // POST /api/author/article/modify_timer/v0/，timer_type=1 设/改定时、timer_type=0 取消定时
  //（章节回到未定时状态，之后可手动发布）。官方取消时 timer_time 原样传该章当前定时时刻、
  // preview_type=2、preview_content="[]"（与设定时形态一致，仅 timer_type 不同）。
  // 安全探测（2026-12-26，真实凭证）：不存在 item_id 回 code=-2004「章节不存在」——端点/鉴权/参数形态均通过。
  // 章节列表 chapter_list/v1 条目的 timer_time 非空 = 已设定时的章（官方章节总表同此判定）。
  async function cancelTimer(bookId, itemId, timerTime) {
    return apiPost("/api/author/article/modify_timer/v0/", {
      book_id: String(bookId),
      item_id: String(itemId),
      timer_type: 0,
      timer_time: Number(timerTime) || 0,
      preview_type: 2,
      preview_content: "[]",
    });
  }

  return {
    id: "tomato",
    name: "番茄小说",
    BASE,
    apiGet,
    apiPost,
    apiPostQuery,
    refreshCsrf,
    issueCsrf,
    fetchRemoteVolumeRaw,
    fetchRemoteVolumes,
    volNameOf,
    syncVolumes,
    ensureRemoteVolume,
    fetchChapters,
    fetchAllChapters,
    fetchChapterContent,
    preAudit,
    cancelTimer,
  };
}
