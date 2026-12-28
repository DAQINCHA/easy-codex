import { isNativeSideChat } from "./native-side-chats.js";

// 只查子任务索引。主对话可能只载入最近几轮，不能靠已渲染的消息计算总数。
export async function listSubtasks(request, threadId, visible) {
  const tasks = new Map();
  for (const archived of [false, true]) {
    const cursors = new Set();
    let cursor;
    do {
      const page = await request("thread/list", {
        parentThreadId:threadId, sourceKinds:["subAgentThreadSpawn"], modelProviders:[],
        currentAccountOnly:true, useStateDbOnly:true, archived, cursor, limit:100,
        sortKey:"created_at", sortDirection:"asc"
      });
      if (!Array.isArray(page.data) || cursors.has(page.nextCursor)) throw new Error("无法读取子任务分页");
      for (const child of page.data) {
        if (!child.id || child.parentThreadId !== threadId || child.id === threadId ||
            isNativeSideChat(child) || child.ephemeral || tasks.has(child.id) || !visible(child)) continue;
        const source = child.source?.subAgent?.thread_spawn;
        const status = child.status?.type;
        tasks.set(child.id, {
          threadId:child.id, agentPath:source?.agent_path || child.agentNickname || child.name || "",
          model:child.model || "", prompt:child.preview?.slice(0, 512) || "",
          status:archived ? "shutdown" : status === "active" ? "running" : status === "systemError" ? "errored" : status || "notLoaded"
        });
      }
      cursor = page.nextCursor;
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return {tasks:[...tasks.values()]};
}
