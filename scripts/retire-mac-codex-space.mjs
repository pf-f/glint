// Run on the development Mac with the repository's Node 24 and --import tsx.
// Default is a report. --apply performs the approved local retirement.
import { DatabaseSync } from "node:sqlite";
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { codexEnvironment, codexHome } from "../packages/daemon/src/providers/state.ts";
import { findBinary } from "../packages/daemon/src/providers/common.ts";
import { stdioRpc } from "../packages/daemon/src/providers/rpc.ts";

const apply = process.argv[2] === "--apply";
if (process.platform !== "darwin" || process.argv.length > 3 ||
    (!apply && process.argv[2] && process.argv[2] !== "--dry-run"))
  throw Error("Use --dry-run (default) or --apply on this Mac.");
const user = await realpath(homedir());
const data = join(user, ".glint"), state = join(data, "state"), source = join(data, "provider-state", "codex");
const trash = join(user, ".Trash"), journal = join(state, "retiring-codex-space.json");
async function present(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
async function owned(path) {
  const info = await lstat(path);
  if (info.uid !== process.getuid() || info.isSymbolicLink() || await realpath(path) !== path)
    throw Error("Path ownership or identity changed: " + path);
  return info;
}
function inside(root, path) {
  const rel = relative(root,path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function readable(file) { return new DatabaseSync(file, { readOnly: true }); }
async function openers(path) {
  try {
    const pids = execFileSync("/usr/sbin/lsof", ["-n","-P","-t","+D",path], {encoding:"utf8",timeout:20000,stdio:["ignore","pipe","pipe"]});
    return pids.trim().split(/\s+/).filter(Boolean).length;
  } catch (e) {
    if (e.status === 1 && !e.stderr?.trim()) return 0;
    throw Error("Could not check whether the profile is in use.");
  }
}
for (const dir of [data,state,trash]) await owned(dir);
if (await present(journal)) await owned(journal);
const pending = await present(journal) ? JSON.parse(await readFile(journal, "utf8")) : null;
const dest = pending ? pending.destination : join(trash, "Glint-Codex-1.5-" + randomUUID());
if (dirname(dest) !== trash || !/^Glint-Codex-1\.5-[a-f0-9-]{36}$/.test(basename(dest)))
  throw Error("Unrecognized retirement journal.");
const live = !!await present(source);
if (!live && !pending) { console.log(JSON.stringify({outcome:"already_absent",applied:false})); process.exit(0); }
if (live && await present(dest)) throw Error("Both the active profile and the reserved Trash destination exist.");
const located = live ? source : dest;
for (const dir of [join(data,"provider-state"),located]) await owned(dir);
const dbFile = join(state,"host.sqlite");
await owned(dbFile);
const env = {...process.env, ...await codexEnvironment()};
const binary = await findBinary("codex", await readFile(join(data,"provider-settings","codex.txt"),"utf8").catch(()=>null));
if (!binary) throw Error("Cannot find the user's installed Codex CLI.");
const rpc = stdioRpc(binary.path,["app-server","--listen","stdio://"],user,env,async()=>{throw Error("Metadata only");},()=>{});
const glint = new DatabaseSync(dbFile, {readOnly:!apply});
glint.exec("PRAGMA busy_timeout=5000");
const privateDbs = [];
let moved = false, inTransaction = false;
try {
  // Both normal and interrupted runs classify against the same recorded inode tree.
  const activeProcesses = await openers(located);
  await rpc.call("initialize",{clientInfo:{name:"glint-profile-retirement",version:"1"},capabilities:{}});
  rpc.notify("initialized");
  const configuration = await rpc.call("config/read",{});
  const personalRoots = new Set([codexHome(env),join(user,".codex"),env.CODEX_SQLITE_HOME,configuration.config?.sqlite_home].filter(Boolean));
  for (const personal of personalRoots) {
    const actual = await realpath(personal);
    if (inside(actual,located) || inside(located,actual) || inside(source,actual))
      throw Error("The private profile overlaps a personal Codex path.");
    for (const name of ["auth.json","config.toml","sessions","archived_sessions","state_5.sqlite","thread_history_1.sqlite"]) {
      const entry = join(actual,name);
      if (await present(entry)) {
        const resolved = await realpath(entry);
        if (inside(source,resolved) || inside(located,resolved)) throw Error("A personal configuration uses this private profile.");
      }
    }
  }
  for (const file of await readdir(located)) {
    if (!/^state_\d+\.sqlite$/.test(file)) continue;
    const path=join(located,file);
    await owned(path);
    const handle=readable(path);
    if (handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='threads'").get()) privateDbs.push(handle);
    else handle.close();
  }
  if (!privateDbs.length) throw Error("The expected Glint Codex thread index was not found.");
  const query = "SELECT id,vendorSessionId FROM branches WHERE providerId='codex' AND vendorSessionId IS NOT NULL ORDER BY id";
  const rows=glint.prepare(query).all();
  const indexed = new Set();
  const ids = [...new Set(rows.map(row=>row.vendorSessionId))];
  for (let offset=0; offset<ids.length; offset+=100) {
    const includedThreadIds=ids.slice(offset,offset+100);
    for (const archived of [false,true]) {
      const page=await rpc.call("thread/list", {
        archived, includedThreadIds, limit:100, modelProviders:[],
        sourceKinds:["cli","vscode","exec","appServer","subAgent","subAgentReview","subAgentCompact","subAgentThreadSpawn","subAgentOther","unknown"],
      });
      if (!Array.isArray(page.data) || page.nextCursor || page.data.some(thread=>!includedThreadIds.includes(thread.id)))
        throw Error("The installed Codex did not return an exact-ID metadata lookup.");
      for (const thread of page.data) indexed.add(thread.id);
    }
  }
  const personal=[], privateOnly=[], unconfirmed=[];
  for (const row of rows) {
    const found = privateDbs.flatMap(db=>db.prepare("SELECT rollout_path FROM threads WHERE id=?").all(row.vendorSessionId));
    if (found.length && !found.some(r=>typeof r.rollout_path==="string" && inside(source,r.rollout_path)))
      throw Error("A recorded thread's file points outside the retired directory.");
    if (indexed.has(row.vendorSessionId)) { personal.push(row); continue; }
    try {
      const result=await rpc.call("thread/read",{threadId:row.vendorSessionId,includeTurns:false});
      if (result.thread?.id !== row.vendorSessionId) throw Error("Codex returned a different thread.");
      personal.push(row);
    } catch (e) {
      if (e.code !== "ERR_BRANCH_UNAVAILABLE") throw e;
      if (found.length) privateOnly.push(row); else unconfirmed.push(row);
    }
  }
  for (const db of privateDbs.splice(0)) db.close();
  const countActive = () => Number(glint.prepare("SELECT COUNT(*) AS n FROM segments WHERE providerId='codex' AND status IN ('starting','working','paused_approval','stopping','status_uncertain')").get().n);
  const activeSegments=countActive();
  const report={mode:apply?"apply":"dry_run",personal:personal.length,confirmedPrivate:privateOnly.length,unconfirmed:unconfirmed.length,activeProcesses,activeSegments};
  if (apply) {
    if(activeProcesses || activeSegments) throw Error("An active Codex process, turn, approval or uncertain delivery still references the profile.");
    glint.exec("BEGIN IMMEDIATE"); inTransaction=true;
    if(countActive() || JSON.stringify(rows)!==JSON.stringify(glint.prepare(query).all()) || await openers(located))
      throw Error("Profile activity changed. Run the check again.");
    const ledgerCounts=()=>({
      tasks:glint.prepare("SELECT COUNT(*) AS n FROM tasks").get().n,
      segments:glint.prepare("SELECT COUNT(*) AS n FROM segments").get().n,
      events:glint.prepare("SELECT COUNT(*) AS n FROM events").get().n,
      drafts:glint.prepare("SELECT COUNT(*) AS n FROM queued_prompts").get().n,
      otherBindings:glint.prepare("SELECT COUNT(*) AS n FROM branches WHERE providerId<>'codex' AND vendorSessionId IS NOT NULL").get().n,
      mixedTasks:glint.prepare("SELECT COUNT(*) AS n FROM (SELECT taskId FROM segments GROUP BY taskId HAVING COUNT(DISTINCT providerId)>1)").get().n,
    });
    const originalLedger=ledgerCounts();
    if(!pending) await writeFile(journal,JSON.stringify({destination:dest})+"\n",{flag:"wx",mode:0o600});
    for (const row of privateOnly) {
      const updated=glint.prepare("UPDATE branches SET vendorSessionId=NULL,health='unavailable',revision=revision+1 WHERE id=? AND providerId='codex' AND vendorSessionId=?").run(row.id,row.vendorSessionId);
      if(Number(updated.changes)!==1)throw Error("Branch changed during retirement.");
    }
    if (JSON.stringify(originalLedger)!==JSON.stringify(ledgerCounts()))
      throw Error("Task ledger changed during cleanup.");
    if(live){await rename(source,dest);moved=true;}
    glint.exec("COMMIT");inTransaction=false;
    await unlink(journal);
    console.log(JSON.stringify({...report,retained:originalLedger,destination:dest,outcome:"retired"}));
  } else console.log(JSON.stringify({...report,outcome:activeProcesses||activeSegments?"in_use":"ready"}));
} catch (e) {
  if(inTransaction) {
    glint.exec("ROLLBACK");
    if(moved) await rename(dest,source);
  }
  throw e;
} finally {
  for (const db of privateDbs)db.close();
  await rpc.close();glint.close();
}
