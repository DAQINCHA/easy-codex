import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTeamRuntime } from "../lib/team/runtime.js";
import { runTeamGroups } from "../scripts/team-groups.js";
import { teamGroupReorder } from "../public/app/ui/core.js";
import { uploadReference } from "../public/shared/upload-path.js";

function setup(t, count, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"easy-codex-team-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const dataDir = join(root,"web");
  const workspaces = Array.from({length:count}, (_,i) => {
    const path = join(root,"project"+i);
    return {id:createHash("sha256").update(path).digest("hex"),path,name:"项目"+i};
  });
  const settings = {enabled:true, workspaces, defaultId:workspaces[0].id};
  const open = () => createTeamRuntime({
    dataDir, settings, workspaceAvailable:() => true, getSharedTemplates:() => [],
    broadcast() {}, revoke() {}, ...options
  });
  return {open, settings, workspaces, dataDir};
}

// 47145a7 / 2f81cde / 2ca978f. Route a mix of team and personal events.
test("所有事件只归一个工作区，取消共享和重启都不会把团队会话变成个人会话", t => {
  const measure = process.env.EASY_CODEX_MEASURE === "1";
  for (const count of measure ? [1,32,256] : [1,2,7]) {
    const {open,settings,workspaces} = setup(t,count);
    const team = open();
    assert.deepEqual(team.rpc(team.get(workspaces[0].id),"model/list",{cwd:"/outside",limit:500,model:"custom"}),{});
    const entries = workspaces.map(({id},i) => ["thread-"+i,id]);
    for (const [key,id] of entries) team.get(id).library.register(key);
    const mixed = entries.flatMap((entry,i) => [entry, ["personal-"+i,""]]);
    const events = Array.from({length:measure ? 50000 : 150}, (_,i) => mixed[i%mixed.length]);
    const start = performance.now();
    const actual = events.map(([key]) => team.byThread(key));
    const ms = performance.now()-start;
    assert.deepEqual(actual,events.map(([,id]) => id));
    if (measure) t.diagnostic(JSON.stringify({count,events:events.length,ms}));
    team.configure({...settings, enabled:false});
    const restored = open();
    for (const [key,id] of entries) {
      assert.equal(team.byThread(key),id);
      assert.equal(team.get(id),null);
      assert.equal(restored.byThread(key),id);
      const owner = restored.get(id);
      const thread = {id:key, cwd:owner.path};
      assert.equal(restored.visible(null,thread),false);
      assert.equal(restored.visible(owner,thread),true);
      assert.equal(restored.visible(owner,{...thread,ephemeral:true}),false);
      assert.equal(restored.visible(owner,{...thread,cwd:owner.path+"-other"}),false);
      restored.get(id).library.forget(key);
      assert.equal(restored.byThread(key),"");
    }
  }
});

test("分支继承原工作区和权限，拒绝跨区读写，删除父对话不连带删除分支", async t => {
  for (const kind of ["branch","retry","edit"]) {
    const turns = [{id:"t1"}, {id:"t2"}, {id:"t3"}];
    const {open,workspaces:[a,b]} = setup(t,2,{request:async (method,p) => {
      if (method === "thread/read") return {thread:{cwd:a.path,turns}};
      assert.equal(method,"thread/fork");
      assert.equal(p.lastTurnId,kind === "branch" ? "t2" : "t1");
      return {thread:{id:"child",turns:turns.slice(0,kind === "branch" ? 2 : 1)}};
    }});
    const team = open(), first = team.get(a.id).library, second = team.get(b.id).library;
    const {id} = first.update({action:"group/create",name:"项目"});
    first.register("source",id);
    const permission = {action:"permission",threadId:"source",mode:"full-access",revision:0};
    const threadPermission = first.update(permission);
    const fork = {threadId:"source",turnId:"t2",kind};
    await assert.rejects(first.fork(fork),/刷新/);
    const child = await first.fork({...fork,threadPermission});
    assert.equal(child.threadPermission.mode,"full-access");
    assert.throws(() => second.update({action:"permission/read",threadId:"child"}),/工作区/);
    assert.throws(() => second.update({...permission,threadId:"child",mode:"default",revision:child.threadPermission.revision}),/工作区/);
    first.update({...permission,mode:"default",revision:threadPermission.revision});
    assert.equal(team.byThread("child"),a.id);
    assert.equal(first.snapshot().byThread.child,id);
    assert.throws(() => second.register("child"),/同一会话/);
    assert.equal(second.owns("child"),false);
    first.forget("source");
    for (const runtime of [team,open()]) {
      assert.equal(runtime.byThread("source"),"");
      assert.equal(runtime.byThread("child"),a.id);
      const shared = runtime.get(a.id).library.snapshot({includeModels:true});
      assert.deepEqual(shared.threadPermissions,{child:child.threadPermission});
    }
  }
});

