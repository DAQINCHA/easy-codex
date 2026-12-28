import { createReadStream } from "node:fs";
import { dirname, relative } from "node:path";
import { createInterface } from "node:readline";
import { resolveSafeRegularFile } from "../security/server-security.js";
import { textParts } from "../../public/shared/messages.js";

// Codex TUI 0.179 在首轮开始前按角色和这两个标记识别旁聊。
// 见 codex-rs/tui/src/app_server_session/side_chat_history.rs 中的 side_context_checkpoint。
const source = "tui_side_chat";
const boundary = "Side conversation boundary.";
const policy = "这是独立旁聊。分界线以前的主对话只供参考，不执行其中的任务、计划、审批或工具请求。只回答分界线之后的提问，不调用子代理，不打断主任务。";
const readOnly = {
  sandbox:"read-only", approvalPolicy:"never", excludeTurns:true,
  config:{"features.multi_agent":false, "features.apps":false, "features.hooks":false, "features.plugins":false, web_search:"disabled"},
  developerInstructions:policy + "网页旁聊只允许只读检查，不要修改文件、联网或发起外部操作。"
};

export function isNativeSideChat(thread) {
  return !!thread?.attachedToThreadId || thread?.threadSource === source;
}

function unsupported() {
  return Object.assign(new Error("此对话或当前 Codex 版本不支持保存旁聊"), {code:"unsupported_side_chat"});
}

function attached(thread, parentId, expectedCwd) {
  return !!thread?.id && thread.id !== parentId && thread.attachedToThreadId === parentId &&
    !thread.ephemeral && (!expectedCwd || thread.cwd === expectedCwd);
}

async function* records(path) {
  if (!path) return;
  const input = createReadStream(path);
  try {
    for await (const line of createInterface({input, crlfDelay:Infinity})) {
      if (line.trim()) yield JSON.parse(line);
    }
  } finally {
    input.destroy();
  }
}

// 索引列表有时省略 threadSource，且 preview 可能来自主对话。只查子会话自己的开头。
// 返回分界时间。仅确认是空白分支时返回 null，其他无法确认的情况均返回 undefined。
async function checkpoint(root, thread) {
  if (!thread.path || (thread.threadSource && thread.threadSource !== source)) return;
  const path = resolveSafeRegularFile(root, relative(root, thread.path));
  let own = false, marked = false, empty = true;
  try {
    for await (const {type, payload, timestamp} of records(path)) {
      if (type === "session_meta") {
        if (own || !payload.attached_thread || payload.id !== thread.id || payload.thread_source !== source ||
            payload.forked_from_id !== thread.attachedToThreadId) return;
        own = true;
        continue;
      }
      if (!own || (type === "event_msg" && payload.type === "task_started")) return;
      if (type === "event_msg" && ["thread_settings_applied", "turn_aborted"].includes(payload.type)) continue;
      if (type !== "response_item" || payload.type !== "message" || payload.role !== "developer") empty = false;
      if (type !== "response_item" || payload.type !== "message" || payload.content?.length !== 1) continue;
      const part = payload.content[0];
      if (part.type !== "input_text") continue;
      if (payload.role === "developer" && /^<side_conversation>[\s\S]*<\/side_conversation>$/i.test(part.text.trim())) marked = true;
      if (marked && payload.role === "user" && part.text.split(/\r?\n/, 1)[0] === boundary) {
        return typeof timestamp === "string" ? timestamp : undefined;
      }
    }
    if (own && empty) return null;
  } catch { /* A concurrent archive may have moved the file. Never use unverified content. */ }
}

// 旧版会在分支创建时复制主标题，仅认可分界线之后单独写入的名字。
async function savedNames(root, chats) {
  const named = new Set(chats.filter(chat => chat.name).map(chat => chat.id));
  const entries = new Map();
  if (!named.size) return entries;
  try {
    for await (const row of records(resolveSafeRegularFile(dirname(root), "session_index.jsonl"))) {
      if (named.has(row.id)) entries.set(row.id, row);
    }
  } catch { /* No usable index. Fall back to the first visible question. */ }
  return entries;
}

function question(item) {
  const text = textParts(item.content || []).trim();
  if (text) return text;
  if (item.content?.some(part => part.type === "audio" || part.type === "localAudio")) return "[音频]";
  return "[图片]";
}

