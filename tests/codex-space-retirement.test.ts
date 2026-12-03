import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const exec = promisify(execFile);
test("retirement detaches only proven private identities and tolerates a repeat", {skip:process.platform!=="darwin"}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(),"glint-retirement-fixture-")));
  const base=join(home,".glint"), profile=join(base,"provider-state","codex"), dbPath=join(base,"state","host.sqlite");
  const personal=join(home,".codex"), cli=join(home,"fixture-codex");
  try {
    for(const dir of [profile,personal,join(home,".Trash"),join(base,"state"),join(base,"provider-settings")]) await mkdir(dir,{recursive:true});
    await writeFile(join(personal,"sentinel"),"personal");
    let db=new DatabaseSync(join(profile,"state_5.sqlite"));
    db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT)");
    for(const id of ["private","shared"]) db.prepare("INSERT INTO threads VALUES(?,?)").run(id,join(profile,"sessions",id));
    db.close();
    db=new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE branches(id TEXT,providerId TEXT,vendorSessionId TEXT,health TEXT,revision INTEGER);
      CREATE TABLE segments(taskId TEXT,providerId TEXT,status TEXT,vendorSessionId TEXT);
      CREATE TABLE tasks(id TEXT); CREATE TABLE events(id TEXT); CREATE TABLE queued_prompts(id TEXT);
      INSERT INTO tasks VALUES('task'); INSERT INTO events VALUES('event'); INSERT INTO queued_prompts VALUES('draft');`);
    for(const id of ["private","personal","shared","unconfirmed"]) {
      db.prepare("INSERT INTO branches VALUES(?,'codex',?,'healthy',0)").run(id,id);
      db.prepare("INSERT INTO segments VALUES('task','codex','completed',?)").run(id);
    }
    db.exec("INSERT INTO branches VALUES('agy','antigravity','foreign','healthy',0)");
    db.close();
    await writeFile(cli,`#!${process.execPath}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);if(id===undefined)return;
 const success=result=>console.log(JSON.stringify({id,result}));
 if(method==='initialize')return success({});
 if(method==='config/read')return success({config:{}});
 if(method==='thread/list')return success({data:params.archived?[]:params.includedThreadIds.filter(id=>['personal','shared'].includes(id)).map(id=>({id}))});
 if(method==='thread/read')return console.log(JSON.stringify({id,error:{code:-32600,message:'thread not loaded: '+params.threadId}}));
 process.exit(2);
});`,{mode:0o700});
    await writeFile(join(base,"provider-settings","codex.txt"),cli);
    const run=async (flag:string, env:NodeJS.ProcessEnv={})=>{
      const {stdout}=await exec(process.execPath,["--import","tsx","scripts/retire-mac-codex-space.mjs",flag],{
        env:{...process.env,HOME:home,CODEX_HOME:personal,CODEX_SQLITE_HOME:personal,...env},
      });
      return JSON.parse(stdout);
    };
    assert.equal((await run("--dry-run")).confirmedPrivate,1);
    assert.ok((await stat(profile)).isDirectory());
    await assert.rejects(run("--apply",{CODEX_HOME:profile}), /overlaps/);
    const audit=await run("--apply");
    assert.equal(audit.confirmedPrivate,1); assert.equal(audit.personal,2); assert.equal(audit.unconfirmed,1);
    assert.ok((await stat(audit.destination)).isDirectory());
    assert.equal(audit.retained.drafts,1); assert.equal(audit.retained.otherBindings,1);
    db=new DatabaseSync(dbPath,{readOnly:true});
    assert.equal(db.prepare("SELECT vendorSessionId FROM branches WHERE id='private'").get()?.vendorSessionId,null);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM branches WHERE vendorSessionId IS NOT NULL").get()?.n,4);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM segments WHERE vendorSessionId IS NOT NULL").get()?.n,4);
    db.close();
    assert.equal(await readFile(join(personal,"sentinel"),"utf8"),"personal");
    assert.equal((await run("--apply")).outcome,"already_absent");
  } finally {await rm(home,{recursive:true,force:true});}
});
