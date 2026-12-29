import { readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createLibrary } from "../threads/library.js";
import { isNativeSideChat } from "../threads/native-side-chats.js";
import { resolveSafeRegularFile } from "../security/server-security.js";
import { uploadReference } from "../../public/shared/upload-path.js";
import { readTeamGroups, writeTeamGroups } from "./groups.js";

const filePrefix = "附件路径：";

function canonical(path) {
  try { return realpathSync(path); }
  catch { return path; }
}

// Never use a process-wide 'current workspace'. Each page subscribes to one
// workspace and every action carries that same ID, including after reconnects.
export function createTeamRuntime({dataDir, request, broadcast, revoke, settings, workspaceAvailable, getSharedTemplates}) {
  const spaces = new Map();
  // Keep removed workspaces in the index too. Revoking a share must never
  // cause its old threads to appear in the admin's history.
  const libraries = new Map(), owners = new Map();
  const root = join(dataDir, "team", "workspaces");
  let catalog = readTeamGroups(dataDir);
  const groups = () => catalog?.groups ?? [];
  const configured = new Set((settings.workspaces ?? []).map(row => row.id));
  let directories = [];
  try { directories = readdirSync(root); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const id of directories) if (/^[a-f0-9]{64}$/.test(id)) loadLibrary(id, configured.has(id));

  function groupAliases() {
    const aliases = {};
    const valid = new Set(groups().map(row => row.id));
    for (const space of spaces.values()) {
      const previous = catalog?.legacyIds[space.id];
      if (!previous || !workspaceAvailable(space)) continue;
      aliases[space.id] = Object.fromEntries(Object.entries(previous).filter(([, id]) => valid.has(id)));
    }
    return aliases;
  }

  // 目录和模板共用，每次仍按工作区分别取会话和置顶，禁止把发起方的快照转给其它工作区。
  function refreshLibraries() {
    for (const space of spaces.values()) {
      if (workspaceAvailable(space)) broadcast(space.library.snapshot(), space.id);
    }
  }

  function replaceGroups(groups, {saveLocal, removed} = {}) {
    const previous = catalog ?? {version:1, groups:[], legacyIds:{}};
    const next = {...previous, groups};
    writeTeamGroups(dataDir, next, {createOnly:!catalog});
    try {
      // 新建并移入对话、离线导入都先写目录。即使断电，原会话仍有原来的归属。
      saveLocal?.();
    } catch (error) {
      try { writeTeamGroups(dataDir, previous); }
      catch {
        catalog = next;
        refreshLibraries();
        throw new Error("已创建文件夹，但未能保存对话分组，请检查数据目录");
      }
      catalog = previous;
      throw error;
    }
    catalog = next;
    if (removed) for (const library of libraries.values()) library.dropGroup(removed);
    refreshLibraries();
  }

  function loadLibrary(id, shared = true) {
    if (!libraries.has(id)) {
      const library = createLibrary({
        dataDir:join(root, id), request, getSharedTemplates,
        team:{
          id, owners, groups, groupAliases, replaceGroups, legacyIds:catalog?.legacyIds[id],
          checkMigration:!catalog && shared,
          active:() => spaces.has(id) && workspaceAvailable(spaces.get(id))
        },
        workspace:path => checkPath(spaces.get(id), path),
        broadcast:data => broadcast(data, id)
      });
      libraries.set(id, library);
    }
    return libraries.get(id);
  }

  function configure(next) {
    settings = next;
    const shared = new Set(next.enabled ? next.workspaces.map(row => row.id) : []);
    for (const [id, space] of spaces) {
      if (shared.has(id)) continue;
      spaces.delete(id);
      revoke(space.library);
    }
    if (!next.enabled) return;
    const added = [];
    for (const entry of next.workspaces) {
      if (spaces.has(entry.id)) continue;
      const dir = join(root, entry.id);
      added.push({id:entry.id, path:entry.path, uploads:join(dir, "uploads"), library:loadLibrary(entry.id)});
    }
    // 先完整核对已有库的归属和迁移状态。启动导入完成后再开放工作区，此时网页尚未连接。
    for (const space of added) space.library.applyImport();
    for (const space of added) spaces.set(space.id, space);
  }

  function checkPath(space, path) {
    if (!space || spaces.get(space.id) !== space || (path && path !== space.path) || !workspaceAvailable(space)) {
      throw new Error("该工作区已不可用，请重新选择");
    }
    return space.path;
  }

  function uploadFor(space, value) {
    const uploads = space?.uploads || join(dataDir, "uploads");
    const path = uploadReference(value, space?.id || "", uploads);
    if (path === null) throw new Error("附件不属于当前工作区，请重新上传");
    if (path && resolveSafeRegularFile(uploads, relative(uploads, path)) !== path) {
      throw new Error("找不到当前入口的附件，请重新上传");
    }
    return path ?? value;
  }

  // 个人和团队共用相同的归属检查。只改写网页上传的引用，不改写原生历史。
  function checkedTurn(space, turn) {
    const cwd = space ? checkPath(space, turn.cwd) : turn.cwd;
    function checkUpload(value) {
      if (!value || typeof value !== "string") return value;
      const path = resolve(cwd || space?.path || ".", value);
      const checked = uploadFor(space, path);
      const real = canonical(checked);
      if (real !== checked) uploadFor(space, real);
      return path === checked ? value : checked;
    }
    if (Array.isArray(turn.input)) for (const part of turn.input) {
      if (part?.type === "localImage" || part?.type === "local_image") part.path = checkUpload(part.path);
      if (part?.type !== "text" || typeof part.text !== "string" || !part.text.includes(filePrefix)) continue;
      // 普通附件由网页按行追加在正文末尾，路径是 JSON 字符串。
      const lines = part.text.trimEnd().split(/\r?\n/);
      let changed = false;
      for (let i = lines.length - 1; i >= 0 && lines[i].startsWith(filePrefix); i--) {
        let path;
        try { path = JSON.parse(lines[i].slice(filePrefix.length)); }
        catch { break; }
        const checked = checkUpload(path);
        if (path !== checked) {
          lines[i] = filePrefix + JSON.stringify(checked);
          changed = true;
        }
      }
      if (changed) part.text = lines.join("\n");
    }
    return {...turn, cwd};
  }

  function listing() {
    const workspaces = settings.workspaces.filter(workspaceAvailable).map(({id, name}) => ({id, name}));
    const defaultId = workspaces.find(item => item.id === settings.defaultId)?.id || workspaces[0]?.id || "";
    return {type:"host/workspaces", workspaces, defaultId};
  }

  function clientConfig(id) {
    const {workspaces, defaultId} = listing();
    const workspaceId = workspaces.find(item => item.id === id)?.id || defaultId;
    const space = spaces.get(workspaceId);
    const defaultCwd = space?.path || "";
    return {team:true, workspaces, workspaceId, uploadsDir:space?.uploads, defaultCwd, home:"", projectless:false,
      browseRoots:defaultCwd ? [defaultCwd] : []};
  }

  // 只记原生返回的父子关系，不把子任务注册为普通会话或写入工作区索引。
  const subtasks = new Map();
  function observeSubtask(thread) {
    subtasks.set(thread.id, {parentId:thread.parentThreadId, cwd:thread.cwd});
  }

  function byThread(id) {
    if (!subtasks.has(id)) return owners.get(id) ?? "";
    const seen = new Set();
    while (subtasks.has(id) && !seen.has(id) && !owners.has(id)) {
      seen.add(id);
      id = subtasks.get(id).parentId;
    }
    return owners.get(id) ?? "";
  }

  function eventSpace(id) {
    const owner = byThread(id);
    if (owner && subtasks.has(id)) {
      const space = spaces.get(owner);
      if (!space || subtasks.get(id).cwd !== space.path) return null;
    }
    return owner;
  }

  function assertThread(space, threadId, allowTask = false) {
    if (allowTask && space && subtasks.get(threadId)?.cwd === space.path && byThread(threadId) === space.id) return;
    if (space ? !space.library.owns(threadId) : byThread(threadId)) throw new Error("当前工作区找不到这条对话");
  }

  function rpc(space, method, params) {
    if (space) return teamRpc(space, method, params);
    if (params.threadId) assertThread(null, params.threadId);
    return checkInputs(space, method, params);
  }

  function teamRpc(space, method, params) {
    const {threadId, cwd} = params;
    if (subtasks.has(threadId)) {
      assertThread(space, threadId, true);
      if (method === "thread/read") return {threadId, includeTurns:params.includeTurns === true};
      if (["thread/turns/list","host/thread/live","host/thread/seen"].includes(method)) return params;
      throw new Error("团队子任务仅支持查看");
    }
    if (method === "account/logout") throw new Error("团队成员不能管理账号登录");
    if (method === "model/list") return {};
    if (["account/rateLimits/read","host/library"].includes(method)) return params;
    if (method === "thread/list") {
      const {cursor, archived, limit, sortKey, sortDirection} = params;
      return {cursor, archived, limit, sortKey, sortDirection, cwd:space.path};
    }
    if (method === "thread/start") {
      const {model, threadPermission, planMode, sessionStartSource, groupId} = params;
      if (groupId && !groups().some(row => row.id === groupId)) throw new Error("文件夹已移除");
      return {cwd:checkPath(space, cwd), model, threadPermission, planMode, sessionStartSource};
    }
    if (method === "host/skills" || method === "permissionProfile/list") return {...params, cwd:checkPath(space, cwd)};
    assertThread(space, threadId);
    if (method === "thread/resume") return {threadId, excludeTurns:true, cwd:space.path};
    if (method === "thread/read") return {threadId, includeTurns:params.includeTurns === true};
    if (method === "thread/delete") return {threadId};
    return checkInputs(space, method, params);
  }

  function checkInputs(space, method, params) {
    if (method === "turn/start" || method === "turn/steer") return checkedTurn(space, params);
    if (method === "host/queue" && params.turn) {
      return {...params, turn:checkedTurn(space, params.turn)};
    }
    return params;
  }

  configure(settings);
  return {configure, listing, clientConfig, byThread, eventSpace, assertThread, rpc, uploadFor, observeSubtask,
    subtask:id => subtasks.get(id),
    refreshTemplates:refreshLibraries,
    get(id) {
      const space = spaces.get(id);
      return space && workspaceAvailable(space) ? space : null;
    },
    active:space => spaces.get(space.id) === space,
    visible:(space, thread) => !thread.ephemeral && !isNativeSideChat(thread) && !thread.parentThreadId && (space
      ? thread.cwd === space.path && space.library.owns(thread.id)
      : !byThread(thread.id))
  };
}
