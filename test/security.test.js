import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { backupTeamSettings, createTeamAccess } from "../lib/team/access.js";
import { createApplication } from "../lib/application.js";
import { createTemplateStore } from "../lib/threads/library.js";
import { checkAgentSetting, childEnvironment, copyTypes, privateDirectory, reservedRoots, setting, webData } from "../lib/config.js";
import { createAdminLogin } from "../lib/security/password-store.js";
import { checkBrowserRpc, entranceError, createStoredPassword, createPasswordSession, isRequestAuthorized, passwordSessionCookie } from "../lib/security/server-security.js";

const appRoot = resolve(import.meta.dirname,"..");
function isolated(t) {
  const root = mkdtempSync(join(tmpdir(),"easy-codex-entry-"));
  const original = process.env;
  process.env = {HOME:root};
  t.after(() => {
    process.env = original;
    rmSync(root,{recursive:true,force:true});
  });
  return root;
}

test("只接受单个 Codex 入口，旧书签和重复的工作区参数不能串台", t => {
  isolated(t);
  checkAgentSetting();
  process.env.EASY_CODEX_AGENT = "codex";
  checkAgentSetting();
  for (const invalid of [""," ","both","pi","agy","codex,pi","codex,codex","codex,","unknown","admin"]) {
    process.env.EASY_CODEX_AGENT = invalid;
    assert.throws(checkAgentSetting,/EASY_CODEX_AGENT.*仅支持 codex/);
  }
  for (const team of [true,false]) {
    for (const query of ["","agent=codex","workspace=abc","workspace=abc&agent=codex"]) {
      assert.equal(entranceError(new URLSearchParams(query),team),0);
    }
    for (const query of ["agent=pi","agent=","agent=agy"]) {
      assert.equal(entranceError(new URLSearchParams(query),team),team ? 403 : 404);
    }
    for (const query of ["agent=codex&agent=codex","workspace=a&workspace=b","agent=pi&agent=codex"]) {
      assert.equal(entranceError(new URLSearchParams(query),team),400);
    }
  }
});

test("旧目录单独存在或与新文件并存都要先迁移，不解析旧密码", t => {
  const root = isolated(t), old = join(root,"codex");
  mkdirSync(old);
  writeFileSync(join(old,"login.json"),"invalid");
  assert.throws(() => createAdminLogin(root),/codex.*EASY_CODEX_DATA_DIR.*迁移/);
  writeFileSync(join(root,"login.json"),JSON.stringify(createStoredPassword("test-only-password")));
  assert.throws(() => createAdminLogin(root),/迁移/);
  process.env.EASY_CODEX_PASSWORD = "test-only";
  assert.throws(() => createAdminLogin(root),/迁移/);
});

test("初装使用默认模板，只有旧模板时提示迁移，新文件允许空列表", t => {
  const root = isolated(t);
  const row = {id:"one",text:"测试",title:"模板",command:"one"};
  const fresh = createTemplateStore(root);
  assert.ok(fresh.list().length);
  writeFileSync(join(root,"webui-library.json"),JSON.stringify({templates:[row]}));
  assert.throws(() => createTemplateStore(root),/迁移到 templates.json/);
  writeFileSync(join(root,"templates.json"),"[]");
  assert.deepEqual(createTemplateStore(root).list(),[]);
  createTemplateStore(root).replace([row]);
  assert.deepEqual(createTemplateStore(root).list(),[row]);
});

