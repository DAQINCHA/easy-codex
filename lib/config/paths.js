import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

export function sessionRoots(env = process.env) {
  const home = codexHome(env);
  return [join(home, "sessions"), join(home, "archived_sessions"), piSessionRoot(env)];
}

// 仅供读取迁移前的文件，不允许旧目录把登录信息指向别处。
export function legacyFile(dataDir, name) {
  const dir = join(dataDir, "codex");
  const info = lstatSync(dir, {throwIfNoEntry:false});
  if (info && !info.isDirectory()) throw new Error("旧数据目录无效");
  return join(dir, name);
}

export function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(EASY_CODEX_|EASYTELL_|BATON_|CODEX_WEBUI_|PI_PASSWORD$)/.test(key)));
}
