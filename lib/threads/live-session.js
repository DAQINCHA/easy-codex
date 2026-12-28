import { closeSync, fstatSync, openSync, readSync } from "node:fs";

// Only the list is sent to clients. An update or an ID change keeps the first
// arrival's position, even when several tools finish out of order.
export class TurnItems {
  list = [];
  #positions = new Map();

  get(id) {
    return this.list[this.#positions.get(id)];
  }

  set(item, previousId = item.id) {
    const index = this.#positions.get(previousId) ?? this.list.length;
    if (previousId !== item.id) this.#positions.delete(previousId);
    this.#positions.set(item.id, index);
    this.list[index] = item;
  }
}

const MAX_LIVE_SESSIONS = 32;
const MAX_THREAD_PATHS = 256;

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => part?.text || part?.input_text || part?.output_text || "").filter(Boolean).join("\n");
}

function commandFromToolInput(input) {
  const source = String(input || "");
  if (!source.includes("tools.exec_command")) return "";
  const match = source.match(/(?:^|[,\s{])cmd\s*:\s*("(?:\\.|[^"\\])*")/);
  if (!match) return "";
  try { return JSON.parse(match[1]); }
  catch { return ""; }
}

function contentChangeDiff(change) {
  if (!change || !["add", "delete"].includes(change.type) || typeof change.content !== "string") return "";
  const lines = change.content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) return "";
  const count = lines.length;
  const added = change.type === "add";
  const header = added ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`;
  const prefix = added ? "+" : "-";
  return `${header}\n${lines.map(line => prefix + line).join("\n")}\n`;
}

function outputDetails(raw) {
  const text = contentText(raw);
  const marker = text.lastIndexOf("\nOutput:\n");
  let output = marker >= 0 ? text.slice(marker + 9) : "";
  let exitCode = null;
  const lines = output.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.output === "string") output = parsed.output;
      if (Number.isInteger(parsed.exit_code)) exitCode = parsed.exit_code;
      break;
    } catch { /* The visible output can contain non-JSON lines. */ }
  }
  const running = /Script running with (?:cell|session) ID/i.test(text);
  const failed = /Script (?:failed|error)/i.test(text) || (exitCode !== null && exitCode !== 0);
  return { output, exitCode, running, failed };
}

// Replaying many lines takes less than a clock tick. Missing IDs must be
// different within the turn and stable across both full and incremental reads.
function responseItem(payload, turn) {
  if (payload.type === "reasoning") {
    const summary = contentText(payload.summary);
    if (!summary) return null;
    const id = payload.id || `host-reasoning-${turn.id}-${turn.items.length}`;
    return {id, type:"reasoning", summary:[summary], status:"completed"};
  }
  if (payload.type !== "message" || payload.role !== "assistant") return null;
  const text = contentText(payload.content);
  const images = Array.isArray(payload.content) ? payload.content.filter(part => /^(?:output_image|image)$/i.test(part?.type)) : [];
  if (!text && !images.length) return null;
  const id = payload.id || `host-message-${turn.id}-${turn.items.length}`;
  return { id, type: "agentMessage", text, phase: payload.phase || "final_answer",
    ...(images.length ? {content:images} : {}) };
}

// 没有当前轮次时只保留时间和用量。每轮的序号和索引在 task_started 一处初始化。
function newState({lastEventAt = null, tokenUsage} = {}) {
  return {active:false, turn:null, lastEventAt, tokenUsage, commandCalls:new Map()};
}

function upsertItem(state, item) {
  if (!item.id) return;
  const current = state.itemIndex.get(item.id);
  state.itemIndex.set(current ? {...current, ...item} : item);
}

function finishActiveCommand(state, raw) {
  if (!state.turn || !state.activeCommandId) return;
  const current = state.itemIndex.get(state.activeCommandId);
  if (!current) return;
  const details = outputDetails(raw);
  state.itemIndex.set({
    ...current,
    status: details.running ? "inProgress" : details.failed ? "failed" : "completed",
    aggregatedOutput: details.output || current.aggregatedOutput || "",
    ...(details.exitCode === null ? {} : { exitCode: details.exitCode }),
  });
  if (!details.running) state.activeCommandId = null;
}

export function applyRolloutEvent(state, event) {
  if (!event || typeof event !== "object") return state;
  if (typeof event.timestamp === "string") state.lastEventAt = event.timestamp;
  const payload = event.payload || {};
  const kind = event.type === "event_msg" ? payload.type : "";
  // 压缩后旧用量失效，等待下一条完整统计。只读取本次占用，不用会话累计消耗。
  if (event.type === "compacted" || kind === "context_compacted") {
    state.tokenUsage = null;
    return state;
  }
  if (kind === "token_count") {
    const modelContextWindow = payload.info?.model_context_window;
    const totalTokens = payload.info?.last_token_usage?.total_tokens;
    if (Number.isFinite(modelContextWindow) && modelContextWindow > 0 && Number.isFinite(totalTokens) && totalTokens >= 0) {
      state.tokenUsage = {modelContextWindow, last: {totalTokens}};
    }
    return state;
  }
  if (kind === "task_started") {
    state.active = true;
    state.itemIndex = new TurnItems();
    state.commandCalls.clear();
    state.activeCommandId = null;
    state.userSequence = 0;
    state.hasCompletedUserMessages = false;
    state.lastLegacyUserMessage = null;
    state.patchSequence = 0;
    state.turn = {
      id: payload.turn_id,
      status: "inProgress",
      itemsView: "full",
      items: state.itemIndex.list,
      ...(Number.isFinite(payload.started_at) ? { startedAt: payload.started_at } : {}),
    };
    return state;
  }
  if (!state.turn) return state;
  const current = payload.turn_id === state.turn.id;
  if ((kind === "task_complete" && current) || (kind === "turn_aborted" && state.active && (!payload.turn_id || current))) {
    state.active = false;
    state.turn.status = kind === "task_complete" ? "completed" : "interrupted";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    for (const item of state.turn.items) if (item.status === "inProgress") item.status = state.turn.status;
    state.activeCommandId = null;
    return state;
  }
  const completed = kind === "item_completed" && current ? payload.item : null;
  const generation = event.type === "response_item" && payload.type === "image_generation_call" ? payload :
    completed?.type === "ImageGeneration" ? completed : null;
  if (generation) {
    const savedPath = generation.saved_path || generation.savedPath;
    upsertItem(state, {
      id:generation.id || generation.call_id, type:"imageGeneration", status:generation.status || "completed",
      ...(savedPath ? {savedPath} : {}), ...(generation.result ? {result:generation.result} : {}),
    });
    return state;
  }
  // 异步提问在已完成的消息中携带选项，普通的 response_item 没有这些字段。
  if (completed?.type === "AgentMessage" && completed.delivery === "async" && completed.questions?.length) {
    const {id, content, phase, delivery, questions} = completed;
    upsertItem(state, {id, type:"agentMessage", text:contentText(content), phase, delivery, questions});
    return state;
  }
  if (completed?.type === "UserMessage" && completed.id) {
    const { id, content } = completed;
    const item = { id, type: "userMessage", content, status: "completed" };
    const legacy = state.lastLegacyUserMessage;
    state.hasCompletedUserMessages = true;
    state.lastLegacyUserMessage = null;
    if (legacy && !state.itemIndex.get(id) && state.turn.items.at(-1)?.id === legacy.id &&
        contentText(content).trim() === legacy.text) {
      state.itemIndex.set({...item, legacyId:legacy.id}, legacy.id);
    } else {
      upsertItem(state, item);
    }
    return state;
  }
  if (kind === "user_message" && !state.hasCompletedUserMessages) {
    state.userSequence += 1;
    const text = String(payload.message || "").trim();
    // thread/read already owns the opening prompt; rollout is needed for later CLI steering messages.
    if (state.userSequence > 1 && text) {
      const id = `host-user-${state.turn.id}-${state.userSequence}`;
      upsertItem(state, {
        id,
        type: "userMessage",
        content: [{ type: "text", text }],
        status: "completed",
      });
      state.lastLegacyUserMessage = { id, text };
    }
    return state;
  }
  if (kind === "patch_apply_end") {
    if (payload.turn_id && !current) return state;
    const changes = Object.entries(payload.changes || {}).map(([path, change]) => ({
      path,
      kind: { type: change?.type || "update", move_path: change?.move_path || null },
      diff: change?.unified_diff || contentChangeDiff(change),
    }));
    if (changes.length) {
      state.patchSequence += 1;
      upsertItem(state, {
        id: `host-patch-${state.turn.id}-${state.patchSequence}`,
        type: "fileChange",
        status: payload.success === false ? "failed" : payload.status || "completed",
        changes,
        aggregatedOutput: payload.stderr || payload.stdout || "",
      });
    }
    return state;
  }
  if (event.type !== "response_item") return state;
  const message = responseItem(payload, state.turn);
  if (message) { upsertItem(state, message); return state; }
  if (payload.type === "custom_tool_call") {
    const command = commandFromToolInput(payload.input);
    if (command) {
      const id = payload.id || payload.call_id;
      upsertItem(state, { id, type: "commandExecution", command, status: "inProgress", aggregatedOutput: "" });
      if (payload.call_id) state.commandCalls.set(payload.call_id, id);
      state.activeCommandId = id;
    }
    return state;
  }
  if (payload.type === "custom_tool_call_output") {
    const commandId = state.commandCalls.get(payload.call_id);
    if (commandId) state.activeCommandId = commandId;
    finishActiveCommand(state, payload.output);
    return state;
  }
  if (payload.type === "function_call_output") finishActiveCommand(state, payload.output);
  return state;
}

function applyLines(state, lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    try { applyRolloutEvent(state, JSON.parse(line)); }
    catch { /* Ignore malformed historical records. */ }
  }
}

export function parseRollout(text) {
  const state = newState();
  applyLines(state, String(text || "").split("\n"));
  return state;
}

const FIRST_READ = 128 * 1024;
const READ_LIMIT = 8 * 1024 * 1024;

function readRange(fd, offset, length) {
  const bytes = Buffer.allocUnsafe(length);
  for (let used = 0; used < length;) {
    const count = readSync(fd, bytes, used, length - used, offset + used);
    if (!count) throw new Error("读取期间会话文件已改变");
    used += count;
  }
  return bytes;
}

// Only decode complete records. An unfinished UTF-8 sequence stays in the raw suffix.
function replay(bytes, start, state) {
  let end;
  while ((end = bytes.indexOf(10, start)) !== -1) {
    if (end > start) {
      try { applyRolloutEvent(state, JSON.parse(bytes.toString("utf8", start, end))); }
      catch { /* Ignore malformed historical records. */ }
    }
    start = end + 1;
  }
  // A small suffix must not keep the entire read window alive.
  return Buffer.from(bytes.subarray(start));
}

function readTail(fd, size) {
  let offset = size, bytes = Buffer.alloc(0);
  // Double the window, reading each byte at most once, even across a split record.
  while (true) {
    const length = Math.min(offset, bytes.length || FIRST_READ, READ_LIMIT - bytes.length);
    offset -= length;
    const prefix = readRange(fd, offset, length);
    bytes = bytes.length ? Buffer.concat([prefix, bytes]) : prefix;
    const start = offset ? bytes.indexOf(10) + 1 : 0;
    // Raw matches only save work. The parsed events must establish all three fields.
    const candidate = start && bytes.includes('"task_started"', start) &&
      (bytes.includes('"token_count"', start) || bytes.includes('"context_compacted"', start) ||
        bytes.includes('"compacted"', start));
    if (!offset || candidate) {
      const state = newState();
      const remainder = replay(bytes, start, state);
      if (!offset || (state.turn?.id && state.lastEventAt !== null && state.tokenUsage !== undefined)) {
        return {state, remainder};
      }
    }
    if (bytes.length === READ_LIMIT) return {unavailable:true};
  }
}

export class LiveSessionStore {
  #entries = new Map();
  #paths = new Map();

  rememberThread(thread) {
    if (typeof thread?.id !== "string" || typeof thread.path !== "string") return;
    remember(this.#paths, thread.id, thread.path, MAX_THREAD_PATHS);
  }

  pathFor(threadId) {
    const path = this.#paths.get(threadId);
    if (path) remember(this.#paths, threadId, path, MAX_THREAD_PATHS);
    return path;
  }

  forgetThread(threadId) {
    this.#entries.delete(this.#paths.get(threadId));
    this.#paths.delete(threadId);
  }

  read(path) {
    let entry = this.#entries.get(path);
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd), {size} = stat, old = entry?.stat;
      const sameFile = old && old.dev === stat.dev && old.ino === stat.ino;
      const unchanged = sameFile && size === old.size && old.mtimeMs === stat.mtimeMs && old.ctimeMs === stat.ctimeMs;
      if (!unchanged) {
        const added = sameFile ? size - old.size : 0;
        if (added > 0 && !entry.unavailable && added + entry.remainder.length <= READ_LIMIT) {
          const next = readRange(fd, old.size, added);
          const bytes = entry.remainder.length ? Buffer.concat([entry.remainder, next]) : next;
          entry.remainder = replay(bytes, 0, entry.state);
        } else {
          // Replacement, truncation, excessive growth, or an inconclusive previous tail.
          entry = readTail(fd, size);
        }
      }
      entry.stat = stat;
      remember(this.#entries, path, entry, MAX_LIVE_SESSIONS);
      if (entry.unavailable) return {unavailable:true};
      if (!entry.state.active && entry.state.turn) {
        entry.state = newState(entry.state);
      }
      const {active, lastEventAt, tokenUsage, turn} = entry.state;
      return {active, lastEventAt, tokenUsage, turn:active && turn ? structuredClone(turn) : null};
    } finally { closeSync(fd); }
  }

  clear() {
    this.#entries.clear();
    this.#paths.clear();
  }
}