test("顶层登录与团队签名重新打开后有效，旧团队字段和未授权设置拒绝使用", async t => {
  const base = isolated(t), root = join(base,"web");
  mkdirSync(root);
  const password = createStoredPassword("test-only-password");
  writeFileSync(join(root,"login.json"),JSON.stringify(password));
  const admin = createAdminLogin(root);
  assert.equal(admin.managedPasswordPath,join(root,"login.json"));
  assert.deepEqual(admin.managedPassword,password);
  const save = data => writeFileSync(join(root,"team-access.json"),JSON.stringify(data));
  save({revision:1,enabled:true,workspaces:[],session:"old",password});
  const open = () => createTeamAccess({dataDir:root,admin,listeners:[],listen:async () => []});
  const team = open();
  team.bindWorkspace(path => path,[root],() => {});
  assert.ok(team.allows());
  assert.equal(team.secret(),admin.secret+".old");
  const cookie = passwordSessionCookie(createPasswordSession(team.secret()).token,{team:true,agent:"codex"});
  const folder = join(base,"project");
  mkdirSync(folder);
  await team.update({action:"add",path:folder,revision:1});
  const stored = JSON.parse(readFileSync(join(root,"team-access.json"),"utf8"));
  assert.deepEqual(Object.keys(stored).sort(),["defaultId","enabled","password","revision","session","workspaces"]);
  team.close();
  const reopened = open();
  assert.equal(reopened.secret(),admin.secret+".old");
  assert.ok(isRequestAuthorized({cookie,team:true,agent:"shared",accessToken:reopened.secret()}));
  reopened.close();
  for (const legacy of [{loginSource:"codex"},{spaces:{codex:{workspaces:[]}}},{allowed:["codex"]}]) {
    save({...stored,...legacy});
    assert.throws(() => backupTeamSettings(root),/迁移/);
  }
  save({...stored,allowed:["pi"]});
  const blocked = open();
  blocked.bindWorkspace(path => path,[root],() => {});
  assert.equal(blocked.allows(),false);
  assert.equal(blocked.secret(),null);
  await assert.rejects(blocked.update({action:"disable",revision:stored.revision}),/未授权/);
  blocked.close();
});

test("旧设置单独出现时只提示变量名，同名新设置含空值时仍优先", t => {
  isolated(t);
  for (const name of ["AGENT","DATA_DIR","HOST","LISTEN","PORT","CODEX_BIN","CODEX_CWD","PASSWORD","ACCESS_TOKEN"]) {
    const key = "EASY_CODEX_" + name;
    for (const old of ["EASYTELL_" + name,"BATON_" + name]) {
      process.env[old] = "test-only";
      assert.throws(() => setting(name),{message:`${old} 已停用，请改用 ${key}`});
      delete process.env[old];
    }
    Object.assign(process.env,{["BATON_"+name]:"old",["EASYTELL_"+name]:"old",[key]:"current"});
    assert.equal(setting(name),"current");
    process.env[key] = "";
    assert.equal(setting(name),"");
  }
});

test("管理员密码保留当前配置优先级，旧密码不能退回无密码登录，子进程不接收凭据", t => {
  const root = isolated(t);
  Object.assign(process.env,{BATON_PI_PASSWORD:"one",PI_PASSWORD:"legacy",CODEX_WEBUI_PASSWORD:"old"});
  assert.equal(createAdminLogin(root).secret,null);
  process.env.EASYTELL_CODEX_PASSWORD = "old";
  assert.throws(() => createAdminLogin(root),/改用 EASY_CODEX_CODEX_PASSWORD/);
  process.env.EASY_CODEX_CODEX_PASSWORD = "current";
  assert.equal(createAdminLogin(root).secret,"current");
  process.env.BATON_PASSWORD = "old-shared";
  assert.throws(() => createAdminLogin(root),/改用 EASY_CODEX_PASSWORD/);
  process.env.EASY_CODEX_PASSWORD = "shared";
  assert.equal(createAdminLogin(root).secret,"shared");
  assert.deepEqual(childEnvironment(),{HOME:root});
});

test("登录只属于对应入口，团队不借用管理员身份，过期即失效", () => {
  const secret = "test-only";
  const {token,expiresAt} = createPasswordSession(secret,{now:1,ttlMs:20});
  for (const team of [false,true]) for (const agent of ["shared","admin","codex"]) {
    const cookie = passwordSessionCookie(token,{team,agent,secure:true}).split(";")[0];
    for (const same of [true,false]) for (const time of [1,expiresAt-1,expiresAt]) {
      const request = {team,agent:same ? agent : "other",cookie,accessToken:secret,now:time,hostHeader:"example.org"};
      assert.equal(isRequestAuthorized(request),same && time<expiresAt);
      assert.equal(isRequestAuthorized({...request,team:!team}),false);
      assert.equal(isRequestAuthorized({...request,fetchSite:"cross-site"}),false);
    }
  }
});

