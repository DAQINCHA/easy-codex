import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../lib/threads/library.js";
import { createGroupPreferences } from "../public/app/workspace/group-preferences.js";
import { agentFetch, agentKey, agentStorage, apiPath, config, draftStorage, pendingEdits, respondToAgent, rpc, tabSelection, workspaceKey } from "../public/app/connection/access.js";
import { branchFamily, createBufferedStorage, createLatestRequestGate, createModelPreferences, selectModelState, sidebarThreadView, threadIndex } from "../public/app/ui/core.js";

function storage() {
  const values = new Map();
  return {
    getItem:key => values.get(key) ?? null,
    setItem:(key,value) => values.set(key,String(value)),
    removeItem:key => values.delete(key)
  };
}

// 560aaab / cb6e5ee / d0d62d2. No browser, network or user's storage involved.
test("标签页分别记住会话和草稿，请求按工作区隔离，只统计未完成的编辑和审批", async t => {
  const tabs = [storage(),storage()];
  for (const [key,value] of Object.entries({
    localStorage:storage(), sessionStorage:tabs[0],
    fetch(url,{body,signal}) {
      signal?.throwIfAborted();
      if (!body) return {url,signal};
      const request = {url,...JSON.parse(body)};
      if (request.method==="thread/archive") return Response.json({type:"rpc/error",code:"thread_not_found"});
      return Response.json(request.method ? {type:"rpc/result",result:request} : request);
    }
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
  }
  const drafts = tabs.map(() => createBufferedStorage(draftStorage));
  assert.equal(apiPath("/api/rpc"),"/api/rpc");
  assert.equal(agentKey("easy-baton-active-thread"),"easy-baton-active-thread");
  agentStorage.setItem("webui-plan","true");
  assert.equal(localStorage.getItem("webui-plan"),"true");
  const cancel = new AbortController();
  const request = agentFetch("/events?after=12",{signal:cancel.signal});
  assert.equal(request.url,"/events?after=12");
  assert.equal(request.signal.aborted,false);
  cancel.abort();
  assert.equal(request.signal.aborted,true);
  const key = agentKey("draft");
  globalThis.sessionStorage = tabs[0];
  assert.equal(tabSelection.getItem("active"),null);
  tabSelection.setItem("active","A");
  drafts[0].write(key,"甲");
  globalThis.sessionStorage = tabs[1];
  assert.equal(tabSelection.getItem("active"),"A");
  assert.equal(drafts[1].read(key),"甲");
  tabSelection.setItem("active","B");
  drafts[1].write(key,"乙");
  globalThis.sessionStorage = tabs[0];
  assert.equal(tabSelection.getItem("active"),"A");
  assert.equal(drafts[0].read(key),"甲");
  tabSelection.setItem("active",null,false);
  drafts[0].write(key,null);
  assert.equal(drafts[0].read(key),null);
  assert.equal(localStorage.getItem(key),"乙");
  assert.equal(tabSelection.getItem("active"),null);
  globalThis.sessionStorage = tabs[1];
  assert.equal(tabSelection.getItem("active"),"B");
  assert.equal(drafts[1].read(agentKey("draft")),"乙");
  globalThis.sessionStorage = tabs[0];
  config.team = true;
  config.workspaceId = "A & B";
  assert.equal(apiPath("/api/rpc"),"/api/rpc?workspace=A+%26+B");
  assert.equal(agentFetch("/api/events?after=12").url,"/api/events?after=12&workspace=A+%26+B");
  assert.equal(workspaceKey("active"),"active:A & B");
  assert.equal(new URL(apiPath("/file"),"http://localhost").searchParams.get("workspace"),"A & B");

  const read = rpc("thread/list");
  assert.equal(pendingEdits,0);
  const edit = rpc("host/queue",{action:"withdraw"});
  const reply = respondToAgent("A",{decision:"accept"});
  assert.equal(pendingEdits,2);
  assert.equal((await read).id,1);
  assert.deepEqual(await edit,{url:"/api/rpc?workspace=A+%26+B",id:2,method:"host/queue",params:{action:"withdraw"}});
  assert.deepEqual(await reply,{url:"/api/respond?workspace=A+%26+B",requestId:"A",result:{decision:"accept"}});
  assert.equal(pendingEdits,0);
  await assert.rejects(rpc("thread/archive",{},cancel.signal),{name:"AbortError"});
  await assert.rejects(rpc("thread/archive"),{code:"thread_not_found"});
  assert.equal(pendingEdits,0);
});

test("本机文件夹偏好按首次打开的工作区合并一次，其他工作区补缺，新增工作区和新标签同步", () => {
  const workspaces = [{id:"a"},{id:"b"},{id:"c"}];
  const groups = [{id:"same"},{id:"first"},{id:"last"}];
  const library = {groups,groupAliases:{a:{one:"same",two:"first"},b:{x:"same"},c:{three:"last"}}};
  const defaults = "easy-baton-default-group:", expansion = "easy-baton-sidebar-project-expansion:";
  const devices = [storage(),storage()];
  for (const local of devices) {
    local.setItem(defaults+"a","two");
    local.setItem(defaults+"b","x");
    local.setItem(expansion+"a",JSON.stringify({"group:one":true,"group:two":false,__pinned__:true}));
    local.setItem(expansion+"b",JSON.stringify({"group:x":false,__tasks__:false}));
    local.setItem(expansion+"c",JSON.stringify({"group:three":true}));
  }
  const first = createGroupPreferences(devices[0]), other = createGroupPreferences(devices[1]);
  first.sync({workspaceId:"b",workspaces},library);
  other.sync({workspaceId:"a",workspaces},library);
  assert.deepEqual(first.read(),{defaultId:"same",expanded:{same:false,first:false,last:true}});
  assert.deepEqual(other.read(),{defaultId:"first",expanded:{same:true,first:false,last:true}});
  const newTab = createGroupPreferences(devices[0]);
  const added = {workspaceId:"new",workspaces:[...workspaces,{id:"new"}]};
  newTab.sync(added,library);
  assert.deepEqual(newTab.read(),first.read());
  newTab.setExpanded("same",true);
  first.setExpanded("last",false);
  newTab.setDefault("last");
  assert.deepEqual(first.read(),{defaultId:"last",expanded:{same:true,first:false,last:false}});
  assert.equal(other.read().expanded.last,true);
  assert.equal(other.read().defaultId,"first");
  first.sync(added,{groups:groups.slice(0,-1)});
  const reloaded = createGroupPreferences(devices[0]);
  reloaded.sync({workspaceId:"a",workspaces},{...library,groups:groups.slice(0,-1)});
  assert.deepEqual(reloaded.read(),{defaultId:"",expanded:{same:true,first:false}});
  reloaded.setDefault("first");
  reloaded.setDefault("");
  first.sync({workspaceId:"b",workspaces},library);
  assert.equal(first.read().defaultId,"");
  assert.equal(devices[0].getItem(defaults+"b"),"x");
  assert.equal(devices[0].getItem(expansion+"b"),JSON.stringify({"group:x":false,__tasks__:false}));
});

test("保存失败仍能读取或清空最新内容，恢复写入后取消待保存标记", () => {
  for (const value of ["甲","乙","草稿\n第二行",null]) {
    let warnings = 0, writable = false;
    const disk = storage();
    const save = (key,text) => {
      if (!writable) throw new Error("quota");
      disk.setItem(key,text);
    };
    disk.setItem("a","before");
    const buffer = createBufferedStorage({getItem:disk.getItem,setItem:save,removeItem:key => save(key,"")}, () => warnings++);
    for (const text of ["first",value]) {
      assert.equal(buffer.write("a",text),false);
      assert.equal(buffer.read("a"),text);
      assert.equal(buffer.hasPending(),!!text);
    }
    assert.equal(warnings,1);
    writable = true;
    assert.equal(buffer.write("a","ok"),true);
    assert.equal(disk.getItem("a"),"ok");
    assert.equal(buffer.hasPending(),false);
  }
});

test("最新一轮查询生效，侧栏只折叠普通分组且不改动原顺序", () => {
  const gate = createLatestRequestGate();
  for (let n=0; n<=12; n++) {
    const pending = Array.from({length:n}, () => gate.next());
    assert.deepEqual(pending.reverse().filter(gate.isCurrent),n ? [pending[0]] : []);
    const threads = Object.freeze(Array.from({length:n},(_,i) => i));
    for (const key of ["__pinned__","__tasks__","folder"]) for (const all of [false,true]) {
      const {canExpand,rows} = sidebarThreadView({key,threads},all);
      assert.equal(canExpand,key==="folder" && n>4);
      assert.deepEqual(rows,key==="folder" && !all ? threads.slice(0,4) : threads);
    }
  }
});

test("刷新侧栏时，置顶和跨页的相同编号只取最新一条，临时行保留到首次出现或空闲超时", () => {
  const rows = Array.from({length:5},(_,id) => ({id, name:"最新"+id}));
  for (let mask=0;mask<32;mask++) for (const now of [9,10,11]) for (const active of [true,false]) {
    const previous = new Map(rows.map(({id}) => [id,{id,pendingListUntil:10,status:{type:active ? "active" : "idle"}}]));
    const page = rows.filter(row => mask>>row.id & 1);
    const next = threadIndex(previous,page,[...page.map(({id}) => ({id})),{id:5}],now);
    const missing = rows.filter(row => !page.includes(row) && (active || now<10));
    assert.deepEqual([...next.keys()],[...missing,...page,{id:5}].map(r => r.id));
    for (const row of page) assert.equal(next.get(row.id),row);
    for (const row of missing) assert.equal(next.get(row.id),previous.get(row.id));
    assert.equal(previous.size,rows.length);
  }
});

test("从版本树任一节点都能找到整棵树，删除父对话后子树独立", () => {
  // 在编号 0..5 中，每个节点可独立成根或选择任一较早的父节点。
  function visit(roots,edges) {
    const id = roots.length;
    if (id===6) {
      for (let start=0; start<id; start++) {
        const expected = [{id:roots[start]},...edges.filter(row => roots[row.id]===roots[start])];
        assert.deepEqual(branchFamily(edges,start),expected);
      }
      return;
    }
    visit([...roots,id],edges);
    for (let parent=0; parent<id; parent++) visit([...roots,roots[parent]],[...edges,{id,parent}]);
  }
  visit([],[]);
});

// 1b24292 / 129cc2a
const models = ["M","N"].map(model => ({
  model, defaultReasoningEffort:"low", supportedReasoningEfforts:["low","high"].map(reasoningEffort => ({
    reasoningEffort,modelId:model+"-"+reasoningEffort
  }))
}));
const choices = models.flatMap(({model,supportedReasoningEfforts}) =>
  supportedReasoningEfforts.map(({reasoningEffort:effort}) => ({model,effort})));

test("忽略旧模型编号和旧全局设置，只补传服务端缺少且本机支持的会话偏好", () => {
  const disk = storage();
  disk.setItem("easy-baton-model","N");
  disk.setItem("easy-baton-effort:M","high");
  const defaults = {model:"M",effort:"low",efforts:["low","high"]};
  assert.deepEqual(selectModelState(models,"N-high"),defaults);
  for (const id of [null,"A"]) {
    assert.deepEqual(createModelPreferences(disk).load(models,id),{...defaults,syncMissing:false});
  }
  for (const local of choices) for (const remote of choices) {
    const prefs = createModelPreferences(storage());
    prefs.save("A",local,{manual:true});
    assert.deepEqual(prefs.load(models,"A"),{...local,efforts:defaults.efforts,syncMissing:true});
    assert.deepEqual(prefs.load(models,"B"),{...defaults,syncMissing:false});
    assert.deepEqual(prefs.load(models,null),{...local,efforts:defaults.efforts,syncMissing:false});
    assert.equal(prefs.load(models,"A",{model:local.model}).syncMissing,false);
    const shared = {model:remote.model,effortByModel:{[remote.model]:remote.effort}};
    assert.deepEqual(prefs.load(models,"A",{shared}),{...remote,efforts:defaults.efforts,syncMissing:false});
    prefs.save("A",{...local,effort:"unsupported"});
    assert.equal(prefs.load(models,"A").syncMissing,false);
    prefs.remove("A");
    assert.equal(prefs.load(models,"A").syncMissing,false);
  }
});

function sessionLibrary(t) {
  const dataDir = mkdtempSync(join(tmpdir(),"easy-codex-library-"));
  t.after(() => rmSync(dataDir,{recursive:true,force:true}));
  const events = [];
  const open = () => createLibrary({dataDir,getSharedTemplates:() => [],broadcast:event => events.push(event)});
  return {open,events};
}

test("管理端按工作区同步移除和恢复，其他浏览器的旧记录只补缺", t => {
  const {open,events} = sessionLibrary(t);
  const lib = open(), path = "/projects/甲", project = "project:abc";
  const change = (key,label) => lib.update({action:"workspace/visibility",key,label});
  const legacy = {action:"workspace/import",entries:[[path,"旧甲"],[project,"旧乙"],["/other","丙"]]};
  assert.deepEqual(lib.snapshot().workspaceVisibility,{});
  lib.update({action:"pin",threadId:"topic"});
  change(path,"甲");
  change(project,"乙");
  assert.deepEqual(events.at(-1).workspaceVisibility,{[path]:"甲",[project]:"乙"});
  change(path,null);
  lib.update(legacy);
  const restored = open();
  assert.deepEqual(restored.snapshot({includeModels:true}).workspaceVisibility,{[path]:null,[project]:"乙","/other":"丙"});
  assert.deepEqual(events.at(-1),restored.snapshot());
  assert.deepEqual(restored.snapshot().pins,["topic"]);
  const count = events.length;
  restored.update(legacy);
  restored.update({action:"workspace/visibility",key:path,label:null});
  for (const key of ["__pinned__","__tasks__","project:","relative"]) assert.throws(() => change(key,"无效"),/工作区/);
  assert.equal(events.length,count);
});

test("跨设备设置按会话独立递增，重复或补传写入不覆盖新值，过期组合不能发送", t => {
  const {open,events} = sessionLibrary(t);
  const lib = open();
  let i = 0;
  for (const first of choices) for (const second of choices) {
    const threadId = "thread-"+i++;
    const save = (choice,ifMissing) => lib.update({action:"model",threadId,...choice,ifMissing});
    const before = events.length;
    const old = save(first);
    assert.equal(old.revision,1);
    const latest = save(second);
    const revision = first===second ? 1 : 2;
    assert.equal(latest.revision,revision);
    assert.deepEqual(save(first,true),latest);
    assert.deepEqual(save(second),latest);
    assert.equal(events.length-before,revision);
    assert.equal(events.at(-1).threadId,threadId);
    const synced = open();
    for (const turn of choices) {
      if (turn===second) synced.checkTurnModel(threadId,turn);
      else assert.throws(() => synced.checkTurnModel(threadId,turn),/已变更/);
    }
    const saved = synced.snapshot({includeModels:true}).threadModels;
    assert.equal(Object.keys(saved).length,i);
    assert.deepEqual(saved[threadId],latest);
    assert.equal(synced.snapshot().threadModels,undefined);
  }
  lib.forget("thread-0");
  assert.equal(open().snapshot({includeModels:true}).threadModels["thread-0"],undefined);
  assert.equal(events.at(-1).preference,null);
});
