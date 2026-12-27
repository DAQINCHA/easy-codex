import { randomUUID } from "node:crypto";
import { agentMessageText } from "../../public/shared/messages.js";

// 只在临时旁聊中保留最近的问答，不写入主会话、磁盘或公共事件流。
const historyLimit = 8 * 1024 * 1024;

export function createSideChats({request, sendRaw, workspace}) {
  const sessions = new Map();
  const byThread = new Map();

  function expireWhenIdle(chat) {
    clearTimeout(chat.timer);
    chat.timer = setTimeout(() => close(chat), 60 * 60 * 1000);
    chat.timer.unref();
  }

  function emit(chat, event) {
    const res = chat.response;
    if (res && !res.destroyed) res.write(JSON.stringify(event) + "\n");
  }

  function attach(chat, res) {
    clearTimeout(chat.timer);
    const previous = chat.response;
    chat.response = res;
    previous?.end();
    res.writeHead(200, {"content-type":"application/x-ndjson; charset=utf-8", "cache-control":"no-store", "x-accel-buffering":"no"});
    res.flushHeaders();
    res.once("close", () => {
      // 刷新只断开旧页面。新页面可能已经接管了同一轮回答。
      if (chat.response !== res) return;
      chat.response = null;
      expireWhenIdle(chat);
    });
  }

  function endStream(chat) {
    const response = chat.response;
    chat.response = null;
    response?.end();
    if (sessions.has(chat.key)) expireWhenIdle(chat);
  }

  function finish(chat, error) {
    const turn = chat.active;
    if (!turn) return;
    chat.active = null;
    if (sessions.has(chat.key)) {
      const record = {type:"history", text:turn.text, messages:[...turn.messages.values()], error};
      const line = Buffer.from(JSON.stringify(record) + "\n");
      chat.history.push(line);
      chat.historyBytes += line.length;
      while (chat.historyBytes > historyLimit && chat.history.length > 1) {
        chat.historyBytes -= chat.history.shift().length;
        chat.truncated = true;
      }
    }
    emit(chat, error ? {type:"error", message:error} : {type:"done"});
    endStream(chat);
  }

  function resume(chat, res) {
    attach(chat, res);
    if (chat.truncated) emit(chat, {type:"truncated"});
    for (const line of chat.history) res.write(line);
    emit(chat, {type:"resume", requestId:chat.requestId, busy:!!chat.active, text:chat.active?.text});
    if (!chat.active) return endStream(chat);
    for (const message of chat.active.messages.values()) emit(chat, message);
  }

  async function close(chat) {
    if (!sessions.delete(chat.key)) return;
    clearTimeout(chat.timer);
    const {threadId} = chat;
    const turnId = chat.active?.id;
    finish(chat, "旁聊已关闭");
    if (turnId) await request("turn/interrupt", {threadId, turnId}).catch(() => {});
    await request("thread/unsubscribe", {threadId}).catch(() => {});
    byThread.delete(threadId);
  }

  async function open({threadId, model}) {
    if (!threadId || typeof threadId !== "string" || byThread.has(threadId)) throw new Error("请先打开主会话");
    const {thread:parent} = await request("thread/read", {threadId, includeTurns:false});
    if (parent?.id !== threadId || parent.ephemeral) throw new Error("当前会话不能开启旁聊");
    // No lastTurnId: Codex can fork a running parent without interrupting it.
    const {thread} = await request("thread/fork", {
      threadId, cwd:workspace(parent.cwd), ephemeral:true, excludeTurns:true,
      model:typeof model === "string" && model ? model : undefined,
      sandbox:"read-only", approvalPolicy:"never",
      config:{"features.multi_agent":false, "features.apps":false, web_search:"disabled"},
      developerInstructions:"这是主会话的临时只读旁聊。只回答旁聊中的问题。之前的会话仅供参考，不要继续执行原任务、修改文件、调用会修改数据的工具或发起外部操作。"
    });
    if (!thread?.id || thread.id === threadId || thread.ephemeral !== true) {
      throw new Error("Codex 未能建立临时旁聊，主会话未修改");
    }
    const chat = {key:randomUUID(), threadId:thread.id, parentId:threadId,
      active:null, response:null, history:[], historyBytes:0};
    sessions.set(chat.key, chat);
    byThread.set(chat.threadId, chat);
    expireWhenIdle(chat);
    return chat;
  }

  async function handle(payload, res) {
    const {action, sessionId, threadId} = payload;
    if (action === "open") {
      const chat = await open(payload);
      if (res.destroyed) return close(chat);
      return {sessionId:chat.key};
    }
    const chat = sessions.get(sessionId);
    if (!chat || chat.parentId !== threadId) throw new Error("旁聊已失效，请关闭后重新打开");
    if (action === "close") {
      await close(chat);
      return {closed:true};
    }
    if (action === "stop") {
      if (chat.active && !chat.active.id) throw new Error("旁聊刚刚启动，请稍后再试");
      if (chat.active) await request("turn/interrupt", {threadId:chat.threadId, turnId:chat.active.id});
      return {stopped:true};
    }
    if (res.destroyed) return;
    if (action === "resume") return resume(chat, res);
    if (action !== "send" || typeof payload.text !== "string" || !payload.text.trim()) throw new Error("请输入旁聊问题");
    if (chat.active) throw new Error("请等待旁聊回答完成");
    const active = {id:null, text:payload.text.trim(), messages:new Map()};
    chat.active = active;
    chat.requestId = typeof payload.requestId === "string" ? payload.requestId.slice(0, 64) : null;
    attach(chat, res);
    try {
      const {turn} = await request("turn/start", {
        threadId:chat.threadId, input:[{type:"text", text:active.text}],
        approvalPolicy:"never", sandboxPolicy:{type:"readOnly", networkAccess:false}
      });
      if (!sessions.has(chat.key)) {
        await request("turn/interrupt", {threadId:chat.threadId, turnId:turn.id}).catch(() => {});
      } else if (chat.active === active) active.id = turn.id;
    } catch (error) {
      if (chat.active === active) finish(chat, error.message);
    }
  }

  function route({id, method, params:p = {}}) {
    // thread/started may arrive before the fork RPC resolves.
    if (method === "thread/started" && p.thread?.ephemeral) return true;
    const chat = byThread.get(p.threadId || p.thread?.id);
    if (!chat) return false;
    if (id !== undefined) {
      sendRaw({id, error:{code:-32600, message:"只读旁聊不支持此操作"}});
      return true;
    }
    if (method === "thread/closed") {
      sessions.delete(chat.key);
      clearTimeout(chat.timer);
      finish(chat, "旁聊已结束，请重新打开");
      byThread.delete(chat.threadId);
    } else if (chat.active) {
      const {active} = chat;
      const turnId = p.turnId || p.turn?.id;
      if (active.id && turnId && turnId !== active.id) return true;
      if (method === "turn/started") active.id = turnId;
      if (method === "item/agentMessage/delta") {
        const message = active.messages.get(p.itemId);
        if (message) message.text = (message.text || "") + p.delta;
        else active.messages.set(p.itemId, {type:"message", id:p.itemId, text:p.delta});
        emit(chat, {type:"delta", id:p.itemId, text:p.delta});
      }
      if (method === "item/completed" && p.item?.type === "agentMessage") {
        const {id, text, content, imagePaths} = p.item;
        const message = {type:"message", id, text, content, imagePaths};
        if (!agentMessageText(message) && active.messages.has(id)) message.text = active.messages.get(id).text;
        active.messages.set(id, message);
        emit(chat, message);
      }
      if (method === "turn/completed") {
        const turn = p.turn;
        finish(chat, turn.status === "completed" ? null : turn.error?.message || "旁聊回答已中断");
      }
    }
    return true;
  }

  function disconnect() {
    sessions.clear();
    for (const chat of byThread.values()) {
      clearTimeout(chat.timer);
      finish(chat, "Codex 连接已断开，请重新打开旁聊");
    }
    byThread.clear();
  }

  function revoke(owns) {
    for (const chat of sessions.values()) if (owns(chat.parentId)) void close(chat);
  }
  return {handle, route, disconnect, revoke, owns:threadId => byThread.has(threadId)};
}