test("原生库和私密目录受保护，备份仅收录个人与团队业务数据", () => {
  const env = {HOME:appRoot, CODEX_HOME:join(appRoot,"native"), PI_CODING_AGENT_SESSION_DIR:join(appRoot,"old")};
  assert.deepEqual(reservedRoots(env),[env.CODEX_HOME,join(appRoot,".pi","agent"),env.PI_CODING_AGENT_SESSION_DIR]);
  for (const name of [".codex",".pi",".easy-pi",".gemini"]) {
    assert.ok(privateDirectory(name));
    assert.ok(privateDirectory(name.toUpperCase()));
  }
  for (const target of [webData,webData.team.workspaces("a".repeat(64))]) {
    assert.equal(target["webui-library.json"],"library");
    assert.equal(target["webui-import.json"],"import");
    assert.equal(target.uploads("attachment-Ab19C0")("test.png"),"upload");
    assert.equal(target.uploads("attachment-"),false);
  }
  for (const n of [0,1,63,65,128]) assert.equal(webData.team.workspaces("a".repeat(n)),false);
  for (const key of ["codex","pi","agy"]) assert.ok(!Object.hasOwn(webData,key));
  assert.equal(webData["templates.json"],"templates");
  assert.equal(webData["login.json"],"credential");
  assert.equal(webData["team-access.json"],"team");
  for (const key of ["credential","team"]) assert.ok(!Object.hasOwn(copyTypes,key));
});

test("Codex 网页只开放白名单操作，团队不能退出账号，队列拒绝旧版重试", () => {
  for (const team of [true,false]) {
    for (const method of ["host/thread/fork","turn/steer","thread/archive","thread/delete","host/skills","account/rateLimits/read"]) {
      assert.deepEqual(checkBrowserRpc(method,{},team),{});
    }
    for (const method of ["host/modelQuota","host/thread/tree","host/thread/navigate","unknown/action","constructor"]) {
      assert.throws(() => checkBrowserRpc(method,{},team),{code:"unknown_method"});
    }
    for (const turn of [{collaborationMode:{mode:"plan"}},{sandbox:"read-only"},{input:[{type:"skill"}]}]) {
      assert.equal(checkBrowserRpc("turn/start",turn,team),turn);
      assert.equal(checkBrowserRpc("host/queue",{action:"add",turn},team).turn,turn);
    }
    for (const name of ["piRetry","branchRetry"]) {
      assert.throws(() => checkBrowserRpc("turn/start",{[name]:true},team));
      assert.throws(() => checkBrowserRpc("host/queue",{turn:{[name]:true}},team));
    }
    assert.throws(() => checkBrowserRpc("turn/steer",{collaborationMode:{mode:"plan"}},team));
  }
  assert.throws(() => checkBrowserRpc("account/logout",{},true));
  assert.deepEqual(checkBrowserRpc("account/logout",{},false),{});
});

