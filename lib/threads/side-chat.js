import { agentMessageText } from "../../public/shared/messages.js";
import { threadInputErrorMessage } from "../../public/shared/bridge-errors.js";
import { createNativeSideChats, isNativeSideChat } from "./native-side-chats.js";

// 正文和归档只由原生库管理。网页只持有正在回答的一轮和最近一次提交的回执。
export function createSideChats({request, sendRaw, workspace, sessionsRoot, releaseThread}) {
  const native = createNativeSideChats({request, workspace, sessionsRoot, releaseThread});
  const running = new Map(), receipts = new Map(), releasing = new Map();
  const attached = new Set(), opening = new Map();
  let connection = 0;

  function observe(thread) {
    if (thread?.id && isNativeSideChat(thread)) attached.add(thread.id);
  }

  function release(id) {
    // 只向当前连接解除订阅。断开后不能因清理旧会话而另起连接。
    const pending = releaseThread(id).catch(() => {
      console.warn("[easy-codex] 旁聊空闲后未能释放");
    }).finally(() => {
      if (releasing.get(id) === pending) releasing.delete(id);
    });
    releasing.set(id, pending);
    return pending;
  }

  function emit(run, part) {
    const line = JSON.stringify(part) + "\n";
    for (const [res, revoked] of run.listeners) {
      if (res.destroyed || res.writableEnded || revoked()) {
        run.listeners.delete(res);
        res.end();
      } else res.write(line);
    }
  }

  function finish(run, error, closed = false) {
    if (running.get(run.id) !== run) return;
    running.delete(run.id);
    run.end = error ? {type:"error", message:error} : {type:"done"};
    emit(run, run.end);
    for (const res of run.listeners.keys()) res.end();
    run.listeners.clear();
    if (!closed) void release(run.id);
  }

  // 刷新或切换只断开这个页面。其他页面和本轮回答可继续，空闲时不占 CLI 的写锁。
  function stream(res, revoked, id, run, page) {
    if (res.destroyed || revoked()) return;
    res.writeHead(200, {"content-type":"application/x-ndjson; charset=utf-8", "cache-control":"no-store", "x-accel-buffering":"no"});
    res.flushHeaders();
    const write = part => res.write(JSON.stringify(part) + "\n");
    if (page) {
      for (const turn of page.turns) if (!run || turn.turnId !== run.turnId) write(turn);
      write({type:"resume", requestId:receipts.get(id), busy:!!run, text:run?.text, nextCursor:page.nextCursor});
    }
    if (!run) return res.end();
    for (const part of run.messages.values()) write(part);
    if (run.end) {
      write(run.end);
      return res.end();
    }
    run.listeners.set(res, revoked);
    res.once("close", () => run.listeners.delete(res));
  }

  async function handle(payload, res, {expectedCwd, revoked}) {
    const {action, sessionId:id, threadId} = payload;
    const origin = connection;
    const check = () => {
      if (origin !== connection) throw new Error("Codex 连接已断开，请重新打开旁聊");
      if (revoked()) throw new Error("团队访问已变更");
    };
    if (action === "list") {
      try {
        const chats = await native.list(threadId, expectedCwd);
        for (const chat of chats) {
          attached.add(chat.id);
          if (running.has(chat.id)) chat.busy = true;
        }
        return {chats};
      } catch (error) {
        if (error.code === "unsupported_side_chat") return {chats:[], unsupported:error.message};
        throw error;
      }
    }
    if (action === "open") {
      const thread = await native.open(threadId, payload.model, expectedCwd, check);
      if (connection === origin) await release(thread.id);
      check();
      return {sessionId:thread.id};
    }
    if (!id || typeof id !== "string" || id === threadId) throw new Error("请先选择旁聊");
    if (action === "stop") {
      const run = running.get(id);
      if (!run || run.parentId !== threadId) throw new Error("当前旁聊没有可停止的回答");
      if (!run.turnId) throw new Error("旁聊刚刚启动，请稍后再试");
      await request("turn/interrupt", {threadId:id, turnId:run.turnId});
      return {stopped:true};
    }
    if (action === "history") {
      if (typeof payload.cursor !== "string" || !payload.cursor) throw new Error("旁聊历史位置无效");
      const thread = await native.get(threadId, id, expectedCwd);
      check();
      return native.history(thread, payload.cursor);
    }
    if (action === "resume") {
      // 刷新可能早于 get、恢复写锁或 turn/start 的应答。只在提交跨过读取窗口时重取。
      while (!res.destroyed) {
        if (opening.has(id)) await opening.get(id).promise;
        check();
        const run = running.get(id), receipt = receipts.get(id);
        const thread = await native.get(threadId, id, expectedCwd);
        check();
        const page = await native.history(thread);
        check();
        if (opening.has(id) || receipt !== receipts.get(id)) continue;
        stream(res, revoked, id, run, page);
        break;
      }
      return;
    }
    if (action !== "archive" && action !== "send") throw new Error("不支持的旁聊操作");
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    if (action === "send" && !text) throw new Error("请输入旁聊问题");
    if (opening.has(id) || running.has(id)) throw new Error("请等旁聊当前操作完成");
    const pending = Promise.withResolvers();
    opening.set(id, pending);
    try {
      if (releasing.has(id)) await releasing.get(id);
      check();
      const thread = await native.get(threadId, id, expectedCwd);
      check();
      if (thread.status?.type === "active") throw new Error("旁聊正在其他窗口中回答，请稍后再试");
      if (action === "archive") {
        await native.archive(thread);
        receipts.delete(id);
        return {archived:true};
      }
      const requestId = typeof payload.requestId === "string" ? payload.requestId.slice(0, 64) : "";
      if (requestId && requestId === receipts.get(id)) throw new Error("问题已经发出，请重新打开旁聊查看");
      await native.resume(thread);
      if (origin !== connection || revoked()) {
        if (connection === origin) await release(id);
        check();
      }
      const run = {id, parentId:threadId, text, messages:new Map(), listeners:new Map()};
      running.set(id, run);
      try {
        const {turn} = await request("turn/start", {
          threadId:id, input:[{type:"text", text}],
          permissions:null, approvalPolicy:"never", sandboxPolicy:{type:"readOnly", networkAccess:false}
        });
        if (!turn?.id) throw new Error("未收到旁聊发送确认，请重新打开旁聊核对");
        run.turnId = turn.id;
        if (connection === origin && run.revoked) {
          void request("turn/interrupt", {threadId:id, turnId:turn.id}).catch(() => {});
        }
        check();
        receipts.set(id, requestId);
        stream(res, revoked, id, run);
      } catch (error) {
        finish(run, threadInputErrorMessage(error));
        throw error;
      }
    } catch (error) {
      throw new Error(threadInputErrorMessage(error));
    } finally {
      if (opening.get(id) === pending) opening.delete(id);
      pending.resolve();
    }
  }

  function route({id, method, params:p = {}}) {
    // thread/started 可能先于 fork 的返回。附属会话不进入普通事件流、未读或审批。
    if (method === "thread/started" && p.thread?.ephemeral) return true;
    observe(p.thread);
    const threadId = p.threadId || p.thread?.id;
    const run = running.get(threadId);
    if (!run && !attached.has(threadId)) return false;
    if (id !== undefined) {
      sendRaw({id, error:{code:-32600, message:"只读旁聊不支持此操作"}});
      return true;
    }
    if (!run) return true;
    if (method === "thread/closed") {
      finish(run, "旁聊已结束，请重新打开", true);
      return true;
    }
    const turnId = p.turnId || p.turn?.id;
    if (run.turnId && turnId && turnId !== run.turnId) return true;
    if (method === "turn/started") run.turnId = turnId;
    if (method === "item/agentMessage/delta") {
      const message = run.messages.get(p.itemId);
      if (message) message.text = (message.text || "") + p.delta;
      else run.messages.set(p.itemId, {type:"message", id:p.itemId, text:p.delta});
      emit(run, {type:"delta", id:p.itemId, text:p.delta});
    }
    if (method === "item/completed" && p.item?.type === "agentMessage") {
      const {id, text, content, imagePaths} = p.item;
      const message = {type:"message", id, text, content, imagePaths};
      if (!agentMessageText(message) && run.messages.has(id)) message.text = run.messages.get(id).text;
      run.messages.set(id, message);
      emit(run, message);
    }
    if (method === "turn/completed") {
      run.turnId = p.turn.id;
      finish(run, p.turn.status === "completed" ? null : p.turn.error?.message || "旁聊回答已中断");
    }
    return true;
  }

  function disconnect() {
    connection++;
    for (const run of running.values()) finish(run, "Codex 连接已断开，请重新打开旁聊", true);
    attached.clear();
    receipts.clear();
    releasing.clear();
    opening.clear();
  }

  function revoke(owns) {
    for (const run of running.values()) if (owns(run.parentId)) {
      run.revoked = true;
      if (run.turnId) void request("turn/interrupt", {threadId:run.id, turnId:run.turnId}).catch(() => {});
      finish(run, "团队访问已撤销");
    }
  }
  return {handle, route, disconnect, revoke, observe, owns:id => attached.has(id), hasAttached:native.hasAttached};
}
