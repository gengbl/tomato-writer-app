// 主窗口 preload（CJS：Electron 沙箱化 preload 不支持 ESM）：
// 只暴露「选择目录」原生对话框（下载已上传章节时直接弹出）与「定时任务运行中」信号（关窗提示/托盘用），其余能力一律不开放
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pickDirectory", (opts) => ipcRenderer.invoke("pick-dir", opts || {}));
// 定时任务运行信号：渲染进程在任务开跑/收尾时调用（send 单向，无需回包）；主进程据此决定关窗时问不问「关闭还是最小化到托盘」
contextBridge.exposeInMainWorld("taskRunning", (on) => ipcRenderer.send("task-running", Boolean(on)));