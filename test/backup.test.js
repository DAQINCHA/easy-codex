import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBackup } from "../scripts/backup.js";
import { agentData } from "../lib/config/agent-compatibility.js";

// 5413fd9 / 2ca978f. Exercise the existing command, including its negative
// outcomes. Its working directories and environment contain only test data.
test("备份可在停用入口时恢复所有已声明资料，拒绝覆盖和清单不一致", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"easytell-backup-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const project = join(root,"project");
  const source = join(project,"source"), dest = join(root,"restored"), parent = join(root,"copies");
  const entry = fileURLToPath(new URL("../scripts/backup.js",import.meta.url));
  const env = {HOME:root,TMPDIR:root,GIT_CONFIG_NOSYSTEM:"1",EASYTELL_DATA_DIR:source,EASYTELL_AGENT:"codex",PATH:process.env.PATH};
  function run(status,...args) {
    const result = spawnSync(process.execPath,[entry,...args],{env,cwd:root,encoding:"utf8",timeout:15000});
    assert.equal(result.status,status,result.stderr);
    return result.stderr;
  }
  const business = ["templates.json","pi/index/p.json","pi/sessions/p.jsonl","agy/webui-sessions.json"];
  for (const id of Object.keys(agentData)) {
    for (const folder of [id,id+"/team/workspaces/"+"a".repeat(64)]) {
      for (const name of ["webui-library.json","webui-import.json","uploads/attachment-12aBC3/样本.txt"]) {
        business.push(folder+"/"+name);
      }
    }
  }
  const settings = {enabled:false,allowed:["pi","agy"],workspaces:[],defaultId:"",revision:5};
  const excluded = ["login.json",...Object.keys(agentData).map(id => id+"/login.json")];
  mkdirSync(parent);
  for (const name of [...business,...excluded,"team-access.json"]) {
    const path = join(source,name);
    mkdirSync(dirname(path),{recursive:true});
    const value = excluded.includes(name) ? {} : name==="team-access.json" ? settings : {name};
    writeFileSync(path,JSON.stringify(value));
  }
  run(0,"plan");
  // 即使测试临时目录位于代码仓库内，模拟的项目和备份目录也必须分开。
  const original = process.env;
  process.env = env;
  try {
    await assert.rejects(runBackup(["create",project],project,source),/项目、数据和网页目录之外/);
    await runBackup(["create",parent],project,source);
  } finally { process.env = original; }
  const [dir] = readdirSync(parent);
  const copy = join(parent,dir);
  const {format,files} = JSON.parse(readFileSync(join(copy,"manifest.json"),"utf8"));
  assert.equal(format,"easy-baton-web-1");
  assert.deepEqual(files.map(x => x.name),[...business,"team-access.json"].sort());
  run(0,"restore",copy,dest);
  for (const name of business) assert.deepEqual(readFileSync(join(dest,name)),readFileSync(join(source,name)));
  for (const name of excluded) assert.ok(!existsSync(join(dest,name)));
  assert.deepEqual(JSON.parse(readFileSync(join(dest,"team-access.json"),"utf8")),{...settings,revision:0});
  writeFileSync(join(dest,"templates.json"),"local-edit");
  assert.match(run(1,"restore",copy,dest),/目标已存在/);
  assert.equal(readFileSync(join(dest,"templates.json"),"utf8"),"local-edit");
  writeFileSync(join(copy,"data","templates.json"),"changed");
  assert.match(run(1,"verify",copy),/内容校验不一致/);
  writeFileSync(join(source,"unexpected.json"),"{}");
  assert.match(run(1,"plan"),/未声明/);
});
