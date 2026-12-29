import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function validateGroupName(name) {
  if (typeof name !== "string" || !name || name !== name.trim() || name.length > 40 || /[\r\n]/.test(name)) {
    throw new Error("文件夹名称需为 1 至 40 个字符");
  }
  if (["置顶","未分组","已归档"].includes(name)) throw new Error("这个名称已被使用");
}

export const validGroupId = id => typeof id === "string" && /^[\w-][\w.-]{0,127}$/.test(id) &&
  !Object.hasOwn(Object.prototype, id);

const record = value => value && typeof value === "object" && !Array.isArray(value);

function checkCatalog(catalog) {
  const invalid = () => { throw new Error("团队共用文件夹数据无效，请核对 team/groups.json"); };
  if (catalog?.version !== 1 || Object.keys(catalog).length !== 3 ||
      !Array.isArray(catalog.groups) || !record(catalog.legacyIds)) invalid();
  const ids = new Set(), names = new Set();
  for (const row of catalog.groups) {
    // 这些记录会直接发送给团队浏览器，只允许编号和名称。
    if (!validGroupId(row?.id) || Object.keys(row).length !== 2 || ids.has(row.id) || names.has(row.name)) invalid();
    validateGroupName(row.name);
    ids.add(row.id);
    names.add(row.name);
  }
  for (const [workspaceId, aliases] of Object.entries(catalog.legacyIds)) {
    if (!/^[a-f0-9]{64}$/.test(workspaceId) || !record(aliases)) invalid();
    for (const [oldId, id] of Object.entries(aliases)) {
      // 已删除的文件夹可以留下旧映射，但旧编号不能同时指向另一个仍在使用的文件夹。
      if (!validGroupId(oldId) || !validGroupId(id) || (oldId !== id && ids.has(oldId))) invalid();
    }
  }
}

// 只用于已知文件名和经过校验的工作区编号。目录逐级检查，缺少的文件与链接分开处理。
export function teamDataFile(dataDir, ...parts) {
  const name = parts.pop();
  let dir = dataDir;
  for (const part of ["", ...parts]) {
    dir = join(dir, part);
    const info = lstatSync(dir, {throwIfNoEntry:false});
    if (info && !info.isDirectory()) throw new Error("团队数据目录无效或存在链接");
  }
  const file = join(dir, name);
  const info = lstatSync(file, {throwIfNoEntry:false});
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("团队数据文件无效或存在链接");
  return {file, exists:!!info};
}

export function readTeamGroups(dataDir) {
  const {file, exists} = teamDataFile(dataDir, "team", "groups.json");
  if (!exists) return;
  let catalog;
  try { catalog = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("无法读取团队共用文件夹，请核对 team/groups.json"); }
  checkCatalog(catalog);
  return catalog;
}

export function writeTeamGroups(dataDir, catalog, {createOnly = false} = {}) {
  checkCatalog(catalog);
  const {file} = teamDataFile(dataDir, "team", "groups.json");
  mkdirSync(dirname(file), {recursive:true, mode:0o700});
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, JSON.stringify(catalog), {mode:0o600, flag:"wx", flush:true});
  try {
    // 迁移时只发布完整的新文件，若目标在预览之后被创建，绝不覆盖。
    if (createOnly) linkSync(temporary, file);
    else renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  if (createOnly) unlinkSync(temporary);
}
