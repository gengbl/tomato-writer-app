// 主窗口 preload（CJS：Electron 沙箱化 preload 不支持 ESM）：
// 只暴露「选择目录」原生对话框（下载已上传章节时直接弹出），其余能力一律不开放
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pickDirectory", (opts) => ipcRenderer.invoke("pick-dir", opts || {}));
