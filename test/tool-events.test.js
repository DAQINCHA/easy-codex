import test from "node:test";
import assert from "node:assert/strict";
import { setting } from "../lib/config/environment.js";
import { TurnItems } from "../lib/connection/agent-protocol.js";
import { parseRollout } from "../lib/agents/codex/live-session-service.js";

test("工具乱序更新或倒序结束时保留首次出现的位置", t => {
  const measure = setting("MEASURE") === "1";
  for (const n of measure ? [10000] : [1,3,8,19]) {
    const ids = Array.from({length:n},(_,i) => "tool-"+i);
    const items = new TurnItems();
    const shuffled = [...ids.filter((_,i) => i%2), ...ids.filter((_,i) => !(i%2))];
    const before = performance.now();
    for (const id of ids) items.set({id,type:"dynamicToolCall",status:"inProgress"});
    for (const id of shuffled) items.set({...items.get(id),aggregatedOutput:"output-"+id});
    assert.deepEqual(items.list.map(item => item.id),ids);
    for (const id of ids.toReversed()) items.set({...items.get(id),status:"completed"});
    const ms = performance.now()-before;
    assert.deepEqual(items.list,ids.map(id => ({
      id,type:"dynamicToolCall",status:"completed",aggregatedOutput:"output-"+id
    })));
    if (measure) t.diagnostic(JSON.stringify({n,ms}));
  }
});

test("Codex 同一条插入消息新旧事件重叠时保留一条，带选项的回复不丢问题", () => {
  for (const text of ["问题","x\ny","🙂"]) {
    const messages = [
      {type:"task_started",turn_id:"t"},{type:"user_message",message:"开头"},
      {type:"user_message",message:text},
      {type:"item_completed",turn_id:"t",item:{type:"UserMessage",id:"u",content:[{text}]}},
      {type:"item_completed",turn_id:"t",item:{type:"AgentMessage",id:"m",delivery:"async",questions:[{id:"q"}],content:[{text}]}}
    ].map(payload => ({type:"event_msg",payload}));
    messages.push({type:"response_item",payload:{type:"message",id:"m",role:"assistant",content:[{text}]}});
    const {turn} = parseRollout(messages.map(m => JSON.stringify(m)).join("\n"));
    assert.deepEqual(turn.items.map(i => i.id),["u","m"]);
    assert.deepEqual(turn.items[1].questions,[{id:"q"}]);
    assert.ok(turn.items[0].legacyId);
  }
});
