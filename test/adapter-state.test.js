import test from "node:test";
import assert from "node:assert/strict";
import processes from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngine, selectEngines } from "../lib/agents/registry.js";
import { createAgent } from "../lib/connection/agent-protocol.js";

// 只在内存中交换协议消息。版本记录放在独立的测试目录，不读取个人配置。
test("Codex 初始化、模型和会话列表、只读计划、释放会话和本地版本查询", async t => {
  const engine = await loadEngine(selectEngines()[0]);
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),"easy-codex-adapter-")));
  const previous = {spawn:processes.spawn,execFile:processes.execFile};
  let agent;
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
    proc.stdin.on("data", chunk => {
      const message = JSON.parse(chunk);
      messages.push(message);
      if (message.id === undefined) return;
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
  agent = createAgent(engine,{
    defaultCwd:cwd, workspace:p => p, env:{HOME:cwd},
    onStatus() {}, onMessage() {}, onDisconnect() {}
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
});
