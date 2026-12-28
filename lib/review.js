import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { inside } from "./workspace/folder-service.js";
import { reviewVersion, turnFileChanges, unifiedDiffFromFileChanges } from "../public/shared/review-diff.js";

function runGit(cwd, args, input) {
  const result = spawnSync("git", args, {
    cwd, input: input ?? undefined, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "git " + args.join(" ") + " failed");
  return result.stdout.trim();
}

function validateReviewDiffShape(diff) {
  const modes = [...diff.matchAll(/^(?:(?:new|old|deleted) file )?mode (\d+)$/gm), ...diff.matchAll(/^index [0-9a-f]+\.\.[0-9a-f]+ (\d+)$/gm)].map(match => match[1]);
  if (modes.includes("120000")) throw new Error("Review diff may not create or modify symbolic links");
  if (modes.some(mode => mode !== "100644" && mode !== "100755")) throw new Error("Review diff contains an unsupported file mode");
  if (/^(?:rename|copy) (?:from|to) /m.test(diff)) throw new Error("Review diff renames and copies are not supported");
}

function parsedDiffPaths(cwd, diff) {
  const output = runGit(cwd, ["apply", "--numstat", "-z"], diff);
  const paths = output.split("\0").filter(Boolean).map(record => {
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (second < 0) throw new Error("Review diff has invalid path metadata");
    return record.slice(second + 1);
  });
  if (!paths.length) throw new Error("Review diff contains no file paths");
  return paths;
}

function validateReviewDiffPaths(root, paths) {
  for (const path of paths) {
    const parts = path.split(/[\\/]/);
    if (!path || path.startsWith("/") || parts.includes("..")) throw new Error("Review diff contains an unsafe path");
    const first = parts[0];
    if (first === ".git" || first.startsWith(".git") || first === "node_modules" || first === ".env" || first.startsWith(".env.")) {
      throw new Error(`Review diff targets a protected or sensitive path: ${path}`);
    }
    let current = root;
    for (const part of parts) {
      current = resolve(current, part);
      if (lstatSync(current, {throwIfNoEntry:false})?.isSymbolicLink()) {
        throw new Error(`Review diff may not modify a symbolic link: ${path}`);
      }
    }
  }
}

async function applyReviewPatch({ cwd, diff, action }, allowedRoots) {
  if (action !== "undo" && action !== "reapply") throw new Error("Unsupported review action");
  if (typeof diff !== "string" || !diff.trim()) throw new Error("Missing unified diff");
  validateReviewDiffShape(diff);
  const directory = realpathSync(resolve(cwd));
  const roots = allowedRoots.map(root => {
    try { return realpathSync(resolve(root)); } catch { return resolve(root); }
  });
  if (!roots.some(root => inside(directory, root))) throw new Error("outside allowed roots");
  let root;
  try { root = runGit(directory, ["rev-parse", "--show-toplevel"]); }
  catch { throw new Error("Directory is not inside a Git repository"); }
  const canonicalRoot = realpathSync(root);
  if (directory !== canonicalRoot) throw new Error("Review patch cwd must be the Git repository root");
  validateReviewDiffPaths(canonicalRoot, parsedDiffPaths(canonicalRoot, diff));
  const args = ["apply", "--whitespace=nowarn"];
  if (action === "undo") args.push("--reverse");
  runGit(canonicalRoot, [...args, "--check"], diff);
  runGit(canonicalRoot, args, diff);
  return { ok: true, action, root: canonicalRoot };
}

export class ReviewDiffStore {
  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  record({threadId, turnId, diff}, source = "fileChange") {
    if (!threadId || !turnId || typeof threadId !== "string" || typeof turnId !== "string" || typeof diff !== "string") return;
    const key = JSON.stringify([threadId, turnId]);
    const entry = reviewVersion(this.entries.get(key), diff, source);
    this.entries.delete(key);
    if (!entry) return;
    entry.revision ??= randomUUID();
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    const saved = {revision:entry.revision, action:entry.action};
    if (entry.source === "native" && source !== "native") saved.nativeDiff = entry.diff;
    return saved;
  }

  async apply({threadId, turnId, action, revision}, authorizeWorkspace, patch) {
    const key = JSON.stringify([threadId, turnId]);
    const entry = this.entries.get(key);
    if (!entry) throw new Error("Review diff is unavailable or expired");
    // A tab opened before revision support still sends only the three original fields.
    if (revision !== undefined && revision !== entry.revision) throw new Error("改动已更新，请重新审阅");
    if (entry.busy) throw new Error("Review operation is already in progress");
    if (entry.action !== action) throw new Error("该操作已不可用，请刷新后重试");
    entry.busy = true;
    try {
      const {cwd, roots} = await authorizeWorkspace(threadId);
      // A new version, disconnect or eviction invalidates this particular lock.
      if (this.entries.get(key) !== entry) throw new Error("改动已更新，请重新审阅");
      const result = await patch({cwd, diff:entry.diff, action}, roots);
      entry.action = action === "undo" ? "reapply" : "undo";
      return result;
    } finally {
      entry.busy = false;
    }
  }

  clear() {
    this.entries.clear();
  }
}

export function parseReviewPatchRequest(value) {
  if (!value || typeof value !== "object") throw new Error("Missing review patch parameters");
  if (Object.hasOwn(value, "cwd") || Object.hasOwn(value, "diff")) {
    throw new Error("Client-supplied cwd and diff are not allowed");
  }
  const { threadId, turnId, action, revision } = value;
  if (typeof threadId !== "string" || !threadId || threadId.length > 256 || typeof turnId !== "string" || !turnId || turnId.length > 256) {
    throw new Error("Missing review patch parameters");
  }
  if (action !== "undo" && action !== "reapply") throw new Error("Unsupported review action");
  return {threadId, turnId, action, revision};
}

// 网页带回看到的版本号，实际补丁只取自原生事件和历史记录。
export function createReview() {
  const diffs = new ReviewDiffStore();

  function record(threadId, turnId, changes, fullTurn = false) {
    const diff = unifiedDiffFromFileChanges(Array.isArray(changes) ? changes : []);
    if (!diff) return;
    const saved = diffs.record({threadId, turnId, diff});
    // 仅在读回整轮时补齐原生差异，避免每个局部更新都重发整份补丁。
    if (fullTurn || !saved?.nativeDiff) return saved;
  }

  function observeEvent(method, params) {
    if (!params) return;
    const {threadId, turnId, item} = params;
    if (method === "turn/diff/updated") params.reviewState = diffs.record(params, "native");
    if (method === "item/fileChange/patchUpdated") params.reviewState = record(threadId, turnId, params.changes);
    if (method === "item/completed" && item?.type === "fileChange") item.reviewState = record(threadId, turnId, item.changes);
    if (method === "turn/completed") observeTurn(threadId, params.turn);
  }

  function observeTurn(threadId, turn) {
    const changes = turnFileChanges(turn?.items);
    if (changes.length) turn.reviewState = record(threadId, turn.id, changes, true);
  }

  const apply = (payload, authorize) => diffs.apply(payload, authorize, applyReviewPatch);
  return {parse:parseReviewPatchRequest, apply, observeEvent, observeTurn, clear:() => diffs.clear()};
}