// Group operations may move a thread but must never change its workspace.
test("任意两个文件夹相互移位只改变顺序，删除文件夹保留会话归属", t => {
  const {open,workspaces:[a,b]} = setup(t,2);
  const team = open(), library = team.get(a.id).library;
  assert.equal(library.snapshot().workspaceVisibility,undefined);
  for (const action of ["workspace/visibility","workspace/import"]) {
    assert.throws(() => library.update({action,key:a.path,label:a.name,entries:[[a.path,a.name]]}),/管理员/);
  }
  const ids = Array.from({length:5}, (_,i) => {
    const {id} = library.update({action:"group/create",name:"文件夹"+i});
    library.register("topic-"+i,id);
    return id;
  });
  const original = library.snapshot().byThread;
  for (const from of ids) for (const to of ids) {
    const {groups} = library.snapshot(), expected = groups.map(x => x.id);
    const change = teamGroupReorder(groups, from, to);
    if (from === to) { assert.equal(change,null); continue; }
    const index = expected.indexOf(to);
    expected.splice(expected.indexOf(from),1);
    expected.splice(index,0,from);
    library.update(change);
    assert.deepEqual(library.snapshot().groups.map(x => x.id),expected);
    assert.deepEqual(library.snapshot().byThread,original);
  }
  for (const id of ids) library.update({action:"group/delete",id,scope:"team"});
  for (const key of Object.keys(original)) {
    assert.equal(library.snapshot().byThread[key],"");
    assert.equal(team.byThread(key),a.id);
    assert.throws(() => team.assertThread(team.get(b.id),key),/工作区/);
  }
});

test("团队文件夹随工作区增减实时同步，移动、置顶、删除都不串对话", t => {
  for (const count of [1,3,7]) {
    const updates = new Map();
    const {open,settings,workspaces} = setup(t,count+1,{broadcast:(message,id) => updates.set(id,message)});
    const added = workspaces.at(-1);
    settings.workspaces = workspaces.slice(0,-1);
    const team = open(), first = team.get(workspaces[0].id).library;
    const {id} = first.update({action:"group/create",name:"设计"});
    assert.equal(updates.has(added.id),false);
    settings.workspaces = workspaces;
    team.configure(settings);
    const last = team.get(added.id).library;
    assert.deepEqual(last.snapshot().groups,[{id,name:"设计"}]);
    for (const [i,entry] of workspaces.entries()) {
      const space = team.get(entry.id), threadId = "topic-"+i;
      assert.equal(team.rpc(space,"thread/start",{groupId:id}).cwd,entry.path);
      space.library.register(threadId,id);
      space.library.update({action:"pin",threadId});
    }
    updates.clear();
    last.update({action:"group/rename",id,name:"策划"});
    assert.equal(updates.size,workspaces.length);
    for (const [i,entry] of workspaces.entries()) {
      const message = updates.get(entry.id);
      assert.deepEqual(message.groups,[{id,name:"策划"}]);
      assert.deepEqual(message.byThread,{["topic-"+i]:id});
      assert.deepEqual(message.pins,["topic-"+i]);
    }
    assert.throws(() => first.update({action:"group/create",name:"策划"}));
    const next = last.update({action:"group/create",name:"素材",threadId:"topic-"+count}).id;
    assert.equal(last.snapshot().byThread["topic-"+count],next);
    first.update({action:"group/reorder",id:next,targetId:id,after:false});
    assert.deepEqual(last.snapshot().groups.map(row=>row.id),[next,id]);
    assert.throws(() => last.update({action:"group/move",id:next,threadId:"topic-0"}),/工作区/);
    updates.clear();
    last.update({action:"group/move",id,threadId:"topic-"+count});
    assert.deepEqual([...updates.keys()],[added.id]);
    assert.throws(() => first.update({action:"group/delete",id}));
    first.update({action:"group/delete",id,scope:"team"});
    assert.throws(() => team.rpc(team.get(added.id),"thread/start",{groupId:id}),/文件夹/);
    const fresh = last.update({action:"group/create",name:"策划"});
    assert.notEqual(fresh.id,id);
    for (const run of [team,open()]) for (const [i,entry] of workspaces.entries()) {
      const snapshot = run.get(entry.id).library.snapshot();
      const threadId = "topic-"+i;
      assert.deepEqual(snapshot.groups.map(row=>row.id),[next,fresh.id]);
      assert.deepEqual(snapshot.byThread,{[threadId]:""});
      assert.deepEqual(snapshot.pins,[threadId]);
      assert.equal(run.byThread(threadId),entry.id);
    }
  }
});

