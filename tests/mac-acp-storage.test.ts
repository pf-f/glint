import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { guardCommand } from "../packages/daemon/src/providers/guard.ts";
import { prepareAgyStorage } from "../packages/daemon/src/providers/mac-acp-storage.ts";

test("protected Mac ACP runs may write only their own native history, preserving other conversations and locks",
  {skip:process.platform !== "darwin"}, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(),"glint-acp-scope-")));
    const personal = join(root,"personal"), cwd = join(root,"projects/task"), locked = join(cwd,"inputs");
    const gemini = join(personal,".gemini"), agy = join(gemini,"antigravity-cli"), dataDir = join(root,"service");
    const opencode = join(personal,"opencode"), runtime = join(dataDir,"provider-state/free-opencode","a".repeat(32));
    const originalHome = process.env.HOME;
    const id = crypto.randomUUID();
    let scope;
    try {
      process.env.HOME = personal;
      for (const p of [locked, join(agy,"conversations"), join(agy,"brain",id), opencode, runtime])
        await mkdir(p,{recursive:true});
      const ownDb = join(agy,"conversations",id+".db");
      await writeFile(ownDb,"seed");
      scope = await prepareAgyStorage("/unused",cwd,id,gemini);
      for (const provider of ["antigravity","opencode"]) {
        const isAgy = provider === "antigravity";
        const other = isAgy ? join(agy,"conversations",crypto.randomUUID()+".db") : join(opencode,"opencode.db");
        const config = isAgy ? join(agy,"settings.json") : join(opencode,"opencode.json");
        const own = isAgy ? ownDb : join(runtime,"session");
        const seed = join(locked,"seed");
        for (const path of [other,config,seed]) await writeFile(path,"original");
        for (const parallelIsolation of [false,true]) {
          const env = {...process.env, HOME:isAgy ? personal : runtime};
          const args = ["-c", 'for f do if (printf changed > "$f") 2>/dev/null; then exit 22; fi; done; printf ok > "$OWN"; printf ok > output',
            "glint-fixture", other, config, seed];
          const guarded = await guardCommand(cwd,[locked],"/bin/sh",args,{
            provider, env, dataDir, parallelIsolation, agyStorage:isAgy ? scope : undefined,
            openCodePersonalPaths:isAgy ? undefined : [opencode],
          });
          await promisify(execFile)(guarded.command,guarded.args,{
            cwd, env:{...env,...guarded.env,OWN:own},timeout:10000,
          });
          for (const path of [other,config,seed]) assert.equal(await readFile(path,"utf8"),"original");
          for (const path of [own,join(cwd,"output")]) assert.equal(await readFile(path,"utf8"),"ok");
        }
      }
      const normal = await guardCommand(cwd,[],"/bin/echo",["unchanged"],{provider:"antigravity"});
      assert.deepEqual(normal,{command:"/bin/echo",args:["unchanged"]});
    } finally {
      if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
      if (scope) await rm(scope.scratch,{recursive:true,force:true});
      await rm(root,{recursive:true,force:true});
    }
  });
