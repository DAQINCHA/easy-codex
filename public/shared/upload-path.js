const MAX_UPLOAD_MIB = 25;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MIB * 1024 * 1024;
export const UPLOAD_LIMIT_LABEL = `${MAX_UPLOAD_MIB} MiB`;

// undefined 表示普通路径，null 表示上传路径与当前工作区不匹配。
export function uploadReference(path, workspaceId, uploadsDir) {
  if (typeof path !== "string" || !uploadsDir) return;
  const normalized = path.replaceAll("\\", "/");
  const match = normalized.match(/^(.*?)(?:\/team\/workspaces\/([a-f0-9]{64}))?\/uploads\/(attachment-[a-z0-9]{6})\/([^/\r\n]+)$/i);
  if (!match) return;
  const [, root, space = "", folder, name] = match;
  if (space !== workspaceId || name === "." || name === ".." || /(?:^|\/)(pi|agy)$/i.test(root)) return null;
  const current = uploadsDir.replaceAll("\\", "/");
  if (!/(?:^|\/)(data|codex)$/.test(root) && normalized !== [current, folder, name].join("/")) return null;
  return [uploadsDir, folder, name].join(uploadsDir.includes("\\") ? "\\" : "/");
}
