import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exec } from "../packages/daemon/src/providers/common.ts";
import { guardCommand } from "../packages/daemon/src/providers/guard.ts";

test("guarded Codex writes its own rollout and temporary index while protecting personal state", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-codex-guard-")));
  const cwd = join(root, "work", "task"), home = join(root, "personal"), sqliteHome = join(root, "index"), scratch = join(root, "transient");
  const protectedDir = join(cwd, "input"), rollout = join(home, "sessions", "current.jsonl");
  try {
    for (const dir of [protectedDir, join(home, "sessions"), sqliteHome, scratch]) await mkdir(dir, {recursive:true});
    const forbidden = [join(protectedDir, "locked"), join(home, "auth.json"), join(home, "config.toml"), join(home, "sessions", "other.jsonl"), join(sqliteHome, "state.sqlite")];
    for (const f of [rollout,...forbidden]) await writeFile(f, "before");
    for (const parallelIsolation of [false,true]) {
      const scope = { home, sqliteHome, scratch, rollout };
      const proc = await guardCommand(cwd,[protectedDir],"/bin/sh",["-c",[
        'printf X >> "$1" || exit 3',
        'printf transient > "$CODEX_SQLITE_HOME/wal" || exit 4',
        'shift',
        'for file do if (printf bad > "$file") 2>/dev/null; then exit 5; fi; done',
      ].join("\n"), "glint-test", rollout,...forbidden],{provider:"codex", parallelIsolation, protectedCodex:scope});
      await exec(proc.command,proc.args,{cwd,env:{...process.env,...proc.env}});
    }
    assert.equal(await readFile(rollout,"utf8"), "beforeXX");
    for (const f of forbidden) assert.equal(await readFile(f,"utf8"), "before");
  } finally { await rm(root,{recursive:true,force:true}); }
});
