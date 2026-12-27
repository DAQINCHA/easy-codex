import { realpathSync } from "node:fs";
import { sessionRoots } from "./paths.js";

export const copyTypes = {
  templates:"共享模板", library:"会话归属和分组", import:"导入记录",
  upload:"上传附件",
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
  team:{workspaces:id => /^[a-f0-9]{64}$/.test(id) && workspace},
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
