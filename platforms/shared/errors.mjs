// 三个平台共用的错误类型：code 语义与各平台接口一致（-1 通用错误、-2 参数/请求错误…）。
// server.mjs 里的 TomatoApiError 继承本类，HTTP 层统一按 code 决定状态码。
export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AppError";
    this.code = code;
  }
}
