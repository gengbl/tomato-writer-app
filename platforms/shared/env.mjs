/**
 * .env 读写（值可能含分号，必须按第一个 = 切分）。
 *
 * 三个 app 各自有独立的 .env（番茄/起点/七猫数据目录不同），用同一个实现、传各自的 ENV_FILE。
 * 每次 loadEnv 都现读文件：登录/刷新 Token 后立即生效，不缓存。
 */
import fs from "node:fs";

export function createEnvStore(ENV_FILE) {
  function loadEnv() {
    const env = {};
    if (!fs.existsSync(ENV_FILE)) return env;
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i <= 0) continue;
      let v = line.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
        v = v.slice(1, -1);
      env[line.slice(0, i).trim()] = v;
    }
    return env;
  }

  function saveEnvKey(key, value) {
    const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
    const line = `${key}=${value}`;
    const next = text.replace(new RegExp(`^${key}=.*$`, "m"), line);
    if (next !== text) {
      fs.writeFileSync(ENV_FILE, next);
      return;
    }
    const prefix = text && !text.endsWith("\n") ? text + "\n" : text;
    fs.writeFileSync(ENV_FILE, prefix + line + "\n");
  }

  function removeEnvKey(key) {
    if (!fs.existsSync(ENV_FILE)) return;
    const text = fs.readFileSync(ENV_FILE, "utf8");
    fs.writeFileSync(ENV_FILE, text.replace(new RegExp(`^${key}=.*\\n?`, "m"), ""));
  }

  return { ENV_FILE, loadEnv, saveEnvKey, removeEnvKey };
}
