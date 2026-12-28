import test from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveSessionStore, parseRollout } from "../lib/threads/live-session.js";

function logFile(t) {
  const dir = mkdtempSync(join(tmpdir(),"easy-codex-rollout-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return join(dir,"history.jsonl");
}

const line = (payload, type = "event_msg") => JSON.stringify({timestamp:"2026-01-01T00:00:00Z", type, payload})+"\n";
const start = id => line({type:"task_started",turn_id:id});
const count = tokens => line({type:"token_count",info:{
  model_context_window:200000,last_token_usage:{total_tokens:tokens},total_token_usage:{total_tokens:999999}
}});
const reply = (id,value) => line({type:"message", id,role:"assistant",content:[{text:value}]},"response_item");
const end = id => line({type:"task_complete",turn_id:id});
const turn = i => start("t"+i)+count(i)+reply("a"+i,"历史回复"+i)+end("t"+i);

function visible(source) {
  const {active,lastEventAt,tokenUsage,turn} = parseRollout(source);
  return {active,lastEventAt,tokenUsage,turn:active ? turn : null};
}

// 560aaab / 6e8df4a / e959918. Only the active turn, timestamp and current
// usage can escape the live reader. A complete replay remains the oracle.
test("Codex 长会话首次读取与从头重放等价，保持最后一次用量", t => {
  const file = logFile(t);
  const measure = process.env.EASY_CODEX_MEASURE === "1";
  const turns = measure ? 20000 : 300;
  const history = Array.from({length:turns},(_,i) => turn(i)).join("") +
    start("now") + count(1200) + reply("final","正在回答");
  writeFileSync(file,history);
  const store = new LiveSessionStore();
  const before = performance.now();
  const snapshot = store.read(file);
  const ms = performance.now()-before;
  assert.deepEqual(snapshot,visible(history));
  assert.equal(snapshot.turn.id,"now");
  assert.equal(snapshot.tokenUsage.last.totalTokens,1200);
  if (measure) t.diagnostic(JSON.stringify({turns,bytes:Buffer.byteLength(history),ms}));
});

test("最新轮次、压缩、用量与时间跨过读取边界时不误用旧状态", t => {
  const file = logFile(t), old = turn(51), begin = start("new");
  for (const length of [1,65535,65536,65537,262144,270000]) {
    const long = reply("text","文".repeat(5)+"x".repeat(length));
    for (const source of [
      old+begin+long, old+long+begin, old+long+line({type:"context_compacted"})+begin,
      old+begin+long+end("new"), old+begin+long+count(0), old+begin+long+line({type:"turn_aborted"}),
      count(210)+long+begin+'{"type":"event_msg","payload":{"type":"token_count"}}'+"\n",
      old+long+"incomplete\n"+begin+count(1)+reply("v","完成")
    ]) {
      writeFileSync(file,source);
      assert.deepEqual(new LiveSessionStore().read(file),visible(source));
    }
  }
});

test("按任意字节切分的增量日志与完整行重放等价，未完成的 UTF-8 字符不丢失", t => {
  const file = logFile(t);
  const source = start("live")+count(3)+reply("a","中文 🍊")+reply("a","改写 🍒")+
    line({type:"context_compacted"})+count(43)+end("live")+start("b")+reply("b1","续聊");
  const bytes = Buffer.from(source);
  for (const width of [1,2,3,7,29,251]) {
    const store = new LiveSessionStore();
    writeFileSync(file,"");
    for (let i = 0; i < bytes.length; i += width) {
      appendFileSync(file,bytes.subarray(i,i+width));
      const partial = bytes.subarray(0,i+width).toString();
      const expected = visible(partial.slice(0,partial.lastIndexOf("\n")+1));
      const snapshot = store.read(file);
      assert.deepEqual(snapshot,expected);
      if (snapshot.turn) snapshot.turn.items.length = 0;
      assert.deepEqual(store.read(file),expected);
    }
  }
});

test("同一毫秒的无编号回复和思考摘要逐条保留，换时间重放、截尾和追加得到相同编号", t => {
  t.mock.timers.enable({apis:["Date"],now:100});
  const file = logFile(t);
  const prefix = start("old")+reply("old","x".repeat(160000))+end("old")+count(10)+start("current");
  for (const id of [undefined,null,""]) {
    const store = new LiveSessionStore();
    writeFileSync(file,prefix);
    let history = prefix;
    for (let n=1;n<=8;n++) {
      const chunk = reply(id,"同一段文字")+line({id,type:"reasoning",summary:[{text:"摘要"+n}]},"response_item")+
        reply("fixed","改写"+n);
      history += chunk;
      appendFileSync(file,chunk);
      const snapshot = store.read(file);
      const {items} = snapshot.turn;
      assert.equal(new Set(items.map(item=>item.id)).size,2*n+1);
      assert.equal(items.filter(item=>item.text==="同一段文字").length,n);
      assert.equal(items.find(item=>item.id==="fixed").text,"改写"+n);
      t.mock.timers.tick(1000);
      assert.deepEqual(snapshot,visible(history));
      assert.deepEqual(snapshot,new LiveSessionStore().read(file));
    }
  }
});

test("超出实时读取上限时不猜测轮次，复用结果直到文件变化", t => {
  const file = logFile(t), store = new LiveSessionStore(), limit = 8 * 1024 * 1024;
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const count = read(...args);
    bytes += count;
    return count;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const long = reply("large","文".repeat(100000));
  const prefix = start("old")+count(1)+long;
  writeFileSync(file,prefix);
  assert.deepEqual(store.read(file),visible(prefix));
  assert.equal(bytes,Buffer.byteLength(prefix));
  // 超长的未闭合行，随后是没有真正轮次起点的工具输出。
  appendFileSync(file,"x".repeat(limit+1));
  bytes = 0;
  assert.deepEqual(store.read(file),{unavailable:true});
  assert.equal(bytes,limit);
  appendFileSync(file,"\n"+line({type:"other",text:"task_started"})+count(2));
  bytes = 0;
  const before = performance.now();
  assert.deepEqual(store.read(file),{unavailable:true});
  assert.equal(bytes,limit);
  const ms = performance.now()-before;
  bytes = 0;
  assert.deepEqual(store.read(file),{unavailable:true});
  assert.equal(bytes,0);
  if (process.env.EASY_CODEX_MEASURE === "1") t.diagnostic(JSON.stringify({limit,ms,unchangedBytes:bytes}));
  const next = start("new")+count(9)+reply("a","继续");
  appendFileSync(file,next);
  assert.deepEqual(store.read(file),visible(next));
  assert.equal(bytes,128*1024);
  bytes = 0;
  appendFileSync(file,end("new"));
  assert.deepEqual(store.read(file),visible(next+end("new")));
  assert.equal(bytes,Buffer.byteLength(end("new")));
});

test("同一路径的会话文件更换后只读新文件，不沿用旧的字节位置", t => {
  const file = logFile(t);
  const store = new LiveSessionStore();
  for (const value of ["甲","乙","丙".repeat(900),"丁"]) {
    const source = start(value)+reply("reply",value);
    writeFileSync(file+".next",source);
    renameSync(file+".next",file);
    assert.deepEqual(store.read(file),visible(source));
  }
});
