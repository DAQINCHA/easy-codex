import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { resolveLocalFile, resolveLocalPath } from "./workspace/file-service.js";
import { inside, privatePath } from "./workspace/folder-service.js";

const LOCAL_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

// 网页可预览的格式还包括不直接发送给模型的 AVIF、BMP。
const previews = new Map([
  [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".png", "image/png"],
  [".gif", "image/gif"], [".webp", "image/webp"],
  [".avif", "image/avif"], [".bmp", "image/bmp"],
]);

export function resolveLocalImage(input, options) {
  const file = resolveLocalPath(input, "Image", LOCAL_IMAGE_MAX_BYTES, options);
  const contentType = previews.get(extname(file.path).toLowerCase());
  if (!contentType) throw new Error("Unsupported image type");
  return { ...file, contentType };
}

const videoTypes = new Map([
  [".mp4", ["video/mp4", "mov"]],
  [".m4v", ["video/mp4", "mov"]],
  [".mov", ["video/quicktime", "mov"]],
  [".webm", ["video/webm", "matroska"]],
  [".ogv", ["video/ogg", "ogg"]],
]);

export function resolveLocalVideo(input, options) {
  const file = resolveLocalFile(input, options);
  const type = videoTypes.get(extname(file.path).toLowerCase());
  if (!type || !file.size) throw new Error("Video unavailable");
  const version = mediaVersion(file);
  return { ...file, contentType:type[0], demuxer:type[1], version };
}

// Both offsets are inclusive, as in createReadStream. Players can also
// request the last N bytes to read the index of a movie.
export function videoRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !(match[1] || match[2])) return null;
  const [, from, to] = match;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

const imageFormats = new Map([
  ["image/png", "png_pipe"], ["image/jpeg", "jpeg_pipe"], ["image/bmp", "bmp_pipe"],
  ["image/webp", "webp_pipe"], ["image/avif", "mov"],
]);

export function mediaVersion(file) {
  return createHash("sha256").update(`${file.path}\0${file.size}\0${file.mtimeMs}`).digest("hex");
}

const runFile = promisify(execFile);
const posters = new Map();
const pending = new Map();
let lastPoster = Promise.resolve();

async function extractPoster(file, image) {
  // A queued file might have become a symlink. Force the expected demuxer
  // and local input so a renamed playlist cannot initiate network requests.
  if (realpathSync(file.path) !== file.path) return null;
  const { stdout } = await runFile("ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-protocol_whitelist", "file", "-f", file.demuxer, "-i", file.path,
    "-map", "0:v:0", "-frames:v", "1", "-filter_threads", "1",
    "-vf", "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-threads", "1", ...(image ? ["-c:v", "libwebp", "-quality", "85"] : ["-q:v", "5", "-c:v", "mjpeg"]),
    "-f", "image2pipe", "pipe:1",
  ], { encoding:"buffer", timeout:8000, killSignal:"SIGKILL", maxBuffer:512 * 1024, windowsHide:true });
  if (!stdout.length || (image && stdout.length >= file.size)) return null;
  posters.set(file.version, stdout);
  if (posters.size > 64) posters.delete(posters.keys().next().value);
  return stdout;
}

// One decoder at a time. A slow or missing decoder never blocks playback.
export function mediaThumbnail(file) {
  const image = file.contentType.startsWith("image/");
  if (image) {
    const demuxer = imageFormats.get(file.contentType);
    // Keep small images and animated GIFs intact.
    if (!demuxer || file.size <= 64 * 1024) return null;
    file = {...file, demuxer, version:mediaVersion(file)};
  }
  const key = file.version;
  if (posters.has(key)) return posters.get(key);
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 12) return null;
  const job = lastPoster.then(() => extractPoster(file, image)).catch(() => null)
    .finally(() => pending.delete(key));
  pending.set(key, job);
  lastPoster = job;
  return job;
}

// Only Codex events and history can associate a generated file with a thread.
// A path in Markdown or a browser request is never proof of ownership.
export function createGeneratedImages(getRoot, home) {
  const threads = new Map();

  function candidate(input) {
    if (typeof input !== "string" || input.length > 8192) return;
    const path = input.startsWith("~/") ? resolve(home, input.slice(2)) : input;
    if (isAbsolute(path) && inside(resolve(path), getRoot())) return resolve(path);
  }

  function observe(threadId, items) {
    if (!threadId || typeof threadId !== "string" || !Array.isArray(items)) return;
    const paths = threads.get(threadId) || new Set();
    threads.delete(threadId);
    threads.set(threadId, paths);
    if (threads.size > 512) threads.delete(threads.keys().next().value);
    for (const item of items) {
      if (item?.type !== "imageGeneration") continue;
      const result = item.result;
      const path = candidate(item.savedPath || item.saved_path || item.path || result?.path ||
        result?.filePath || result?.file_path || result);
      if (!path) continue;
      paths.add(path);
      if (paths.size > 512) paths.delete(paths.values().next().value);
    }
  }

  function lookup(threadId, input) {
    const path = candidate(input);
    if (!path) return null;
    const paths = threads.get(threadId);
    const root = getRoot(), child = relative(root, path), parts = child.split(sep);
    // Some older turns only contain a reference in the thread's own directory.
    const ownDirectory = parts.length === 2 && parts[0] === threadId;
    if (!paths || (!ownDirectory && !paths.has(path)) || privatePath(child) ||
        parts.some(part => part.startsWith("."))) throw new Error("Image unavailable");
    const file = resolveLocalImage(path, {allowedRoots:[root]});
    const expected = join(realpathSync(dirname(root)), basename(root), child);
    if (file.path !== expected || lstatSync(file.path).nlink !== 1) throw new Error("Image unavailable");
    return file;
  }

  return {observe, lookup, forget:threadId => threads.delete(threadId)};
}
