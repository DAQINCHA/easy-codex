import test from "node:test";
import assert from "node:assert/strict";
import { checkAgentSetting, setting } from "../lib/config/environment.js";
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createTeamAccess } from "../lib/team/access.js";
import { createApplication } from "../lib/application.js";
import { createTemplateStore } from "../lib/threads/library.js";
import { agentData, childEnvironment, privateAgentDirectory } from "../lib/config/agent-compatibility.js";
import { copyTypes, webData } from "../lib/config/web-data.js";
import { createAdminLogin } from "../lib/security/password-store.js";
import { checkBrowserRpc, entranceError, createStoredPassword, createPasswordSession, isRequestAuthorized, passwordSessionCookie } from "../lib/security/server-security.js";

const appRoot = resolve(import.meta.dirname,"..");
function isolated(t) {
  const root = mkdtempSync(join(tmpdir(),"easytell-entry-"));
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
  for (const name of ["EASY_CODEX_AGENT","EASYTELL_AGENT","BATON_AGENT"]) {
    process.env[name] = "codex";
    checkAgentSetting();
    for (const invalid of [""," ","both","pi","agy","codex,pi","codex,codex","codex,","unknown","admin"]) {
      process.env[name] = invalid;
      assert.throws(checkAgentSetting,/EASY_CODEX_AGENT.*仅支持 codex/);
    }
    delete process.env[name];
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

test("沿用 Codex 旧登录、团队签名来源和模板，共用文件优先", t => {
  const root = isolated(t), old = join(root,"codex");
  mkdirSync(old);
  const save = (dir,name,data) => writeFileSync(join(dir,name),JSON.stringify(data));
  const password = createStoredPassword("test-only-password");
  save(old,"login.json",password);
  assert.equal(createAdminLogin(root).managedPasswordPath,join(old,"login.json"));
  save(root,"login.json",password);
  const admin = createAdminLogin(root);
  assert.equal(admin.managedPasswordPath,join(root,"login.json"));
  const row = {id:"one",text:"测试",title:"模板",command:"one"};
  save(old,"webui-library.json",{templates:[row]});
  assert.deepEqual(createTemplateStore(root).list(),[row]);
  save(root,"templates.json",[]);
  assert.deepEqual(createTemplateStore(root).list(),[]);
  save(old,"team-access.json",{enabled:true,workspaces:[],session:"old",password});
  save(root,"team-access.json",{revision:1,enabled:true,allowed:["codex"],workspaces:[],loginSource:"codex"});
  const team = createTeamAccess({root,admin,listeners:[]});
  team.bindWorkspace(path => path,[root],() => {});
  assert.ok(team.allows());
  assert.equal(team.cookieKey(),"codex");
  assert.equal(team.secret(),admin.secret+".old");
  team.close();
});

test("管理员密码优先使用新配置，兼容旧登录且不传给子进程", t => {
  const root = isolated(t);
  assert.equal(createAdminLogin(root).secret,null);
  for (const key of ["BATON_PI_PASSWORD","EASYTELL_CODEX_PASSWORD"]) {
    process.env[key] = "legacy";
    assert.equal(createAdminLogin(root).secret,"legacy");
    delete process.env[key];
  }
  Object.assign(process.env,{BATON_PI_PASSWORD:"one",EASYTELL_CODEX_PASSWORD:"two",PI_PASSWORD:"legacy",CODEX_WEBUI_PASSWORD:"old"});
  assert.throws(() => createAdminLogin(root),/多套/);
  process.env.BATON_PASSWORD = "old-shared";
  assert.equal(createAdminLogin(root).secret,"old-shared");
  process.env.EASYTELL_PASSWORD = "shared";
  assert.equal(createAdminLogin(root).secret,"shared");
  process.env.EASY_CODEX_PASSWORD = "current";
  assert.equal(createAdminLogin(root).secret,"current");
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

test("停用入口仍保留历史路径保护和备份声明，账号信息不在可复制数据里", () => {
  assert.deepEqual(Object.keys(agentData).sort(),["agy","codex","pi"]);
  const env = {HOME:appRoot, CODEX_HOME:join(appRoot,"native"), PI_CODING_AGENT_SESSION_DIR:join(appRoot,"old")};
  assert.deepEqual(agentData.codex.reservedRoots(env),[env.CODEX_HOME]);
  assert.deepEqual(agentData.pi.reservedRoots(env),[join(appRoot,".pi","agent"),env.PI_CODING_AGENT_SESSION_DIR]);
  for (const name of [".codex",".pi",".easy-pi",".gemini"]) assert.ok(privateAgentDirectory(name));
  for (const [id,rule] of Object.entries(agentData)) {
    for (const name of rule.privateNames) assert.ok(privateAgentDirectory(name.toUpperCase()));
    const data = webData[id];
    for (const target of [data,data.team.workspaces("a".repeat(64))]) {
      assert.equal(target["webui-library.json"],"library");
      assert.equal(target["webui-import.json"],"import");
      assert.equal(target.uploads("attachment-Ab19C0")("test.png"),"upload");
      assert.equal(target.uploads("attachment-"),false);
    }
    for (const n of [0,1,63,65,128]) assert.equal(data.team.workspaces("a".repeat(n)),false);
    assert.ok(!Object.hasOwn(copyTypes,data["login.json"]));
    assert.ok(!Object.hasOwn(copyTypes,data["team-access.json"]));
  }
  assert.equal(webData.pi.sessions("test.jsonl"),"localSession");
  assert.equal(webData.pi.index("test.json"),"sessionIndex");
  assert.equal(webData.agy["webui-sessions.json"],"sessionIndex");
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
  const admin = createAdminLogin(root), templates = createTemplateStore(root);
  const teamAccess = {initial:() => ({enabled:false,workspaces:[]}),bindWorkspace() {},allows:() => true,
    workspaceAvailable:() => true, secret:() => "team-only"};
  const app = createApplication({appRoot:root,publicDir:join(appRoot,"public"),dataDir:join(root,"codex"),admin,
    templates,listeners:[{address:"127.0.0.1"}],teamAccess});
  t.after(() => app.close());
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
  assert.doesNotMatch(login.body,/name="webui-config"|\/app\/codex\//);
  assert.match(login.body,/src="\/app\/login.js\?v=/);
  assert.equal((await get("/app/main.js",{},true)).status,401);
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
  const paths = ["/app/main.js","/app/styles/base.css","/app/codex/account.js","/assets/icons/favicon.svg","/app/login.js"];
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
      assert.ok(path.startsWith(join(root,"codex","uploads")+"/"));
      assert.deepEqual(readFileSync(path),data);
    }
    assert.equal((await get(upload,{...binary,"content-length":26214401},false,[])).status,413);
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
