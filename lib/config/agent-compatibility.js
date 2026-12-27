import { homedir } from "node:os";
import { join, resolve } from "node:path";

// 旧登录、模板、团队授权及备份仍需读取历史目录。
export const legacyAgentIds = Object.freeze(["codex", "pi"]);
export const legacyRetryField = "piRetry";

export function codexHome(env = process.env) {
  return resolve(env.CODEX_HOME || join(env.HOME || process.cwd(), ".codex"));
}

function piHome(env) {
  const home = env.HOME || homedir();
  return resolve((env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent")).replace(/^~(?=\/|$)/, () => home));
}

export function piSessionRoot(env = process.env) {
  const dir = env.PI_CODING_AGENT_SESSION_DIR;
  return dir ? resolve(dir.replace(/^~(?=\/|$)/, () => env.HOME || homedir())) : join(piHome(env), "sessions");
}

// 不导入运行模块。备份工具、其他入口和已停用的入口共用同一份保护范围。
export const agentData = {
  codex:{
    privateNames:[".codex"],
    privateEnv:/^CODEX_WEBUI_/,
    reservedRoots:env => [codexHome(env)],
    nativeSessions:env => [join(codexHome(env), "sessions"), join(codexHome(env), "archived_sessions")],
  },
  pi:{
    privateNames:[".pi", ".easy-pi"],
    privateEnv:/^PI_PASSWORD$/,
    reservedRoots:env => [piHome(env), piSessionRoot(env)],
    nativeSessions:env => [piSessionRoot(env)],
    webData:{
      index:file => /^.+\.json$/.test(file) && "sessionIndex",
      sessions:file => /^.+\.jsonl$/.test(file) && "localSession",
    },
  },
  agy:{
    privateNames:[".gemini"],
    webData:{"webui-sessions.json":"sessionIndex"},
  },
};

const policies = Object.values(agentData);
const privateNames = new Set(policies.flatMap(rule => rule.privateNames ?? []));
export const privateAgentDirectory = name => privateNames.has(name.toLowerCase());
export const reservedRoots = () => policies.flatMap(rule => rule.reservedRoots?.(process.env) ?? []);

export function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("EASY_CODEX_") && !key.startsWith("EASYTELL_") && !key.startsWith("BATON_") &&
    !policies.some(rule => rule.privateEnv?.test(key))));
}
