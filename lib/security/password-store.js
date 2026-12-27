import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isStoredPassword, storedPasswordSessionSecret } from "./server-security.js";
import { setting } from "../config/environment.js";
import { legacyFile } from "../config/paths.js";

function preset(prefix = "") {
  const environmentPassword = setting(prefix + "PASSWORD") || null;
  const accessToken = environmentPassword ? null : setting(prefix + "ACCESS_TOKEN") || null;
  return {environmentPassword, accessToken, secret:environmentPassword || accessToken};
}

export function createAdminLogin(dataDir) {
  const managedPasswordPath = join(dataDir, "login.json");
  const configured = preset();
  const login = configured.secret ? configured : preset("CODEX_");
  if (login.secret) return {...login, managedPasswordPath, managedPassword:null};
  const managedPassword = loadStoredPassword(managedPasswordPath) ?? loadStoredPassword(legacyFile(dataDir, "login.json"));
  return {
    environmentPassword:null, accessToken:null, managedPasswordPath, managedPassword,
    secret:storedPasswordSessionSecret(managedPassword),
  };
}

export function loadStoredPassword(path) {
  const stat = lstatSync(path, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("管理员登录文件无效，已停止启动");
  let credential;
  try { credential = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("管理员登录文件读取失败，已停止启动"); }
  if (!isStoredPassword(credential)) throw new Error(`Invalid Easy Codex password store: ${path}`);
  return credential;
}

export function saveStoredPassword(path, credential) {
  if (!isStoredPassword(credential)) throw new Error("Invalid stored password credential");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(credential, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  chmodSync(path, 0o600);
}
