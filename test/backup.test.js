import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStoredPassword } from "../lib/security/server-security.js";
import { runBackup } from "../scripts/backup.js";

test("扁平备份恢复全部业务文件，拒绝覆盖和清单不一致", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"easy-codex-backup-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const project = join(root,"project");
  const source = join(project,"source"), dest = join(root,"restored"), parent = join(root,"copies");
  const entry = fileURLToPath(new URL("../scripts/backup.js",import.meta.url));
  const env = {HOME:root,TMPDIR:root,GIT_CONFIG_NOSYSTEM:"1",EASY_CODEX_DATA_DIR:source,PATH:process.env.PATH};
  function run(...args) {
    const result = spawnSync(process.execPath,[entry,...args],{env,cwd:root,stdio:"inherit",timeout:15000});
    assert.ifError(result.error);
    assert.equal(result.status,0);
  }
  const business = ["templates.json","team/groups.json"];
  for (const folder of ["","team/workspaces/"+"a".repeat(64)]) {
    for (const name of ["webui-library.json","webui-import.json","uploads/attachment-12aBC3/样本.txt"]) {
      business.push(join(folder,name));
    }
  }
  const settings = {enabled:true,password:createStoredPassword("test-team-only"),session:"sample",workspaces:[],defaultId:"",revision:5};
  const excluded = ["login.json","codex-easy-codex-deploy-abcdef0-1228-1755.log",
    "codex-easy-codex-deploy-abcd123-1229-074010.exit"];
  mkdirSync(parent);
  for (const name of [...business,...excluded,"team-access.json"]) {
    const path = join(source,name);
    mkdirSync(dirname(path),{recursive:true});
    const value = excluded.includes(name) ? {} : name==="team-access.json" ? settings :
      name==="team/groups.json" ? {version:1,groups:[{id:"shared",name:"共享"}],legacyIds:{}} : {name};
    writeFileSync(path,JSON.stringify(value));
  }
  run("plan");
  // 即使测试临时目录位于代码仓库内，模拟的项目和备份目录也必须分开。
  const original = process.env;
  process.env = env;
  t.after(() => { process.env = original; });
  process.env.BATON_DATA_DIR = "old";
  delete process.env.EASY_CODEX_DATA_DIR;
  await assert.rejects(runBackup(["plan"],project),/BATON_DATA_DIR.*EASY_CODEX_DATA_DIR/);
  process.env.EASY_CODEX_DATA_DIR = source;
  const backup = (...args) => runBackup(args,project,source);
  await assert.rejects(backup("create",project),/项目、数据和网页目录之外/);
  await backup("create",parent);
  const [dir] = readdirSync(parent);
  const copy = join(parent,dir);
  const {format,files} = JSON.parse(readFileSync(join(copy,"manifest.json"),"utf8"));
  assert.equal(format,"easy-baton-web-1");
  assert.deepEqual(files.map(x => x.name),[...business,"team-access.json"].sort());
  run("restore",copy,dest);
  for (const name of business) assert.deepEqual(readFileSync(join(dest,name)),readFileSync(join(source,name)));
  for (const name of excluded) assert.ok(!existsSync(join(dest,name)));
  assert.deepEqual(JSON.parse(readFileSync(join(dest,"team-access.json"),"utf8")),{revision:0,enabled:false,workspaces:[],defaultId:""});
  writeFileSync(join(dest,"templates.json"),"local-edit");
  await assert.rejects(backup("restore",copy,dest),{code:"EEXIST"});
  assert.equal(readFileSync(join(dest,"templates.json"),"utf8"),"local-edit");
  writeFileSync(join(copy,"data","templates.json"),"changed");
  await assert.rejects(backup("verify",copy),/内容校验不一致/);
  writeFileSync(join(source,"unexpected.json"),"{}");
  await assert.rejects(backup("plan"),/未声明/);
  const old = join(root,"old");
  mkdirSync(old);
  writeFileSync(join(old,"webui-library.json"),'{"templates":[]}');
  await assert.rejects(runBackup(["plan"],project,old),/迁移到 templates.json/);
  mkdirSync(join(old,"codex"));
  await assert.rejects(runBackup(["plan"],project,old),/codex.*迁移/);
});
