import test from "node:test";
import assert from "node:assert/strict";
import processes from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexAgent } from "../lib/connection/codex.js";
import { pendingRequests } from "../lib/connection/stdio.js";
import { createApplication } from "../lib/application.js";
import { createAdminLogin } from "../lib/security/password-store.js";
import { createTemplateStore } from "../lib/threads/library.js";
import { createBridgeError, rpcErrorPayload } from "../public/shared/bridge-errors.js";

// 只在内存中交换协议消息。版本记录放在独立的测试目录，不读取个人配置。
function simulatedCodex(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),"easy-codex-client-")));
  const previous = {spawn:processes.spawn,execFile:processes.execFile};
  const server = {cwd};
  t.after(async () => {
    Object.assign(processes,previous);
    syncBuiltinESMExports();
    await server.client?.close();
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
    server.output = proc.stdout;
    const emit = server.emit = event => proc.stdout.write(JSON.stringify(event)+"\n");
    proc.stdin.on("data", chunk => {
      const message = JSON.parse(chunk);
      messages.push(message);
      if (message.id === undefined) return;
      if (message.method === "thread/turns/list" || message.method === "other/missing") {
        const code = message.params.limit === 0 ? -32602 : -32601;
        queueMicrotask(() => emit({id:message.id,error:{code,message:"unsupported"}}));
        return;
      }
      if (message.method === "thread/read" && !results["thread/read"]) {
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
  return Object.assign(server,{messages,results});
}

test("Codex 初始化、模型和会话列表、只读计划、释放会话和本地版本查询", async t => {
  const server = simulatedCodex(t), {cwd,messages,results} = server;
  const events = [];
  const agent = server.client = createCodexAgent({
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

  const {emit,output} = server;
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

test("网页新会话、计划、降权和排队在发给 Codex 时使用已核对的权限", async t => {
  const server = simulatedCodex(t), {cwd,results,messages} = server;
  const env = process.env;
  process.env = {HOME:cwd};
  t.after(() => { process.env = env; });
  const threadId = "topic", dataDir = join(cwd,"web");
  results["thread/start"] = results["thread/read"] = {thread:{id:threadId,cwd,name:"测试"}};
  results["project/list"] = {data:[]};
  results["permissionProfile/list"] = {data:[{id:"hidden",allowed:false}]};
  results["account/read"] = {account:{type:"apiKey"}};
  const app = server.client = createApplication({
    appRoot:cwd,dataDir,admin:createAdminLogin(dataDir),templates:createTemplateStore(dataDir),
    listeners:[{address:"127.0.0.1"}],teamAccess:{initial:() => ({enabled:false}),bindWorkspace() {}}
  });
  async function rpc(method,params) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({id:1,method,params}))]),{
      method:"POST",agent:"admin",headers:{host:"127.0.0.1","content-type":"application/json"},socket:{remoteAddress:"127.0.0.1"}
    });
    const res = {writeHead(status) { assert.equal(status,200); },end(body) { this.reply = JSON.parse(body); }};
    await app.handleHttp(req,res,new URL("http://127.0.0.1/api/rpc"));
    if (res.reply.type === "rpc/error") throw createBridgeError(res.reply.error,res.reply.code);
    return res.reply.result;
  }
  const sent = method => messages.filter(m => m.method === method).map(m => m.params);
  const select = (mode,revision) => rpc("host/library",{action:"permission",threadId,mode,revision});
  const draft = {mode:"full-access",revision:0};
  const {threadPermission} = await rpc("thread/start",{cwd,threadPermission:draft,planMode:true});
  assert.deepEqual(threadPermission,{mode:"full-access",revision:1});
  assert.deepEqual(sent("thread/start"),[{cwd,sandbox:"read-only",approvalPolicy:"never"}]);
  await assert.rejects(select("profile:hidden",1),/自定义权限/);
  await assert.rejects(select("guardian-approvals",1),/代我审批/);
  const current = await select("default",1);
  for (const method of ["thread/read","host/thread/live"]) {
    assert.deepEqual((await rpc(method,{threadId})).threadPermission,current);
  }
  const turn = {threadId,cwd,input:[{type:"text",text:"消息"}],sandboxPolicy:{type:"dangerFullAccess"},approvalPolicy:"never"};
  await assert.rejects(rpc("turn/start",turn),/刷新/);
  for (const old of [threadPermission,{mode:"default",revision:0},{mode:"full-access",revision:current.revision}]) {
    const stale = {...turn,threadPermission:old}, conflict = {code:"thread_permission_changed"};
    await assert.rejects(rpc("turn/start",stale),conflict);
    await assert.rejects(rpc("host/queue",{action:"add",threadId,turn:stale}),conflict);
  }
  await rpc("turn/start",{...turn,threadPermission:current});
  const full = await select("full-access",current.revision);
  const queued = await rpc("host/queue",{action:"add",threadId,turn:{...turn,threadPermission:full}});
  assert.equal(queued.items[0].permissionMode,"full-access");
  await select("default",full.revision);
  server.emit({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed",items:[]}}});
  await nextTick();
  assert.deepEqual(sent("turn/start").map(p => [p.sandboxPolicy.type,p.approvalPolicy,p.threadPermission]),[
    ["workspaceWrite","on-request",undefined],["dangerFullAccess","never",undefined]
  ]);
});

test("超时不等同于分页不可用，迟到的应答不能重新结算", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const pending = pendingRequests(() => {});
  const response = pending.send({id:7,method:"thread/turns/list"},30000,"超时");
  t.mock.timers.tick(30000);
  await assert.rejects(response,{code:"rpc_timeout"});
  assert.equal(pending.take(7),undefined);
});
