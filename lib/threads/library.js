import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBridgeError } from "../../public/shared/bridge-errors.js";
import { validateGroupName } from "../team/groups.js";
import { checkPermissionMode, checkPermissionSelection } from "./permissions.js";

const defaultPermission = Object.freeze({mode:"default", revision:0});
const defaults = [
  {id:"review", title:"检查改动", command:"check", text:"检查当前项目的改动，按影响从大到小列出问题和建议。先不要改文件。"},
  {id:"summary", title:"整理进度", command:"summary", text:"简短整理已完成的工作、未解决的问题和下一步建议。"},
];

export function readOptional(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function writePrivate(file, value) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(value), {mode:0o600, flag:"wx"});
  renameSync(tmp, file);
}

export function checkForOldTemplates(dataDir) {
  if (readOptional(join(dataDir, "webui-library.json"))?.templates !== undefined) {
    throw new Error("发现旧版任务模板，请先将 webui-library.json 中的 templates 迁移到 templates.json");
  }
}

export function createTemplateStore(dataDir) {
  const file = join(dataDir, "templates.json");
  const listeners = new Set();
  let rows = readOptional(file);
  if (rows === undefined) {
    checkForOldTemplates(dataDir);
    rows = defaults;
  }
  if (!Array.isArray(rows)) throw new Error("无法读取共用任务模板");
  return {
    list:() => rows,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    replace(next) {
      mkdirSync(dataDir, {recursive:true, mode:0o700});
      writePrivate(file, next);
      rows = next;
      for (const notify of listeners) notify();
    },
  };
}

