/**
 * 上传平台注册表 —— 番茄 / 起点 / 七猫。
 *
 * 分工：
 *   - 本地书稿解析（目录/卷/章节扫描、md/txt/docx 读取、md→HTML、docx 生成）
 *     全部在 ./shared/book.mjs，三个平台共用，不在各平台里重复实现；
 *     「浏览目录 / 加载章节」的路由级逻辑也在 book.mjs（browseDir / bookChaptersPayload），
 *     前端逻辑在 ./shared/bookbrowse.js（createBookBrowser，经 GET /shared/bookbrowse.js 挂载）。
 *   - 公共错误类型在 ./shared/errors.mjs（AppError），NDJSON 进度流在 ./shared/stream.mjs，
 *     .env 读写在 ./shared/env.mjs。
 *   - 起点 / 七猫是两个独立 app（qidian/、qimao/，各自 server.mjs + electron/ + builder.json），
 *     共用 ./shared/appserver.mjs（扫码登录流 + 本地书稿浏览 + 上传骨架）与 ./shared/app.html（界面模板）。
 *     番茄是仓库根目录的独立 app（server.mjs + index.html + electron/），不走 appserver。
 *   - 每个平台只实现自己的远端适配（登录凭证、书籍/卷/章节接口、内容格式、发布流程），
 *     文件命名 platforms/<平台>.mjs，导出 create<平台>Platform(ctx) 工厂。
 *
 * 适配层契约（createXxxPlatform(ctx) 返回的对象）：
 *   ctx = { loadEnv, saveEnvKey, removeEnvKey, log, logFile }
 *   返回：{ id, name, BASE, apiGet, apiPost, apiPostQuery,        // 平台自己的请求封装
 *           refreshCsrf, issueCsrf,                                // 凭证刷新（番茄用）
 *           fetchRemoteVolumes, volNameOf, syncVolumes, ensureRemoteVolume, // 卷
 *           fetchChapters, fetchAllChapters, fetchChapterContent,  // 章节
 *           preAudit }                                             // 发布前检（可选）
 *
 * 接入新平台时：新建 platforms/<平台>.mjs 实现上面契约 → 在下方 PLATFORMS 里 implemented 置 true →
 * server.mjs 按请求里的 platform 参数取对应适配器分派（未知/缺省一律回落番茄）。
 */

export const DEFAULT_PLATFORM = "tomato";

export const PLATFORMS = [
  {
    id: "tomato",
    name: "番茄小说",
    implemented: true,
    module: "./tomato.mjs",
    note: "已完整实现并通过全部自检；接口来自作家后台 chunk 逆向。",
  },
  {
    id: "qidian",
    name: "起点中文网",
    implemented: true,
    module: "./qidian.mjs",
    note:
      "独立 app 在 qidian/。扫码登录 + 我的书籍 + 创建新书 + 章节上传全部落地（真实账号全链路验证）。" +
      "/ccauthorweb/ JSON 接口不需要 encipher/HMAC 签名；关键是 X-TOKEN 头（pubtoken Cookie）+ form 模式 _token。",
  },
  {
    id: "qimao",
    name: "七猫中文网",
    implemented: true,
    module: "./qimao.mjs",
    note:
      "独立 app 在 qimao/。扫码登录 + 我的书籍 + 创建新书 + 卷/章节上传全部落地（真实账号全链路验证，2026-12）。" +
      "请求体不需要 y.encrypt（只登记敏感接口）；sign 头=md5(\"AUTHORIZATION=\"+密钥)、POST 另带 b-sign=md5(body+密钥)（t 键放最后）。" +
      "章节上传必须走 V2 upload-chapter（新规则书 V1 报 40003261）；单章 1000~50000 字；" +
      "自定义卷需书里已有已发布章节才能收章（适配层 40003074 兜底进正文卷）。",
  },
];

export function getPlatformMeta(id) {
  return PLATFORMS.find((p) => p.id === id) ?? null;
}

// 未知平台一律回落番茄，保证老前端（不带 platform 参数）行为不变
export function normalizePlatform(id) {
  return getPlatformMeta(id) ? String(id) : DEFAULT_PLATFORM;
}

export function listPlatforms() {
  return PLATFORMS.map((p) => ({ ...p }));
}