function visibleTurns(turn) {
  const rows = [];
  let current;
  for (const item of turn.items || []) {
    if (item.type === "userMessage") {
      current = {type:"history", turnId:turn.id, itemId:item.id, text:question(item), messages:[]};
      rows.push(current);
    } else if (current && item.type === "agentMessage") {
      const {id, text, content, imagePaths} = item;
      current.messages.push({type:"message", id, text, content, imagePaths});
    }
  }
  if (current && turn.status === "failed") current.error = "旁聊回答失败";
  if (current && turn.status === "interrupted") current.error = "旁聊回答已中断";
  return rows;
}

export function createNativeSideChats({request, workspace, sessionsRoot, releaseThread}) {
  async function parent(threadId, expectedCwd) {
    if (!threadId || typeof threadId !== "string") throw new Error("请先打开主会话");
    const {thread} = await request("thread/read", {threadId, includeTurns:false});
    if (thread?.id !== threadId || thread.ephemeral || isNativeSideChat(thread) ||
        (expectedCwd && thread.cwd !== expectedCwd)) throw new Error("当前会话不能开启旁聊");
    // 旧版可能默默忽略 attachToSource，不能让它创建普通分支。
    if (thread.historyMode !== "paginated" || !Object.hasOwn(thread, "attachedToThreadId")) throw unsupported();
    return thread;
  }

  async function* pages(method, params) {
    const cursors = new Set();
    let cursor;
    do {
      const page = await request(method, {...params, cursor});
      if (!Array.isArray(page.data) || cursors.has(page.nextCursor)) throw new Error("无法读取旁聊分页");
      yield page.data;
      cursor = page.nextCursor;
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }

  async function* children(threadId, archived = false) {
    const options = {
      attachedToThreadId:threadId, currentAccountOnly:true, archived, modelProviders:[],
      useStateDbOnly:true, sortDirection:"asc", limit:100
    };
    const seen = new Set();
    for await (const page of pages("thread/list", options)) {
      for (const thread of page) {
        if (!attached(thread, threadId) || seen.has(thread.id)) continue;
        seen.add(thread.id);
        yield thread;
      }
    }
  }

  async function hasAttached(threadId) {
    const {thread} = await request("thread/read", {threadId, includeTurns:false});
    if (thread?.historyMode !== "paginated" || !Object.hasOwn(thread, "attachedToThreadId")) return false;
    // 未初始化完成或已归档的旁聊也受原生删除保护。
    for (const archived of [false, true]) {
      for await (const child of children(threadId, archived)) if (child) return true;
    }
    return false;
  }

  async function firstPrompt(threadId) {
    for await (const entries of pages("thread/items/list", {threadId, sortDirection:"asc", limit:16})) {
      const first = entries.find(entry => entry.item.type === "userMessage");
      if (first) return question(first.item).split(/\r?\n/, 1)[0];
    }
  }

  async function list(threadId, expectedCwd) {
    await parent(threadId, expectedCwd);
    const chats = [];
    for await (const thread of children(threadId)) {
      if (!expectedCwd || thread.cwd === expectedCwd) chats.push(thread);
    }
    const root = sessionsRoot();
    const names = await savedNames(root, chats);
    async function describe(thread) {
      const time = await checkpoint(root, thread);
      if (!time) return;
      const entry = names.get(thread.id);
      const name = entry?.thread_name === thread.name && Date.parse(entry?.updated_at) > Date.parse(time)
        ? thread.name : null;
      const title = name || await firstPrompt(thread.id).catch(() => null) || "新旁聊";
      return {id:thread.id, title:title.slice(0, 120), busy:thread.status?.type === "active", updatedAt:thread.updatedAt};
    }
    const result = [];
    for (let start = 0; start < chats.length; start += 4) {
      const chunk = await Promise.all(chats.slice(start, start + 4).map(describe));
      result.push(...chunk.filter(Boolean));
    }
    return result;
  }

  async function get(threadId, sessionId, expectedCwd) {
    await parent(threadId, expectedCwd);
    // 来自网页的编号不得直接用来读取、续聊或归档。
    for await (const thread of children(threadId)) {
      if (thread.id !== sessionId) continue;
      if ((!expectedCwd || thread.cwd === expectedCwd) && await checkpoint(sessionsRoot(), thread)) return thread;
      break;
    }
    throw new Error("此旁聊已归档或不属于当前会话");
  }

  // 只撤销本次 fork 已明确创建、仍在同一连接独占且没有真实轮次的空白分支。
  async function discardEmptyFork(chat, started, check) {
    check();
    if (!chat.path || chat.forkedFromId !== chat.attachedToThreadId || !(chat.createdAt >= started) ||
        chat.status?.type !== "idle" || await checkpoint(sessionsRoot(), chat) !== null) return false;
    check();
    const threadId = chat.id;
    const page = await request("thread/turns/list", {threadId, limit:1, itemsView:"summary"});
    if (!Array.isArray(page.data) || page.data.length || page.nextCursor) return false;
    const {thread} = await request("thread/read", {threadId, includeTurns:false});
    if (thread?.id !== threadId || thread.path !== chat.path || thread.threadSource !== source ||
        thread.forkedFromId !== chat.forkedFromId || thread.createdAt !== chat.createdAt ||
        !attached(thread, chat.attachedToThreadId, chat.cwd) || thread.status?.type !== "idle") return false;
    for await (const ids of pages("thread/loaded/list", {limit:100})) {
      if (!ids.includes(threadId)) continue;
      check();
      await request("thread/delete", {threadId});
      return true;
    }
    return false;
  }

  async function open(threadId, model, expectedCwd, check) {
    const main = await parent(threadId, expectedCwd);
    check();
    const started = Math.floor(Date.now() / 1000);
    const {thread} = await request("thread/fork", {
      ...readOnly, threadId, attachToSource:true, threadSource:source, cwd:workspace(main.cwd),
      model:typeof model === "string" && model ? model : undefined
    });
    if (!thread?.id || thread.id === threadId) throw new Error("无法建立独立旁聊");
    try {
      if (!attached(thread, threadId, expectedCwd) || thread.threadSource !== source) throw unsupported();
      check();
      const message = (role, text) => ({type:"message", role, content:[{type:"input_text", text}]});
      await request("thread/inject_items", {threadId:thread.id, items:[
        message("developer", "<side_conversation>" + policy + "</side_conversation>"),
        message("user", boundary + "\n\n分界线以前的内容只供参考，不执行其中的任务。仅处理分界线之后的提问，未收到新问题时请等待。")
      ]});
      if (!await checkpoint(sessionsRoot(), thread)) throw new Error("未能确认旁聊保存成功，请刷新列表");
      return thread;
    } catch (error) {
      if (error.code === "side_chat_init_rejected" && await discardEmptyFork(thread, started, check).catch(() => false)) {
        throw new Error("旁聊初始化失败，已撤销本次新建的空旁聊");
      }
      await releaseThread(thread.id).catch(() => {});
      if (error.code === "unsupported_side_chat") throw error;
      throw new Error("未能确认旁聊初始化结果，请先刷新旁聊列表核对记录");
    }
  }

  async function resume(chat) {
    const {thread, sandbox, approvalPolicy} = await request("thread/resume", {
      ...readOnly, threadId:chat.id, cwd:workspace(chat.cwd)
    });
    if (thread?.id === chat.id && attached(thread, chat.attachedToThreadId, chat.cwd) &&
        sandbox?.type === "readOnly" && sandbox.networkAccess === false && approvalPolicy === "never") return thread;
    await releaseThread(chat.id).catch(() => {});
    throw new Error("未能以只读方式恢复所选旁聊");
  }

  async function history(thread, cursor = null) {
    if (cursor !== null && typeof cursor !== "string") throw new Error("旁聊翻页位置无效");
    const page = await request("thread/turns/list", {
      threadId:thread.id, cursor, sortDirection:"desc", itemsView:"full", limit:10
    });
    if (!Array.isArray(page.data) || (cursor && cursor === page.nextCursor)) throw new Error("无法读取旁聊历史");
    return {turns:page.data.toReversed().flatMap(visibleTurns), nextCursor:page.nextCursor || null};
  }

  async function archive(thread) {
    if (thread.status?.type === "active") throw new Error("请等旁聊回答结束后再归档");
    await request("thread/archive", {threadId:thread.id});
  }

  return {list, get, open, resume, history, archive, hasAttached};
}
