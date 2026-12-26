// sync-guide.mjs —— 把仓库根 使用说明.md 同步成代码层内嵌模块 guide-md.mjs
// 用途：server.mjs 的 GET /api/guide（⑤ 使用说明 tab）运行时优先读 使用说明.md 文件
// （开发版即时生效；打包版读 asar 内副本），文件缺失时回落这里生成的 GUIDE_MD——
// 保证单独运行 app（asar 异常/文件被删）时使用说明 tab 仍能显示。
// 用法：
//   npm run sync:guide            改完 使用说明.md 后跑（重新生成 guide-md.mjs）
//   node scripts/sync-guide.mjs --check   只校验 guide-md.mjs 是否与 md 一致（不一致退出码 1）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const mdPath = path.join(root, "使用说明.md");
const outPath = path.join(root, "guide-md.mjs");

const md = fs.readFileSync(mdPath, "utf8");
// 模板字符串转义：反斜杠、反引号、${ —— 其余原样（换行保留，生成文件可读可 diff）
const esc = md.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
const header = `// ⚠️ 生成文件，勿手改——由 scripts/sync-guide.mjs 从 使用说明.md 生成（npm run sync:guide）。
// 用途：server.mjs GET /api/guide（⑤ 使用说明 tab）的代码层内嵌兜底：
// 运行时优先读 使用说明.md 文件（开发版即时生效；打包版读 asar 内副本，build.files 已含），
// 文件缺失时回落到这里的 GUIDE_MD，保证单独运行 app 时使用说明仍能显示。
`;

if (process.argv.includes("--check")) {
  const cur = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "";
  const want = `${header}export const GUIDE_MD = \`\n${esc}\n\`;\n`;
  if (cur === want) {
    console.log("[sync-guide] ✓ guide-md.mjs 与 使用说明.md 一致");
    process.exit(0);
  }
  console.error("[sync-guide] ✗ guide-md.mjs 已过期——跑 npm run sync:guide 重新生成");
  process.exit(1);
}

fs.writeFileSync(outPath, `${header}export const GUIDE_MD = \`\n${esc}\n\`;\n`);
console.log(`[sync-guide] ✓ guide-md.mjs 已生成（${(fs.statSync(outPath).size / 1024).toFixed(1)} KB，源 md ${(md.length / 1024).toFixed(1)} KB）`);
