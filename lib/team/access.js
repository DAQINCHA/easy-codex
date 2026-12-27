import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { legacyFile } from "../config/paths.js";
import { inside, isDirectory, privatePath } from "../workspace/folder-service.js";
import { createStoredPassword, isStoredPassword, storedPasswordSessionSecret, verifyStoredPassword } from "../security/server-security.js";

function readSettings(file) {
  const info = lstatSync(file, {throwIfNoEntry:false});
  if (!info) return null;
  if (!info.isFile()) throw new Error();
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  return data;
}

const validSession = session => typeof session === "string" && session.length > 0;

function validateSpaces({workspaces, defaultId}) {
  if (!Array.isArray(workspaces) || workspaces.some(entry =>
    typeof entry.name !== "string" || !entry.name || typeof entry.path !== "string" || !entry.path ||
    entry.id !== directoryId(entry.path)) ||
    new Set(workspaces.map(entry => entry.id)).size !== workspaces.length ||
    (defaultId !== undefined && defaultId !== "" && !workspaces.some(entry => entry.id === defaultId))) throw new Error();
}

function checkAccess(data) {
  if (typeof data.enabled !== "boolean" ||
      (data.allowed !== undefined && (!Array.isArray(data.allowed) || !data.allowed.includes("codex")))) throw new Error();
}

function readTeam(dataDir) {
  const saved = readSettings(join(dataDir, "team-access.json"));
  const old = !saved || saved.loginSource === "codex"
    ? readSettings(legacyFile(dataDir, "team-access.json")) : null;
  if (!saved && !old) return {revision:0, enabled:false, workspaces:[], defaultId:""};
  if (saved) {
    checkAccess(saved);
    if (!Number.isSafeInteger(saved.revision)) throw new Error();
  }
  if (old) {
    checkAccess(old);
    if (old.loginSource !== undefined) throw new Error();
  }
  const data = saved ?? old;
  if (data.loginSource !== undefined &&
      (data.loginSource !== "codex" || data.password !== undefined || !isStoredPassword(old?.password))) throw new Error();

  const space = data.workspaces === undefined ? data.spaces?.codex ?? old : data;
  validateSpaces(space);
  const password = data.loginSource === "codex" ? old.password : data.password;
  const session = data.session === undefined ? old?.session : data.session;
  if ((session !== undefined && !validSession(session)) ||
      ((data.enabled || password !== undefined) && (!isStoredPassword(password) || !validSession(session)))) throw new Error();
  return {
    revision:saved?.revision ?? 0, enabled:data.enabled, password, session,
    workspaces:space.workspaces, defaultId:space.defaultId ?? "",
  };
}

function load(dataDir) {
  try { return readTeam(dataDir); }
  catch {
    throw new Error("团队设置无效或未授权 Codex，团队访问未开启。请核对 team-access.json");
  }
}

export function backupTeamSettings(dataDir) {
  const settings = load(dataDir);
  const workspaces = settings.workspaces.map(({id, name, path}) => ({id, name, path}));
  return {revision:0, enabled:false, workspaces, defaultId:settings.defaultId};
}

function directoryId(path) {
  return createHash("sha256").update(path).digest("hex");
}

function directoryAvailable(entry) {
  try { return realpathSync(entry.path) === entry.path && !privatePath(entry.path) && isDirectory(entry.path); }
  catch { return false; }
}

function label(name) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 80 || /[\r\n]/.test(name)) {
    throw new Error("工作区名称需为 1 至 80 个字符");
  }
  return name.trim();
}

