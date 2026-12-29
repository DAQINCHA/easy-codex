// 停止写入后预览、合并团队文件夹。保留所有原始工作区文件和浏览器偏好对应的旧编号。
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { checkDataDirectory, nativeSessionRoots, setting } from "../lib/config.js";
import { backupTeamSettings } from "../lib/team/access.js";
import { readTeamGroups, teamDataFile, validGroupId, validateGroupName, writeTeamGroups } from "../lib/team/groups.js";
import { inside } from "../lib/workspace/folder-service.js";

function preview(dataDir) {
  if (!teamDataFile(dataDir, "team-access.json").exists) throw new Error("未找到团队设置，请核对 EASY_CODEX_DATA_DIR");
  const {workspaces, defaultId} = backupTeamSettings(dataDir);
  const hash = createHash("sha256").update(JSON.stringify([dataDir, workspaces, defaultId]));
  function read(id, name) {
    const {file, exists} = teamDataFile(dataDir, "team", "workspaces", id, name);
    if (!exists) return {};
    const source = readFileSync(file, "utf8");
    hash.update(id).update(name).update(source);
    const value = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("团队工作区数据格式无效");
    return value;
  }

  const byName = new Map(), byId = new Map(), legacyIds = {};
  const owners = new Set(), imported = new Set();
  const ordered = workspaces.toSorted((a,b) => Number(b.id === defaultId) - Number(a.id === defaultId));
  for (const {id} of ordered) {
    const {groups = [], byThread = {}, appliedImport} = read(id, "webui-library.json");
    if (!Array.isArray(groups) || !byThread || typeof byThread !== "object" || Array.isArray(byThread)) {
      throw new Error("团队工作区的文件夹或会话归属索引无效");
    }
    const aliases = legacyIds[id] = {};
    for (const row of groups) {
      if (!validGroupId(row?.id) || Object.hasOwn(aliases, row.id)) throw new Error("工作区文件夹编号无效或重复");
      validateGroupName(row.name);
      aliases[row.id] = row.name;
      if (!byName.has(row.name)) byName.set(row.name, []);
      byName.get(row.name).push(row.id);
      byId.set(row.id, byId.has(row.id) && byId.get(row.id) !== row.name ? null : row.name);
    }
    const owned = new Set();
    function include(threadId) {
      if (typeof threadId !== "string" || !threadId || owners.has(threadId)) throw new Error("团队会话归属无效或重复");
      owners.add(threadId);
      owned.add(threadId);
    }
    for (const [threadId, groupId] of Object.entries(byThread)) {
      if (groupId !== "" && (!validGroupId(groupId) || !Object.hasOwn(aliases, groupId))) {
        throw new Error("有对话指向不存在的旧文件夹，请先核对工作区索引");
      }
      include(threadId);
    }
    // 预览计入尚未应用的离线导入。会话的登记仍由启动时的导入流程负责。
    const batch = read(id, "webui-import.json");
    if (!batch.id || batch.id === appliedImport) continue;
    if (!Array.isArray(batch.threads)) throw new Error("团队导入记录无效");
    for (const entry of batch.threads) {
      if (owned.has(entry?.threadId)) continue;
      include(entry?.threadId);
      if (!entry.groupName) continue;
      validateGroupName(entry.groupName);
      imported.add(entry.groupName);
    }
  }

  // 同一旧编号对应多个名字时，任何一个名字都不能沿用它，否则下次启动可能把新记录误当作旧记录。
  for (const name of imported) if (!byName.has(name)) byName.set(name, []);
  let next = 0;
  const groups = [], shared = new Map();
  for (const [name, candidates] of byName) {
    let id = candidates.find(oldId => byId.get(oldId) === name);
    if (!id) {
      do { id = "shared-" + ++next; } while (byId.has(id));
    }
    groups.push({id, name});
    shared.set(name, id);
  }
  for (const aliases of Object.values(legacyIds)) {
    for (const [oldId, name] of Object.entries(aliases)) aliases[oldId] = shared.get(name);
  }
  const catalog = {version:1, groups, legacyIds};
  return {catalog, token:hash.update(JSON.stringify(catalog)).digest("hex")};
}

export function runTeamGroups([action, expected, ...extra], dataDir) {
  if (extra.length || !(action === "plan" && expected === undefined || action === "apply" && expected)) {
    throw new Error("用法 npm run team-groups -- plan 或 npm run team-groups -- apply <预览标识>");
  }
  dataDir ??= resolve(setting("DATA_DIR") || resolve(import.meta.dirname, "..", "data"));
  const root = realpathSync(dataDir);
  if (root.split(sep).includes("public") || nativeSessionRoots().some(path => inside(root, path))) {
    throw new Error("请将网页数据与公开目录、原生会话库分开存放");
  }
  checkDataDirectory(dataDir);
  const existing = readTeamGroups(dataDir);
  if (existing) {
    console.log("团队共用文件夹已存在，未改动任何数据。");
    return {catalog:existing};
  }

  const {catalog, token} = preview(dataDir);
  if (action === "plan") {
    console.log(`共 ${Object.keys(catalog.legacyIds).length} 个工作区，合并后 ${catalog.groups.length} 个文件夹。预览未写入数据。`);
    for (const [index, row] of catalog.groups.entries()) console.log(index + 1, JSON.stringify(row.name));
    console.log("核对备份并暂停写入后执行 npm run team-groups -- apply " + token);
  } else {
    if (expected !== token) throw new Error("数据已变化或预览标识不符，请重新预览");
    writeTeamGroups(dataDir, catalog, {createOnly:true});
    console.log("已新建 team/groups.json。所有原工作区文件均保留。");
  }
  return {catalog, token};
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)) {
  process.umask(0o077);
  try { runTeamGroups(process.argv.slice(2)); }
  catch (error) {
    const message = error.code === "EEXIST" ? "目标已存在，未覆盖。" :
      error.code ? "文件操作失败 " + error.code : error instanceof SyntaxError ? "数据格式无效。" : error.message;
    console.error("团队文件夹合并停止。", message);
    process.exitCode = 1;
  }
}
