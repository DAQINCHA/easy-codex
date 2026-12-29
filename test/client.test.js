import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, workerData } from "node:worker_threads";
import { once } from "node:events";
import vm from "node:vm";
import { createLibrary } from "../lib/threads/library.js";
import { createLatestRequestGate, isNearBottom, sizePanels } from "../public/app/ui/core.js";
import { createGroupPreferences } from "../public/app/workspace/group-preferences.js";

const root = new URL("../public/",import.meta.url);
const read = file => readFileSync(new URL(file,root),"utf8");
const scripts = readdirSync(root,{recursive:true}).filter(file => file.endsWith(".js"));

// 在内存中核对静态加载顺序，避免触发浏览器启动或连接 CLI。
async function linkModules() {
  const modules = new Map();
  for (const path of scripts) {
    const identifier = new URL(path,root).href;
    modules.set(identifier,new vm.SourceTextModule(read(path),{identifier}));
  }
  function resolve(specifier,from) {
    const target = new URL(specifier,from.identifier);
    assert.ok(modules.has(target.href),from.identifier+" → "+specifier);
    return modules.get(target.href);
  }
  const main = modules.get(new URL("app/main.js",root).href);
  await main.link(resolve);
  for (const path of ["app/ui/account.js","app/composer/permissions.js","app/composer/plan.js",
    "app/review.js","shared/review-diff.js","app/threads/side-chat.js","app/threads/subagents.js","app/messages/citations.js",
    "app/workspace/group-preferences.js"]) {
    assert.equal(modules.get(new URL(path,root).href)?.status,"linked",path);
  }
  for (const [url,mod] of modules) {
    if (mod.status==="unlinked") await mod.link(resolve);
    assert.doesNotMatch(read(url),/\bimport\(/);
  }
}

// 调用侧栏菜单的真实回调，核对新对话的去向和删除前的确认范围。
async function checkTeamMenu() {
  const a = {id:"one",name:"甲"}, b = {id:"two",name:"乙"};
  const state = {library:{groups:[a,b],byThread:{old:a.id}}};
  const saved = new Map(), requests = [];
  let choose, confirmed = false;
  const imports = {
    state,config:{team:true},createGroupPreferences,
    agentStorage:{getItem:key=>saved.get(key) ?? null,setItem:(key,value)=>saved.set(key,value)},
    $:()=>({}),showSidebarMenu:(_,fn)=>{ choose = fn; },rpc:(method,params)=>requests.push([method,params]),
    toast() {},renderThreads() {}
  };
  const unused = ["icon","teamGroupReorder","captureDraft","createButton","editLabel","element","setExpanded",
    "showEmpty","dismissMenuOutside","closeWorkspaceMenu","workspaceMenuKeydown"];
  const deps = new vm.SyntheticModule([...Object.keys(imports),...unused],function() {
    for (const [key,value] of Object.entries(imports)) this.setExport(key,value);
  });
  const menu = new vm.SourceTextModule(read("app/workspace/team-groups.js"));
  await menu.link(() => deps);
  await menu.evaluate();
  const {groupMenu,teamGroups,currentFolder,groupPreferences} = menu.namespace;
  groupMenu(b);
  choose("defaultGroup");
  groupPreferences.setExpanded(b.id,false);
  assert.equal(currentFolder(),b);
  state.active = {id:"old"};
  assert.equal(currentFolder(),a);
  const rows = [...teamGroups([state.active],new Set()).values()];
  assert.deepEqual(rows.map(row=>row.id),[b.id,a.id,""]);
  assert.equal(rows[0].isDefault,true);
  assert.equal(rows[0].expanded,false);
  assert.equal(rows[0].threads.length,0);
  assert.deepEqual(rows[1].threads,[state.active]);
  assert.deepEqual(state.library.groups,[a,b]);
  globalThis.confirm = message => { assert.match(message,/所有团队工作空间/); return confirmed; };
  for (confirmed of [false,true]) {
    groupMenu(b);
    choose("removeGroup");
    assert.equal(requests.length,Number(confirmed));
  }
  delete globalThis.confirm;
  assert.deepEqual(requests,[["host/library",{action:"group/delete",id:b.id,scope:"team"}]]);
}

// 每端单独加载权限模块，保留真实菜单回调、版本判断和保存请求。
async function permissionMenu(rpc) {
  const state = {active:{id:"topic"},connected:true,account:{type:"chatgpt"},config:{},queues:new Map()};
  const options = new Map(), noop = () => {};
  const createButton = () => ({
    dataset:{},classList:{toggle:noop},setAttribute:noop,querySelector:() => ({}),
    addEventListener(type,fn) { this[type] = fn; }
  });
  const dialog = {open:false,showModal() { this.open = true; },close() { this.open = false; }};
  const nodes = {
    "#modeIcon":{}, "#modeButton":createButton(), "#confirmFullAccess":createButton(), "#fullAccessDialog":dialog,
    "#permissionMenu":{hidden:true},
    "#permissionOptions":{replaceChildren:() => options.clear(),append:b => options.set(b.dataset.permissionMode,b)}
  };
  const imports = {
    $:key => nodes[key],state,rpc,createButton,createLatestRequestGate,escapeHtml:String,icon:noop,iconSvg:noop,
    closeModelMenu:noop,setExpanded:noop,toast:noop,rememberedThreadId:null,renderQueue:noop,submitting:false,tabSelection:{getItem:noop}
  };
  const deps = new vm.SyntheticModule(Object.keys(imports),function() {
    for (const [key,value] of Object.entries(imports)) this.setExport(key,value);
  });
  const menu = new vm.SourceTextModule(read("app/composer/permissions.js"));
  await menu.link(() => deps);
  await menu.evaluate();
  menu.namespace.initPermissions();
  menu.namespace.syncPermissionControl();
  return {...menu.namespace,state,dialog,button:nodes["#modeButton"],
    choose:mode => options.get(mode).onclick(),confirm:() => nodes["#confirmFullAccess"].click()};
}

if (workerData?.permissions) {
  const events = [];
  const open = () => createLibrary({dataDir:workerData.permissions,getSharedTemplates:() => [],broadcast:event => events.push(event)});
  const library = open(), rpc = async (method,params) => {
    assert.equal(method,"host/library");
    return library.update(params);
  };
  const a = await permissionMenu(rpc), b = await permissionMenu(rpc);
  a.choose("full-access");
  assert.ok(a.dialog.open);
  assert.equal(events.length,0);
  const pending = a.confirm();
  assert.ok(a.permissionBlockReason());
  await pending;
  const full = {mode:"full-access",revision:1};
  assert.deepEqual(events,[{type:"host/threadPermission",threadId:"topic",preference:full}]);
  b.receiveThreadPermission(events[0].threadId,events[0].preference);
  assert.deepEqual(b.currentThreadPermission(),full);
  assert.equal(b.button.dataset.permissionMode,"full-access");
  assert.equal(b.dialog.open,false);
  assert.equal(b.permissionBlockReason(),"");
  b.state.active = {id:"other"};
  b.resetDraftPermission();
  assert.deepEqual(b.currentThreadPermission(),{mode:"default",revision:0});
  b.state.active = {id:"topic"};
  b.resetDraftPermission();
  await b.choose("default");
  const latest = {mode:"default",revision:2};
  await a.choose("guardian-approvals"); // A 漏收降权，旧版本被拒绝后主动补读。
  assert.deepEqual(a.currentThreadPermission(),latest);
  assert.equal(events.length,2);
  assert.equal(library.snapshot().threadPermissions,undefined);
  const reconnected = await permissionMenu(rpc);
  reconnected.receiveThreadPermissions(open().snapshot({includeModels:true}).threadPermissions);
  reconnected.receiveThreadPermission("topic",full);
  assert.deepEqual(reconnected.currentThreadPermission(),latest);
  assert.ok(reconnected.permissionBlockReason(full));
  library.forget("topic");
  assert.deepEqual(events.at(-1),{type:"host/threadPermission",threadId:"topic",preference:null});
  reconnected.receiveThreadPermission("topic",null);
  reconnected.receiveThreadPermission("topic",full);
  assert.ok(reconnected.button.disabled);
  assert.ok(reconnected.permissionBlockReason());
} else if (workerData==="link") {
  await linkModules();
  await checkTeamMenu();
  // 只给设置菜单提供版本显示和查询所需的浏览器接口。
  const nodes = new Map(), state = {};
  function $(selector) {
    if (!nodes.has(selector)) nodes.set(selector,{textContent:"",toggleAttribute() {}});
    return nodes.get(selector);
  }
  const calls = [];
  const dependencies = {
    $,state,createLatestRequestGate:() => ({}),
    agentFetch:async path => {
      calls.push(path);
      return {ok:true,json:async () => ({version:"2.0.0"})};
    }
  };
  const settings = new vm.SourceTextModule(read("app/ui/settings.js"));
  await settings.link(() => new vm.SyntheticModule(
    ["$","state","createLatestRequestGate","agentFetch","loadAccountUsage","toggleAccountMenu",
      "icon","iconSvg","themeButtonState","themes","rpc","createButton","setExpanded"],
    function() {
      for (const [key,value] of Object.entries(dependencies)) this.setExport(key,value);
    }
  ));
  await settings.evaluate();
  const {checkCliUpdate,renderCliVersion} = settings.namespace;
  renderCliVersion({cliVersion:"1.0.0",canCheckVersion:true});
  assert.deepEqual(calls,[]);
  await checkCliUpdate();
  assert.deepEqual(calls,["/api/cli-update"]);
  assert.match($("#cliUpdateHint").textContent,/2\.0\.0/);
  renderCliVersion({cliVersion:"2.0.0",canCheckVersion:true});
  assert.equal($("#cliUpdateHint").textContent,"");
} else {
  test("同会话只在开启端确认完全访问，降权后旧端不能覆盖，重连忽略迟到推送", async t => {
    const permissions = mkdtempSync(join(tmpdir(),"easy-codex-permissions-"));
    t.after(() => rmSync(permissions,{recursive:true,force:true}));
    const worker = new Worker(new URL(import.meta.url),{workerData:{permissions},execArgv:["--experimental-vm-modules"]});
    assert.deepEqual(await once(worker,"exit"),[0]);
  });

  test("网页静态导入能连接，团队菜单设置本机默认、确认删除范围，手动检查 CLI 更新", async () => {
    const worker = new Worker(new URL(import.meta.url),{workerData:"link",execArgv:["--experimental-vm-modules"]});
    assert.deepEqual(await once(worker,"exit"),[0]);
  });

  test("离线处理只接管本站页面导航，不缓存或替换会话、请求和附件", async () => {
    const origin = "https://example.org";
    const hooks = {};
    let online = false;
    vm.runInNewContext(read("sw.js"),{
      self:{location:{origin},addEventListener:(name,fn) => hooks[name]=fn},
      URL,Response,fetch:async () => { if (online) return "online"; throw new Error("offline"); }
    });
    for (online of [true,false]) for (const method of ["GET","POST"]) for (const mode of ["cors","navigate"]) {
      for (const host of [origin,"https://other.org"]) for (const path of ["/","/index.html","/api/rpc","/api/files/download","/app/main.js"]) {
        let result;
        hooks.fetch({request:{method,mode,url:host+path+"?agent=example"},respondWith:value => result=value});
        const handled = host===origin && method==="GET" && mode==="navigate" && ["/","/index.html"].includes(path);
        if (!handled) assert.equal(result,undefined);
        else if (online) assert.equal(await result,"online");
        else {
          const response = await result;
          assert.equal(response.headers.get("cache-control"),"no-store");
          assert.match(await response.text(),/重新连接/);
        }
      }
    }
  });

  test("滚动跟随严格区分 80 和 60 像素边界，刻度跳转使用目标位置", () => {
    const root = {scrollHeight:1000, clientHeight:400, scrollTop:520};
    assert.equal(isNearBottom(root),false);
    assert.equal(isNearBottom(root,{top:521}),true);
    root.scrollTop = 540;
    assert.equal(isNearBottom(root),true);
    assert.equal(isNearBottom(root,{threshold:60}),false);
    assert.equal(isNearBottom(root,{threshold:60,top:541}),true);
  });

  test("窗口缩放不覆盖面板偏好，停靠时预留对话区，手机开合不改桌面设置", () => {
    const panels = read("app/ui/panels.js");
    assert.match(panels,/key:'easy-baton-panel-width-left', storage:localStorage/);
    assert.match(panels,/localStorage\.setItem\('easy-baton-sidebar-collapsed'/);
    assert.match(read("index.html"),/localStorage\.getItem\('easy-baton-sidebar-collapsed'/);
    for (const drawer of [true,false]) for (const collapsed of [true,false]) for (const preferred of [280,350,480,1024]) {
      const left = {preferred,min:220}, right = {preferred,min:280};
      for (let width=280;width<=2048;width++) {
        const overlay = width<=1200;
        sizePanels(left,right,width,drawer,collapsed,overlay);
        for (const item of [left,right]) {
          assert.ok(item.min<=item.width && item.width<=item.max && item.width<=preferred);
          assert.equal(item.preferred,preferred);
        }
        if (!overlay) assert.ok(width-right.width-(drawer || collapsed ? 0 : left.width)>=440);
      }
    }
  });

  // Structural contracts. These do not measure rendered pixels or interact with a browser.
  test("手机和桌面复用同一组按钮，名称表单的输入、提交和错误区域齐全", () => {
    const html = read("index.html"), panels = read("app/ui/panels.js"), main = read("app/main.js");
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size,ids.length);
    for (const key of ["mobileMore","mobileActions","sidebarSearchButton","threadSearch","newTask","mobileNew",
      "bridgeStatus","statusDot","statusText","toggleSidePanel","regenerateTitle","labelDialog","labelTitle","labelInput","labelError","labelForm"]) {
      assert.ok(ids.includes(key),key);
    }
    assert.match(html,/id="labelForm"[^>]*>[\s\S]*?<button type="submit"/);
    assert.match(panels,/menu\.append\(panel, title\)/);
    assert.ok(read("app/styles/base.css").includes('.top-actions:has(#bridgeStatus[data-status="error"])'));
    for (const id of ["newTask","mobileNew"]) assert.ok(main.includes("$('#"+id+"').onclick = () => startNewTask()"));
  });

  test("菜单查询只有手动打开这一个入口，额度栏固定高度，两行时重置时间并排", () => {
    const css = read("app/styles/base.css");
    assert.match(read("app/ui/settings.js"),/button\.onclick = [^{]+\{\s+if \(!menu\.hidden\) return closeToolsMenu\(\);[^}]*checkCliUpdate\(\);[^}]*loadAccountUsage\(\)/);
    assert.match(read("index.html"),/id="sidebarUsageDetails" data-account/);
    const box = css.match(/#sidebarUsageDetails\[data-account\] \{([^}]+)\}/)[1];
    for (const rule of ["height:60px","padding-block:0","overflow-y:auto"]) assert.ok(box.includes(rule));
    for (const [target,area] of [["strong","1/3"],[".usage-detail small","1/2"],["progress","2/1/3/-1"]]) {
      assert.ok(css.includes("#sidebarUsageDetails:has(.usage-detail + .usage-detail) "+target+" { grid-area:"+area));
    }
    for (const selector of [".unread-dot","#cliVersionInfo[data-update] #cliVersion::before"]) {
      const style = css.split(selector+" {")[1].split("}")[0];
      for (const part of ["width:7px","height:7px","box-shadow:0 0 0 3px"]) assert.ok(style.includes(part));
    }
  });

  test("Mac 专属布局和设备入口只由客户端注入，复制完成后只清理两类属性再校验", () => {
    const web = [read("index.html"),read("app/styles/base.css"),...scripts.map(read)].join("\n");
    const shell = read("../shells/swift/resources/shell.js");
    const swift = read("../shells/swift/sources/shell-window-controller.swift");
    for (const id of ["macHostSwitch","__codexShell","codex-shell-permission","webkit.messageHandlers"]) {
      assert.ok(shell.includes(id) && !web.includes(id),id);
    }
    for (const channel of ["shellLayout","shellHosts"]) {
      assert.ok(shell.includes("messageHandlers."+channel) && swift.includes('name: "'+channel+'"'));
    }
    const build = read("../shells/swift/build.sh");
    const steps = build.split("\n").filter(line => /^(?:ditto |xattr |codesign --verify )/.test(line));
    assert.equal(steps.shift(),'ditto "$bundle" "$output"');
    assert.equal(steps.pop(),'codesign --verify --strict "$output"');
    const remove = steps.map(s => s.match(/^xattr -drs ([\w.]+) "\$output"$/)[1]);
    const attributes = ["com.apple.ResourceFork","com.apple.FinderInfo","com.apple.quarantine","other"];
    assert.deepEqual(remove.toSorted(),attributes.slice(0,2).sort());
    for (let mask=0;mask<16;mask++) {
      const input = attributes.filter((_,i) => mask>>i & 1);
      assert.deepEqual(input.filter(x => !remove.includes(x)),input.filter(x => attributes.indexOf(x)>=2));
    }
  });
}