export function createLibrary({ dataDir, request, workspace, broadcast, team = false, getSharedTemplates, templates:templateStore }) {
  const file = join(dataDir, "webui-library.json");
  let data = readOptional(file);
  if (data === undefined) data = {pins:[], branches:[]};
  const owners = team && team.owners;
  function checkOwner(id) {
    if (owners && owners.has(id) && owners.get(id) !== team.id) {
      throw new Error("多个团队工作区登记了同一会话，已暂停该入口");
    }
  }
  // byThread 的键始终属于本工作区，值引用团队目录。失效的文件夹只清空值。
  let pendingImport;
  if (team) {
    if (data.byThread !== undefined && (!data.byThread || typeof data.byThread !== "object" || Array.isArray(data.byThread))) {
      throw new Error("团队会话归属索引无效");
    }
    data.byThread ??= {};
    if (team.checkMigration && ((data.groups !== undefined && (!Array.isArray(data.groups) || data.groups.length)) ||
        Object.values(data.byThread).some(Boolean))) {
      throw new Error("缺少团队共用文件夹，请先运行 npm run team-groups -- plan 核对迁移或恢复团队目录");
    }
    const valid = new Set(team.groups().map(group => group.id));
    for (const [id, folder] of Object.entries(data.byThread)) {
      checkOwner(id);
      const shared = data.groups === undefined ? folder : team.legacyIds?.[folder];
      data.byThread[id] = valid.has(shared) ? shared : "";
      owners.set(id, team.id);
    }
    // 迁移只写共用目录。旧索引在下次正常保存时才换成新编号，不再写入各自的文件夹列表。
    delete data.groups;
    const batch = readOptional(join(dataDir, "webui-import.json"));
    if (batch?.id && batch.id !== data.appliedImport) {
      pendingImport = batch;
      // 未开放的工作区也要登记归属，不能把其中的对话暴露给个人入口。
      if (!Array.isArray(batch.threads)) throw new Error("团队导入记录无效");
      for (const entry of batch.threads) {
        const threadId = entry?.threadId;
        if (typeof threadId !== "string" || !threadId) throw new Error("团队导入会话编号无效");
        checkOwner(threadId);
        owners.set(threadId, team.id);
      }
    }
  }

  function applyImport() {
    if (!pendingImport) return;
    const groups = team.groups();
    const byName = new Map(groups.map(group => [group.name, group]));
    const assignments = new Map(Object.entries(data.byThread));
    for (const {threadId, groupName} of pendingImport.threads) {
      if (assignments.has(threadId)) continue;
      if (groupName && !byName.has(groupName)) {
        validateGroupName(groupName);
        byName.set(groupName, {id:randomUUID(), name:groupName});
      }
      assignments.set(threadId, byName.get(groupName)?.id || "");
    }
    const saveLocal = () => persist({byThread:Object.fromEntries(assignments), appliedImport:pendingImport.id});
    if (byName.size === groups.length) saveLocal();
    else team.replaceGroups([...byName.values()], {saveLocal});
    pendingImport = null;
  }

  // 删除目录只需一次落盘。各区在内存中取消分组，重启后由上面的有效编号检查得到相同结果。
  function dropGroup(id) {
    if (!Object.values(data.byThread).includes(id)) return;
    const byThread = {...data.byThread};
    for (const key of Object.keys(byThread)) if (byThread[key] === id) byThread[key] = "";
    data.byThread = byThread;
  }

  function snapshot({includeModels = false} = {}) {
    const {appliedImport, threadModels, threadPermissions, workspaceVisibility, ...library} = data;
    if (team) {
      library.groups = team.groups();
      if (includeModels) library.groupAliases = team.groupAliases();
    } else library.workspaceVisibility = workspaceVisibility ?? {};
    if (includeModels) {
      library.threadModels = threadModels ?? {};
      library.threadPermissions = threadPermissions ?? {};
    }
    return { type: "host/library", ...library, templates:getSharedTemplates() };
  }

  function persist(change) {
    const next = { ...data, ...change };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writePrivate(file, next);
    data = next;
  }

  // New threads, forks and permanent removals are the only membership changes.
  // Publish the reverse index only after the atomic disk write succeeds.
  function save(change, member) {
    if (member) checkOwner(member);
    persist(change);
    if (owners && member) {
      if (owns(member)) owners.set(member, team.id);
      else owners.delete(member);
    }
    const result = snapshot();
    broadcast(result);
    return result;
  }

  function owns(threadId) {
    return typeof threadId === "string" && Object.hasOwn(data.byThread || {}, threadId);
  }

  // 团队归属、分支关系和初始权限一起落盘，避免新会话先短暂出现在别的入口。
  function register(threadId, groupId, mode = "default", change = {}) {
    if (typeof threadId !== "string" || !/^[\w-][\w.-]{0,127}$/.test(threadId)) throw new Error("无效会话");
    checkPermissionMode(mode, team);
    if (team) {
      const group = team.groups().find(row => row.id === groupId);
      change.byThread = {...data.byThread, [threadId]:group?.id || ""};
    }
    const preference = mode === "default" ? defaultPermission : {mode, revision:1};
    if (preference.revision) change.threadPermissions = {...data.threadPermissions, [threadId]:preference};
    if (team || change.branches) save(change, threadId);
    else if (change.threadPermissions) persist(change);
    if (change.threadPermissions) broadcast({type:"host/threadPermission", threadId, preference});
    return preference;
  }

  function threadPermission(threadId) {
    if (typeof threadId !== "string" || !/^[\w-][\w.-]{0,127}$/.test(threadId)) throw new Error("无效会话");
    if (team && !owns(threadId)) throw new Error("当前工作区找不到这条对话");
    return Object.hasOwn(data.threadPermissions ?? {}, threadId) ? data.threadPermissions[threadId] : defaultPermission;
  }

  function checkTurnPermission(threadId, expected, changing = false) {
    const current = threadPermission(threadId);
    checkPermissionSelection(expected, team);
    if (current.revision !== expected.revision || (!changing && current.mode !== expected.mode)) {
      throw createBridgeError("这条会话的权限已变更，请核对后重试", "thread_permission_changed");
    }
    return current;
  }

  function setThreadPermission(threadId, params) {
    const current = checkTurnPermission(threadId, params, true);
    if (current.mode === params.mode) return current;
    const preference = {mode:params.mode, revision:current.revision + 1};
    // 切回请求审批也必须保留版本，否则打开旧页面的设备能用第 0 版重新提权。
    persist({threadPermissions:{...data.threadPermissions, [threadId]:preference}});
    broadcast({type:"host/threadPermission", threadId, preference});
    return preference;
  }

  function setThreadModel(threadId, {model, effort}, ifMissing) {
    if (typeof threadId !== "string" || !/^[\w-][\w.-]{0,127}$/.test(threadId)) throw new Error("无效会话");
    if (team && !owns(threadId)) throw new Error("当前工作区找不到这条对话");
    const models = data.threadModels ?? {};
    const previous = Object.hasOwn(models, threadId) ? models[threadId] : null;
    if (previous && ifMissing) return previous;
    if (typeof model !== "string" || !model.trim() || model.length > 512 || /[\x00-\x1f]/.test(model) ||
        typeof effort !== "string" || !/^[\w-]{1,64}$/.test(effort)) throw new Error("模型或思考强度无效");
    if (previous?.model === model && previous.effortByModel[model] === effort) return previous;
    const preference = {model, effortByModel:{...previous?.effortByModel, [model]:effort},
      revision:(previous?.revision || 0) + 1};
    persist({threadModels:{...models, [threadId]:preference}});
    // 重连时随会话库下发完整设置，日常只推送这一条，避免刷新整个侧栏。
    broadcast({type:"host/threadModel", threadId, preference});
    return preference;
  }

  // 只在提交时校对。排队中的消息和正在执行的任务保留原来的选择。
  function checkTurnModel(threadId, turn) {
    if (!turn?.model || !turn.effort) return;
    const saved = setThreadModel(threadId, turn, true);
    if (saved.model !== turn.model || saved.effortByModel[saved.model] !== turn.effort) {
      throw new Error("这条会话的模型或思考强度已变更，请确认后重新发送");
    }
  }

  function changeGroup({action, id, name, threadId, targetId, after, scope}) {
    if (!team.active()) throw new Error("该工作区已不可用，请重新选择");
    const groups = team.groups().slice();
    const group = action === "group/create" ? null : groups.find(row => row.id === id);
    if (action !== "group/create" && !(action === "group/move" && id === "") && !group) {
      throw new Error("文件夹已不存在");
    }
    if (action === "group/move" || threadId !== undefined) {
      if (!owns(threadId)) throw new Error("当前工作区找不到这条对话");
    }
    if (action === "group/move") {
      save({byThread:{...data.byThread, [threadId]:id}});
      return {id};
    }
    if (action === "group/create" || action === "group/rename") {
      name = typeof name === "string" ? name.trim() : "";
      validateGroupName(name);
      if (groups.some(row => row !== group && row.name === name)) throw new Error("这个名称已被使用");
      if (group) groups[groups.indexOf(group)] = {id, name};
      else {
        id = randomUUID();
        groups.push({id, name});
      }
    } else if (action === "group/delete") {
      if (scope !== "team") throw new Error("删除会影响所有团队工作空间，请刷新页面后重新确认");
      team.replaceGroups(groups.filter(row => row !== group), {removed:id});
      return {id};
    } else if (action === "group/reorder") {
      const target = groups.find(row => row.id === targetId);
      if (!target || target === group) throw new Error("文件夹位置已变化");
      groups.splice(groups.indexOf(group), 1);
      groups.splice(groups.indexOf(target) + (after ? 1 : 0), 0, group);
    } else throw new Error("未知的文件夹操作");
    const saveLocal = action === "group/create" && threadId ?
      () => persist({byThread:{...data.byThread, [threadId]:id}}) : undefined;
    team.replaceGroups(groups, {saveLocal});
    return {id};
  }

  function changeWorkspaceVisibility({action, key, label, entries}) {
    if (team) throw new Error("只有管理员可以修改侧栏工作区");
    const importing = action === "workspace/import";
    const changes = importing ? entries : [[key, label]];
    if (!Array.isArray(changes)) throw new Error("无效的工作区列表");
    const next = {...data.workspaceVisibility};
    let changed = false;
    for (const row of changes) {
      if (!Array.isArray(row) || row.length !== 2) throw new Error("无效的工作区记录");
      const [id, name] = row;
      if (typeof id !== "string" || !/^(\/|project:.+)/.test(id) || id.length > 4096 || id.includes("\0") ||
          ((importing || name !== null) && (typeof name !== "string" || !name || name.length > 4096))) {
        throw new Error("无效的工作区记录");
      }
      // 恢复后保留 null，防止晚登录的浏览器用旧移除记录再次隐藏该工作区。
      if ((importing && Object.hasOwn(next, id)) || next[id] === name) continue;
      next[id] = name;
      changed = true;
    }
    return changed ? save({workspaceVisibility:next}) : snapshot();
  }

  function update(params) {
    const {action, threadId, id} = params;
    if (action === "model") return setThreadModel(threadId, params, params.ifMissing === true);
    if (action === "permission/read") return threadPermission(threadId);
    if (action === "permission") return setThreadPermission(threadId, params);
    if (action === "workspace/visibility" || action === "workspace/import") return changeWorkspaceVisibility(params);
    if (team && typeof action === "string" && action.startsWith("group/")) return changeGroup(params);
    if (action === "pin" || action === "unpin") {
      if (team && !owns(threadId)) throw new Error("当前工作区找不到这条对话");
      if (!/^[\w-]{1,128}$/.test(threadId || "")) throw new Error("无效会话");
      const pins = data.pins.filter(value => value !== threadId);
      if (action === "pin") pins.unshift(threadId);
      if (pins.length > 50) throw new Error("最多可置顶 50 个会话");
      return save({ pins });
    }
    if (!["save", "remove"].includes(action)) throw new Error("未知操作");
    if (team) throw new Error("只有管理员可以管理任务模板");
    const templates = getSharedTemplates().slice();
    const index = templates.findIndex(row => row.id === id);
    if (id && index < 0) throw new Error("模板已不存在，请刷新");
    if (action === "remove") {
      if (index < 0) throw new Error("请选择模板");
      templates.splice(index, 1);
    } else {
      const title = String(params.title || "").trim();
      const text = String(params.text || "").trim();
      const command = String(params.command || "").trim().replace(/^\//, "").toLowerCase();
      if (!title || !text || title.length > 60 || text.length > 16000) throw new Error("请输入标题和内容，最多 60 和 16000 字");
      if (command) {
        if (!/^[\p{L}\d_-]{1,32}$/u.test(command)) throw new Error("命令只能使用文字、数字、下划线和短横线");
        if (["plan","model","project","reasoning","compact","skills","side"].includes(command)
          || templates.some(item => item.command === command && item.id !== id)) throw new Error("命令名已被占用");
      }
      templates[index < 0 ? templates.length : index] = { id:id || randomUUID(), title, text, command };
    }
    templateStore.replace(templates);
    return snapshot();
  }

  async function addPinned(threads) {
    const missing = data.pins.filter(id => !threads.some(thread => thread.id === id));
    for (const threadId of missing) {
      try {
        const {thread} = await request("thread/read", {threadId, includeTurns:false});
        if (thread) threads.push(thread);
      } catch { /* A pinned conversation may have been removed outside WebUI. */ }
    }
  }

  async function fork({ threadId, turnId, kind, model, threadPermission:expected }) {
    if (!["edit", "retry", "branch"].includes(kind)) throw new Error("无效分支操作");
    checkTurnPermission(threadId, expected);
    const { thread: source } = await request("thread/read", { threadId, includeTurns: true });
    if (source.status?.type === "active" || source.turns.some(turn => turn.status === "inProgress")) {
      throw new Error("请等待当前任务结束再建立分支");
    }
    const index = source.turns.findIndex(turn => turn.id === turnId);
    if (index < 0) throw new Error("找不到所选历史消息，请重新打开会话");
    const count = kind === "branch" ? index + 1 : index;
    const params = { cwd: workspace(source.cwd), model, sandbox:"read-only", approvalPolicy:"never" };
    const selected = checkTurnPermission(threadId, expected);
    // lastTurnId is inclusive. Never truncate or roll back the source.
    const result = count === 0
      ? await request("thread/start", params)
      : await request("thread/fork", {...params, threadId, lastTurnId:source.turns[count - 1].id});
    const child = result.thread;
    if (typeof child?.id !== "string" || !child.id || child.id === threadId || (child.turns?.length ?? 0) !== count) {
      throw new Error("未能按所选位置建立分支，已停止，原会话未修改");
    }
    const relation = {id:child.id, parent:threadId, turnId, kind};
    const change = {branches:[...data.branches, relation]};
    // 原生分支已创建，必须先登记归属。等待期间源权限有变时，不能继承先前的授权或继续自动重试。
    const changed = (team && !owns(threadId)) || threadPermission(threadId) !== selected;
    const permission = register(child.id, data.byThread?.[threadId], changed ? "default" : selected.mode, change);
    if (changed) throw createBridgeError("分支已创建，源会话权限有变，分支已改用请求审批，未自动发送", "thread_permission_changed");
    return {thread:child, threadPermission:permission};
  }

  function forget(threadId) {
    const pins = data.pins.filter(id => id !== threadId);
    const branches = data.branches.filter(row => row.id !== threadId && row.parent !== threadId);
    const change = {};
    if (Object.hasOwn(data.threadModels ?? {}, threadId)) {
      change.threadModels = {...data.threadModels};
      delete change.threadModels[threadId];
    }
    if (Object.hasOwn(data.threadPermissions ?? {}, threadId)) {
      change.threadPermissions = {...data.threadPermissions};
      delete change.threadPermissions[threadId];
    }
    if (owns(threadId)) {
      change.byThread = {...data.byThread};
      delete change.byThread[threadId];
    }
    if (change.threadModels || change.threadPermissions || change.byThread || pins.length !== data.pins.length || branches.length !== data.branches.length) {
      save({pins, branches, ...change}, threadId);
      if (change.threadModels) broadcast({type:"host/threadModel", threadId, preference:null});
      if (change.threadPermissions) broadcast({type:"host/threadPermission", threadId, preference:null});
    }
  }

  return { update, snapshot, addPinned, fork, forget, owns, register, checkTurnModel, threadPermission, checkTurnPermission,
    applyImport, dropGroup };
}