test("共用目录先预览再合并，同名不同编号、同编号不同名、离线导入和已撤销工作区互不覆盖", t => {
  const {open,settings,workspaces,dataDir} = setup(t,4);
  const env = process.env;
  process.env = {HOME:dataDir};
  t.after(() => { process.env = env; });
  const [a,b,c,removed] = workspaces;
  settings.workspaces = [a,b,c];
  settings.defaultId = b.id;
  const dir = entry => join(dataDir,"team","workspaces",entry.id);
  const file = entry => join(dir(entry),"webui-library.json");
  const catalog = join(dataDir,"team","groups.json");
  const before = workspaces.map((entry,i) => {
    mkdirSync(dir(entry),{recursive:true});
    const groups = [{id:"same-"+i,name:"公共"},{id:"collision",name:entry.name}];
    const byThread = {["t"+i]:groups[0].id,["u"+i]:groups[1].id};
    const source = JSON.stringify({groups,byThread,branches:[],pins:["t"+i]});
    writeFileSync(file(entry),source);
    return source;
  });
  writeFileSync(join(dataDir,"team-access.json"),JSON.stringify({...settings,enabled:false,revision:1}));
  writeFileSync(join(dir(removed),"webui-import.json"),JSON.stringify({id:"hidden",threads:[
    {threadId:"revoked",groupName:"仅撤销区"}
  ]}));
  const old = runTeamGroups(["plan"],dataDir);
  writeFileSync(join(dir(c),"webui-import.json"),JSON.stringify({id:"batch",threads:[
    {threadId:"incoming",groupName:"补录"},{threadId:"extra",groupName:"公共"}
  ]}));
  assert.throws(() => runTeamGroups(["apply",old.token],dataDir));
  assert.throws(open,/team-groups/);
  const {token,catalog:preview} = runTeamGroups(["plan"],dataDir);
  assert.ok(token);
  assert.equal(existsSync(catalog),false);
  assert.deepEqual(preview.groups.map(row=>row.name),["公共",b.name,a.name,c.name,"补录"]);
  assert.equal(new Set(preview.groups.map(row=>row.id)).size,5);
  assert.equal(preview.legacyIds[removed.id],undefined);
  runTeamGroups(["apply",token],dataDir);
  assert.deepEqual(JSON.parse(readFileSync(catalog,"utf8")),preview);
  for (const [i,entry] of workspaces.entries()) assert.equal(readFileSync(file(entry),"utf8"),before[i]);
  const runtime = open(), common = preview.groups[0].id;
  assert.equal(runtime.byThread("t3"),removed.id);
  assert.equal(runtime.byThread("revoked"),removed.id);
  assert.equal(runtime.visible(null,{id:"revoked"}),false);
  assert.equal(runtime.get(removed.id),null);
  for (const [i,entry] of settings.workspaces.entries()) {
    const view = runtime.get(entry.id).library.snapshot({includeModels:true});
    assert.deepEqual(view.groups,preview.groups);
    assert.equal(view.byThread["t"+i],common);
    assert.equal(view.byThread["u"+i],view.groups.find(row=>row.name===entry.name).id);
    assert.equal(view.groupAliases[entry.id]["same-"+i],common);
    assert.equal(view.groupAliases[removed.id],undefined);
  }
  const imported = runtime.get(c.id).library;
  assert.equal(imported.snapshot().byThread.incoming,preview.groups.at(-1).id);
  assert.equal(imported.snapshot().byThread.extra,common);
  imported.update({action:"group/rename",id:common,name:"改名"});
  runtime.configure({...settings,workspaces:[b,c]});
  assert.equal(imported.snapshot({includeModels:true}).groupAliases[a.id],undefined);
  imported.update({action:"group/delete",scope:"team",id:common});
  const saved = readFileSync(catalog,"utf8");
  runTeamGroups(["apply",token],dataDir);
  assert.equal(readFileSync(catalog,"utf8"),saved);
  const reload = open();
  for (const [i,entry] of settings.workspaces.entries()) {
    const view = reload.get(entry.id).library.snapshot();
    assert.equal(view.byThread["t"+i],"");
    assert.equal(view.groups.length,4);
    assert.deepEqual(view.pins,["t"+i]);
  }
  assert.equal(reload.get(c.id).library.snapshot().byThread.extra,"");
  assert.equal(readFileSync(file(removed),"utf8"),before.at(-1));
  reload.configure({...settings,workspaces});
  const sharedAgain = reload.get(removed.id).library.snapshot();
  assert.equal(sharedAgain.byThread.t3,"");
  assert.equal(sharedAgain.groups.find(row=>row.id===sharedAgain.byThread.revoked).name,"仅撤销区");
});

test("三代上传路径按工作区映射，拒绝其他来源，重复迁移结果不变", () => {
  const spaces = ["","a".repeat(64),"b".repeat(64)];
  const origins = ["codex-webui/data","easytell-ui/data/codex","easy-codex/data","data/pi","data/agy","other"];
  for (const slash of ["/","\\"]) for (const origin of origins) {
    for (const source of spaces) for (const target of spaces) {
      const path = source ? "/team/workspaces/"+source : "";
      const dest = target ? "/team/workspaces/"+target : "";
      const name = "attachment-ABC123/演示 图(1).jpg";
      const input = ("/old/"+origin+path+"/uploads/"+name).replaceAll("/",slash);
      const uploads = ("/new/custom"+dest+"/uploads").replaceAll("/",slash);
      const migrated = uploadReference(input,target,uploads);
      if (source !== target || !origin.endsWith("/data") && !origin.endsWith("/codex")) assert.equal(migrated,null);
      else {
        assert.equal(migrated,uploads+slash+name.replaceAll("/",slash));
        assert.equal(uploadReference(migrated,target,uploads),migrated);
      }
    }
  }
  assert.equal(uploadReference("/data/uploads/attachment-123456/..","","/new/uploads"),null);
  assert.equal(uploadReference("/project/image.png","","/new/uploads"),undefined);
});
