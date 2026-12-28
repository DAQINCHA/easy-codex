import test from "node:test";
import assert from "node:assert/strict";
import processes from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexAgent } from "../lib/connection/codex.js";
import { pendingRequests } from "../lib/connection/stdio.js";
import { rpcErrorPayload } from "../public/shared/bridge-errors.js";

// 只在内存中交换协议消息。版本记录放在独立的测试目录，不读取个人配置。
test("Codex 初始化、模型和会话列表、只读计划、释放会话和本地版本查询", async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),"easy-codex-client-")));
  const previous = {spawn:processes.spawn,execFile:processes.execFile};
  let agent, emit, output;
  const events = [];
  t.after(async () => {
    Object.assign(processes,previous);
    syncBuiltinESMExports();
    await agent?.close();
    rmSync(cwd,{recursive:true,force:true});
  });

  const messages = [];
  const results = {
    initialize:{codexHome:cwd},
    "model/list":{data:[{id:"model"}]},
    "thread/list":{data:[{id:"thread",source:"cli",ephemeral:false}]},
    "turn/start":{turn:{id:"turn",items:[]}},
    "thread/unsubscribe":{status:"unsubscribed"},
  };
  processes.execFile = (_bin,args,_options,callback) => {
    assert.deepEqual(args,["--version"]);
    callback(null,"codex-cli 1.0.0\n");
  };
  processes.spawn = (_bin,args) => {
    assert.deepEqual(args.slice(0,2),["app-server","--stdio"]);
    const proc = Object.assign(new EventEmitter(),{
      stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      exitCode:null, signalCode:null,
      kill() { this.stdin.end(); }
    });
    output = proc.stdout;
    emit = event => output.write(JSON.stringify(event)+"\n");
    proc.stdin.on("data", chunk => {
      const message = JSON.parse(chunk);
      messages.push(message);
      if (message.id === undefined) return;
      if (message.method === "thread/turns/list" || message.method === "other/missing") {
        const code = message.params.limit === 0 ? -32602 : -32601;
        queueMicrotask(() => emit({id:message.id,error:{code,message:"unsupported"}}));
        return;
      }
      if (message.method === "thread/read") {
        queueMicrotask(() => emit({id:message.id,error:{message:"thread not found"}}));
        return;
      }
      const result = results[message.method];
      assert.ok(result,message.method);
      queueMicrotask(() => proc.stdout.write(JSON.stringify({id:message.id,result})+"\n"));
    });
    proc.stdin.once("finish", () => setImmediate(() => {
      proc.stdout.end();
      proc.stderr.end();
      proc.emit("close",0);
    }));
    return proc;
  };
  syncBuiltinESMExports();
  agent = createCodexAgent({
    defaultCwd:cwd, workspace:p => p, env:{HOME:cwd},
    onStatus() {}, onMessage:event => events.push(event), onDisconnect() {}
  });

  assert.deepEqual(await agent.request("model/list"),results["model/list"]);
  assert.deepEqual(messages.map(m => m.method),["initialize","initialized","model/list"]);
  assert.deepEqual(messages[0].params.clientInfo,{name:"easy-codex",title:"Easy Codex",version:"0.1.0"});
  assert.equal(messages[0].params.capabilities.experimentalApi,true);
  assert.deepEqual(messages[2].params,{limit:200});
  assert.equal(agent.status.status,"connected");
  assert.equal(agent.status.cliVersion,"1.0.0");

  const {data} = await agent.request("thread/list",{archived:false});
  assert.deepEqual(messages.at(-1).params,{archived:false});
  assert.equal(data[0].id,"thread");
  assert.equal(data[0].isMainThread,true);

  assert.deepEqual(data[0].status,{type:"notLoaded"});
  assert.deepEqual(agent.bridgeStatus(),{type:"bridge/status",status:"connected",cliVersion:"1.0.0",canCheckVersion:true});
  for (const method of ["account/updated","account/rateLimits/updated"]) {
    emit({method,params:{private:"internal",rateLimits:{limitId:"codex"}}});
    assert.deepEqual(events.at(-1),{method,params:{}});
  }
  emit({method:"thread/started",params:{thread:{id:"sub",source:"cli",parentThreadId:"main",status:"idle"}}});
  assert.equal(events.at(-1).params.thread.isMainThread,false);
  assert.deepEqual(events.at(-1).params.thread.status,{type:"idle"});
  emit({method:"error",params:{error:{message:"no active turn"}}});
  assert.equal(events.at(-1).params.error.code,"no_active_turn");
  await assert.rejects(agent.request("thread/read"),{code:"thread_not_found"});
  await assert.rejects(agent.request("thread/turns/list"), error =>
    rpcErrorPayload(1,error).code === "thread_paging_unsupported");
  await assert.rejects(agent.request("thread/turns/list",{limit:0}),{code:"agent_error"});
  await assert.rejects(agent.request("other/missing"),{code:"agent_error"});
  const completed = {method:"turn/completed",params:{threadId:"thread",turn:{id:"t",items:[{id:"i",type:"agentMessage",text:"正文"}]}}};
  emit(completed);
  assert.deepEqual(events.at(-1),completed);

  const plan = {
    threadId:"thread",input:[{type:"text",text:"/plan"}],collaborationMode:{mode:"plan"},
    permissions:"full",approvalPolicy:"on-request",approvalsReviewer:"user",
    sandboxPolicy:{type:"dangerFullAccess",networkAccess:true}
  };
  const {turn} = await agent.request("turn/start",plan);
  assert.equal(turn.id,"turn");
  assert.deepEqual(messages.at(-1).params,{
    ...plan,permissions:null,approvalPolicy:"never",approvalsReviewer:null,
    sandboxPolicy:{type:"readOnly",networkAccess:false}
  });
  await agent.releaseThread("thread");
  assert.equal(messages.at(-1).method,"thread/unsubscribe");
  assert.deepEqual(messages.at(-1).params,{threadId:"thread"});

  writeFileSync(join(cwd,"version.json"),JSON.stringify({latest_version:"1.2.0"}));
  assert.equal(await agent.latestVersion(),"1.2.0");
  assert.equal(await agent.cliUpdate(),"1.2.0");

  const measure = process.env.EASY_CODEX_MEASURE === "1";
  const payload = "x".repeat(measure ? 32*1024*1024 : 256*1024);
  const first = {method:"item/started",params:{text:"中文🍊",data:payload}};
  const bytes = Buffer.from(JSON.stringify(first));
  const from = events.length, before = performance.now();
  for (let i=0; i<64; i++) output.write(bytes.subarray(i,i+1));
  for (let i=64; i<bytes.length; i+=16384) output.write(bytes.subarray(i,i+16384));
  output.write("\r\n\n  \n"+JSON.stringify(completed)+"\n");
  const ms = performance.now()-before;
  assert.deepEqual(events.slice(from),[first,completed]);
  assert.deepEqual(await agent.request("model/list"),results["model/list"]);
  if (measure) t.diagnostic(JSON.stringify({messageBytes:bytes.length,ms}));
});

test("超时不等同于分页不可用，迟到的应答不能重新结算", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const pending = pendingRequests(() => {});
  const response = pending.send({id:7,method:"thread/turns/list"},30000,"超时");
  t.mock.timers.tick(30000);
  await assert.rejects(response,{code:"rpc_timeout"});
  assert.equal(pending.take(7),undefined);
});