// Exercise real request handlers with isolated, unconnected adapters. The measured
// interval includes authorization, path resolution, cache lookup and response construction.
test("各入口登录页和主页面分开，静态资源内容、压缩、版本与条件请求一致", async t => {
  const measure = setting("MEASURE") === "1";
  const root = isolated(t);
  process.env.EASY_CODEX_PASSWORD = "test-only";
  const dataDir = join(root,"web");
  mkdirSync(dataDir);
  const admin = createAdminLogin(dataDir), templates = createTemplateStore(dataDir);
  let workspace, configure;
  const teamAccess = {initial:() => ({enabled:false,workspaces:[]}),
    bindWorkspace(resolve,roots,notify) { workspace = resolve; configure = notify; },allows:() => true,
    workspaceAvailable:() => true, secret:() => "team-only"};
  const app = createApplication({appRoot:root,publicDir:join(appRoot,"public"),dataDir,admin,
    templates,listeners:[{address:"127.0.0.1"}],teamAccess});
  t.after(() => app.close());
  assert.equal(workspace(root),root);
  assert.throws(() => workspace(dataDir),/数据目录/);
  const teamCookie = passwordSessionCookie(createPasswordSession("team-only").token,{team:true,agent:"shared"});
  async function get(path,headers = {},team = false,chunks = null) {
    const req = Object.assign(Readable.from(chunks || []),{method:chunks ? "POST" : "GET",team,agent:team ? "shared" : "admin",
      headers:{host:"127.0.0.1",...headers},socket:{remoteAddress:"127.0.0.1"}});
    const res = {writeHead(status,headers) { Object.assign(this,{status,headers}); return this; }, end(body) { this.body=body; }};
    await app.handleHttp(req,res,new URL(path,"http://127.0.0.1"));
    return res;
  }
  assert.equal((await get("/api/reconnect",{},false,[])).status,200);
  assert.equal((await get("/api/reconnect",{cookie:teamCookie},true,[])).status,403);
  const login = await get("/",{},true);
  assert.doesNotMatch(login.body,/name="webui-config"|\/app\/main\.js/);
  assert.match(login.body,/src="\/app\/login.js\?v=/);
  assert.match(login.body,/href="\/icons\/icon-180\.png\?v=[a-f0-9]+"/);
  assert.match(login.body,/href="\/icons\/favicon\.svg\?v=[a-f0-9]+"/);
  for (const path of ["/app/main.js","/app/review.js","/shared/review-diff.js"]) {
    assert.equal((await get(path,{},true)).status,401,path);
  }
  for (const path of ["/icons/favicon.svg","/icons/icon-180.png","/icons/icon-192.png","/icons/icon-512.png"]) {
    assert.equal((await get(path,{},true)).status,200,path);
  }
  for (const team of [false,true]) {
    const page = await get("/index.html",{cookie:teamCookie},team);
    const config = JSON.parse(decodeURIComponent(page.body.match(/name="webui-config" content="([^"]+)"/)[1]));
    assert.equal(!!config.team,team);
    assert.ok(!("capabilities" in config) && !("entrances" in config));
    const styles = [...page.body.matchAll(/rel="stylesheet" href="([^"]+)"/g)].map(match => match[1]);
    assert.equal(styles.length,2);
    assert.match(styles[0],/^\/app\/styles\/base\.css\?v=[a-f0-9]+$/);
    assert.match(styles[1],/^\/app\/styles\/skins\.css\?v=[a-f0-9]+$/);
    const health = await get("/api/health",{cookie:teamCookie},team);
    assert.deepEqual(JSON.parse(health.body),{ok:true,agent:"codex",status:"connecting",version:"0.1.0"});
    assert.match(page.headers["cache-control"],/no-store/);
    for (const [,path] of page.body.matchAll(/(?:href|src)="(\/[^"]+\?v=[a-f0-9]+)"/g)) {
      assert.match((await get(path)).headers["cache-control"],/immutable/);
    }
  }
  const paths = ["/app/main.js","/app/styles/base.css","/app/ui/account.js","/icons/favicon.svg","/app/login.js"];
  const requests = [];
  for (const path of paths) for (const encoding of ["identity","gzip"]) {
    const headers = {"accept-encoding":encoding};
    const response = await get(path,headers);
    assert.equal(response.status,200);
    assert.equal(response.headers["content-encoding"],encoding==="gzip" ? "gzip" : undefined);
    const body = encoding==="gzip" ? gunzipSync(response.body) : response.body;
    assert.deepEqual(body,readFileSync(join(appRoot,"public",path)));
    const conditional = {...headers,"if-none-match":response.headers.etag};
    assert.equal((await get(path,conditional)).status,304);
    assert.equal((await get(path,{"if-none-match":response.headers.etag,"accept-encoding":encoding==="gzip" ? "identity" : "gzip"})).status,200);
    requests.push([path,headers],[path,conditional]);
  }
  if (!measure) {
    // 从已登录的团队入口切换，直接调用页面使用的请求处理函数，不连接 Codex。
    const workspaces = Array.from({length:4},(_,i) => ({
      id:String(i).repeat(64),name:"部门"+i,path:join(root,String(i))
    }));
    const settings = {enabled:true,workspaces,defaultId:workspaces[2].id};
    configure(settings,{});
    const change = async (workspace,params,team = true) => {
      const body = Buffer.from(JSON.stringify({id:1,method:"host/library",params}));
      const res = await get("/api/rpc?workspace="+workspace.id,{cookie:teamCookie},team,[body]);
      assert.equal(res.status,200);
      return JSON.parse(res.body);
    };
    const [a,b,c,d] = workspaces;
    for (const entry of workspaces) {
      const page = await get("/?workspace="+entry.id,{cookie:teamCookie},true);
      const config = JSON.parse(decodeURIComponent(page.body.match(/name="webui-config" content="([^"]+)"/)[1]));
      assert.equal(config.workspaceId,entry.id);
      assert.equal(config.defaultCwd,entry.path);
      assert.equal(config.workspaces.length,workspaces.length);
    }
    const create = {action:"group/create",name:"编辑"};
    const {id} = (await change(a,create)).result;
    assert.equal((await change(b,create)).type,"rpc/error");
    assert.equal((await change(b,{action:"group/rename",id,name:"剪辑"})).type,"rpc/result");
    assert.equal((await change(a,create,false)).type,"rpc/error");
    assert.equal((await change(c,{action:"group/delete",id})).type,"rpc/error");
    assert.equal((await change(d,{action:"group/delete",id,scope:"team"})).type,"rpc/result");
    configure({...settings,workspaces:workspaces.slice(1)},settings);
    assert.equal((await get("/api/rpc?workspace="+a.id,{cookie:teamCookie},true,[])).status,403);
    const auth = "/api/auth/login";
    const data = Buffer.from(JSON.stringify({password:"test-only",text:"三字节"}));
    const upload = "/api/files/upload?name=test.bin";
    const binary = {"content-type":"application/octet-stream"};
    for (let i=0; i<=data.length; i++) {
      const chunks = [data.subarray(0,i),data.subarray(i)];
      assert.equal((await get(auth,{},false,chunks)).status,200);
      if (i % 5) continue;
      const response = await get(upload,binary,false,chunks);
      assert.equal(response.status,201);
      const {path} = JSON.parse(response.body);
      assert.ok(path.startsWith(join(dataDir,"uploads")+"/"));
      assert.deepEqual(readFileSync(path),data);
    }
    assert.equal((await get(upload,{...binary,"content-length":26214401},false,[])).status,413);
    const chunks = Array(25).fill(Buffer.alloc(1024 * 1024));
    const oversized = await get(upload,binary,false,[...chunks,Buffer.alloc(1)]);
    assert.equal(oversized.status,413);
    assert.match(JSON.parse(oversized.body).error,/25 MiB/);
    assert.equal((await get(auth,{},false,[Buffer.alloc(4096,32),data])).status,401);
    assert.equal((await get(auth,{cookie:teamCookie},false,[Buffer.from("{}")])).status,401);
    assert.equal((await get(auth,{origin:"https://example.org"},false,[data])).status,401);
    for (const path of ["/app/","/.private","/missing","/%00","/app/%5Clogin.js"]) assert.equal((await get(path)).status,404);
  }
  if (measure) {
    const count = 5000, start = performance.now();
    let unchanged = 0;
    for (let i=0; i<count; i++) {
      const res = await get(...requests[i%requests.length]);
      if (res.status===304) unchanged++;
    }
    t.diagnostic(JSON.stringify({count,ms:performance.now()-start}));
    assert.equal(unchanged,count/2);
  }
});