export function createTeamAccess({dataDir, admin, teamPort, listeners, listen}) {
  const file = join(dataDir, "team-access.json");
  let workspace, browseRoots, onChange;
  const addresses = listeners.map(row => row.address).filter(host => !["::1","127.0.0.1","localhost"].includes(host));
  let settings, failure = "", changing = false, servers = [], closed = false;
  try { settings = load(dataDir); }
  catch (error) {
    failure = error.message;
    console.warn("[easy-codex]", failure);
  }

  const matchesPassword = password => verifyStoredPassword(password, settings?.password);
  const allows = () => !!settings?.enabled && !!workspace;
  const view = data => ({
    workspaces:data?.workspaces ?? [], defaultId:data?.defaultId || "",
    enabled:!!data?.enabled, session:data?.session
  });

  function sharedRoots() {
    if (!settings) throw new Error(failure);
    return browseRoots;
  }

  function checkShared(path) {
    try { workspace(path); }
    catch { throw new Error("Codex 无法访问该目录，请重新选择工作区"); }
  }

  function workspaceAvailable(entry) {
    if (!directoryAvailable(entry)) return false;
    try { checkShared(entry.path); return true; }
    catch { return false; }
  }

  function status() {
    if (!settings) throw new Error(failure);
    return {
      revision:settings.revision, enabled:settings.enabled, online:servers.length > 0, error:failure,
      hasPassword:isStoredPassword(settings?.password), port:teamPort, addresses,
      defaultId:settings.defaultId,
      workspaces:settings.workspaces.map(entry => ({...entry, available:workspaceAvailable(entry)})),
    };
  }

  async function start() {
    if (closed) throw new Error("服务正在关闭");
    try {
      servers = await listen();
      if (closed) stop();
      failure = "";
    } catch {
      throw new Error("团队入口启动失败，请检查端口和监听地址");
    }
  }

  function stop() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections?.();
    }
    servers = [];
  }

  function editSpace(space, {action, agentId, id, name, path}) {
    if (agentId !== undefined) throw new Error("团队工作区已合并，请刷新页面后重试");
    const entry = space.workspaces.find(item => item.id === id);
    if (action === "add") {
      if (typeof path !== "string" || !path.trim()) throw new Error("请选择工作区");
      checkShared(path);
      const canonical = realpathSync(path);
      if (canonical !== path) checkShared(canonical);
      if (privatePath(canonical) || inside(canonical, resolve(dataDir))) throw new Error("不能分享此目录");
      const key = directoryId(canonical);
      if (space.workspaces.some(item => item.id === key)) throw new Error("此工作区已经添加");
      space.workspaces.push({path:canonical, id:key, name:label(name || basename(canonical) || canonical)});
      if (!space.defaultId) space.defaultId = key;
    } else if (!entry) throw new Error("工作区已移除");
    else if (action === "rename") entry.name = label(name);
    else if (action === "default") space.defaultId = id;
    else if (action === "remove") {
      space.workspaces = space.workspaces.filter(item => item !== entry);
      if (id === space.defaultId) space.defaultId = space.workspaces[0]?.id || "";
    } else throw new Error("未知团队设置");
    if (new Set(space.workspaces.map(row => row.name)).size !== space.workspaces.length) {
      throw new Error("工作区名称已被使用，请换一个名称");
    }
  }

  async function update(change) {
    const {action, password, revision} = change;
    if (!settings) throw new Error(failure);
    if (changing || revision !== settings.revision) throw new Error("设置已更新，请重新打开团队管理");
    changing = true;
    const next = structuredClone(settings);
    try {
      if (action === "password" || action === "enable") {
        if (password || action === "password") {
          if (typeof password !== "string" || !password.trim() || password.length < 12 || password.length > 256) {
            throw new Error("团队密码需为 12 至 256 个字符");
          }
          if (password === admin.environmentPassword || password === admin.accessToken ||
              verifyStoredPassword(password, admin.managedPassword)) throw new Error("团队密码不能与管理员密码相同");
          next.password = createStoredPassword(password);
          next.session = randomUUID();
        }
        if (action === "enable") {
          if (!isStoredPassword(next.password)) throw new Error("请先设置团队密码");
          if (!next.workspaces.some(workspaceAvailable)) throw new Error("请先添加可用的团队工作区");
          next.enabled = true;
          next.session = randomUUID();
        }
      } else if (action === "disable") {
        next.enabled = false;
        next.session = randomUUID();
      } else editSpace(next, change);
      next.revision++;
      const launch = next.enabled && !servers.length;
      if (launch) await start();
      try {
        mkdirSync(dataDir, {recursive:true, mode:0o700});
        const tmp = file + "." + randomUUID();
        writeFileSync(tmp, JSON.stringify(next) + "\n", {mode:0o600, flag:"wx"});
        renameSync(tmp, file);
      } catch {
        if (launch) stop();
        throw new Error("无法保存团队设置");
      }
      const previous = settings;
      settings = next;
      onChange(view(next), view(previous));
      if (!next.enabled) { stop(); failure = ""; }
      return status();
    } finally { changing = false; }
  }

  return {
    status, update, matchesPassword, allows, sharedRoots, workspaceAvailable,
    initial:() => view(settings),
    bindWorkspace(resolveWorkspace, roots, notify) {
      workspace = resolveWorkspace;
      browseRoots = roots;
      onChange = notify;
    },
    secret() {
      return settings?.enabled ? storedPasswordSessionSecret(settings.password) + "." + settings.session : null;
    },
    resume() {
      if (allows()) {
        changing = true;
        start().catch(error => { failure = error.message; }).finally(() => { changing = false; });
      }
    },
    close() { closed = true; stop(); }
  };
}
