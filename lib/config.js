import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function setting(name) {
  const key = "EASY_CODEX_" + name;
  if (Object.hasOwn(process.env, key)) return process.env[key];
  // 只检查本次实际要用的设置，以免把旧配置当成缺省值。
  for (const old of ["EASYTELL_" + name, "BATON_" + name]) {
    if (Object.hasOwn(process.env, old)) throw new Error(`${old} 已停用，请改用 ${key}`);
  }
}

export function checkAgentSetting() {
  if ((setting("AGENT") ?? "codex") !== "codex") throw new Error("EASY_CODEX_AGENT 当前仅支持 codex");
}

export function codexHome(env = process.env) {
  return resolve(env.CODEX_HOME || join(env.HOME || process.cwd(), ".codex"));
}

function piHome(env) {
  const home = env.HOME || homedir();
  return resolve((env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent")).replace(/^~(?=\/|$)/, () => home));
}

function piSessionRoot(env = process.env) {
  const dir = env.PI_CODING_AGENT_SESSION_DIR;
  return dir ? resolve(dir.replace(/^~(?=\/|$)/, () => env.HOME || homedir())) : join(piHome(env), "sessions");
}

const privateNames = new Set([".codex", ".pi", ".easy-pi", ".gemini"]);
export const privateDirectory = name => privateNames.has(name.toLowerCase());

export function reservedRoots(env = process.env) {
  return [codexHome(env), piHome(env), piSessionRoot(env)];
}

function sessionRoots(env = process.env) {
  const home = codexHome(env);
  return [join(home, "sessions"), join(home, "archived_sessions"), piSessionRoot(env)];
}

// 新旧目录并存也可能缺少团队会话归属。只检查入口，不打开旧文件。
export function checkDataDirectory(dataDir) {
  if (lstatSync(join(dataDir, "codex"), {throwIfNoEntry:false})) {
    throw new Error("当前数据目录下有旧版 codex 子目录。请核对 EASY_CODEX_DATA_DIR，使用已完成迁移的完整数据目录");
  }
}

export function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(EASY_CODEX_|EASYTELL_|BATON_|CODEX_WEBUI_|PI_PASSWORD$)/.test(key)));
}

export const copyTypes = {
  templates:"共享模板", library:"会话归属和分组", import:"导入记录",
  upload:"上传附件", groups:"团队共用文件夹",
};

// 对象声明目录，函数匹配动态名称，字符串标记文件类型。
const attachment = () => "upload";
const workspace = {
  "webui-library.json":"library",
  "webui-import.json":"import",
  uploads:id => /^attachment-[a-z0-9]{6}$/i.test(id) && attachment,
};
export const webData = {
  ...workspace,
  "login.json":"credential",
  "team-access.json":"team",
  "templates.json":"templates",
  team:{"groups.json":"groups", workspaces:id => /^[a-f0-9]{64}$/.test(id) && workspace},
};

export function nativeSessionRoots() {
  return sessionRoots().map(path => {
    try { return realpathSync(path); }
    catch (error) {
      if (error.code === "ENOENT") return path;
      throw error;
    }
  });
}
