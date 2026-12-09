/**
 * 三个平台共用的 NDJSON 流式响应工具。
 *
 * 上传进度（/api/publish）和下载进度（/api/chapters/download）都是「一行一个 JSON 事件」，
 * Content-Type / 缓存头 / 写失败兜底完全一致；平台适配层只需要产出事件对象。
 */
export function createNdjson(res, enabled) {
  if (enabled) {
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  }
  return {
    enabled,
    emit(obj) {
      if (!enabled) return;
      try {
        res.write(JSON.stringify(obj) + "\n");
      } catch {
        /* 客户端已断开，后续事件丢弃即可 */
      }
    },
    end() {
      if (!enabled) return;
      try {
        res.end();
      } catch {
        /* 客户端已断开 */
      }
    },
  };
}
