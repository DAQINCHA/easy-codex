import test from "node:test";
import assert from "node:assert/strict";
import { availableUpdate, markThread } from "../lib/codex/index.js";
import { taskNotificationThread } from "../public/app/messages/surfaces.js";
import { questionKey, requestKey } from "../public/shared/agent-messages.js";

test("只有已知来源的主会话才发送完成或失败通知", async () => {
  for (const status of ["completed","failed","interrupted","inProgress",undefined]) {
    for (const flags of [{},{ephemeral:true},{sideTask:true},{parentThreadId:"other"},{attachedToThreadId:"other"},
      {threadSource:"subagent"},{source:{subAgent:{}}},{source:"unknown"}]) {
      const thread = markThread({id:"id",name:"会话",cwd:"/work",source:"cli",...flags});
      const event = {threadId:"id",turn:{status,id:"t"}};
      for (const cached of [undefined,thread]) {
        const found = await taskNotificationThread(event,() => ({thread}),cached);
        assert.equal(!!found,!Object.keys(flags).length && ["completed","failed"].includes(status));
      }
    }
  }
});

test("正式版严格按三段数字比较，预发布可升级到同号正式版，构建号不触发更新", () => {
  const version = n => [Math.floor(n/9),Math.floor(n/3)%3,n%3].map(x => x*5).join(".");
  for (let i=0;i<27;i++) for (let j=0;j<27;j++) for (const extra of ["","+build","-rc.1"]) {
    const current = version(i)+extra;
    const latest = (j%2 ? "v" : "")+version(j);
    assert.equal(availableUpdate(current,latest),j>i || (i===j && extra.startsWith("-")) ? version(j) : "");
  }
  for (const latest of ["","v1.0","v1.0.3-rc",null,{}]) assert.equal(availableUpdate("1.0.0",latest),null);
});

test("包含冒号的编号不会误消除其他会话的提问和审批", () => {
  const ids = ["a","a:b","b:c","c","1","undefined"];
  const keys = new Set();
  for (const threadId of ids) for (const itemId of ids) {
    keys.add(questionKey(threadId,itemId));
    for (const id of [...ids,1]) keys.add(requestKey({threadId,turnId:itemId},id));
  }
  assert.equal(keys.size,ids.length**2*(ids.length+2));
  assert.equal(requestKey({threadId:"a"},1),requestKey({threadId:"a",turnId:""},1));
});
