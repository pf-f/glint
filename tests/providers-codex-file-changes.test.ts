import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  changedPaths,
  codexFileProposals,
  fileApprovalScope,
} from "../packages/daemon/src/providers/codex-file-changes.ts";
import { session } from "../packages/daemon/src/providers/session.ts";
const request = { threadId: "thread", turnId: "turn", itemId: "patch" };
const change = (path: string, move_path?: string) => ({
  path,
  kind: { type: "update", move_path },
  diff: "synthetic diff",
});
const started = (changes: any[]) => ({
  threadId: "thread",
  turnId: "turn",
  item: { type: "fileChange", id: "patch", status: "inProgress", changes },
});

test("Codex guarded approval matches thread, turn and item, validates every edit and move before display", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-filechange-")),
  );
  const work = join(root, "work"),
    raw = join(work, "raw"),
    lock = [raw];
  try {
    await mkdir(raw, { recursive: true });
    await writeFile(join(raw, "input"), "keep");
    await writeFile(join(work, "old.tsv"), "editable");
    const trace = codexFileProposals();
    const classify = async (
      paths: any[],
      approval: Record<string, any> = request,
    ) => {
      trace.clear();
      trace.started(started(paths));
      const proposal = trace.get(approval, "thread", "turn");
      return fileApprovalScope(work, lock, approval, proposal);
    };
    assert.equal(
      await classify([change("output.tsv"), change("old.tsv", "new.tsv")]),
      "verified",
    );
    assert.deepEqual(changedPaths(trace.get(request, "thread", "turn")!), [
      "output.tsv",
      "old.tsv",
      "new.tsv",
    ]);
    for (const p of [
      change("raw/input"),
      change("old.tsv", "raw/new.tsv"),
      change("raw/input", "safe.tsv"),
    ])
      assert.equal(await classify([change("ordinary"), p]), "protected");
    assert.equal(await classify([change("../other.tsv")]), "unverified");
    for (const key of ["threadId", "turnId", "itemId"]) {
      assert.equal(
        await classify([change("output.tsv")], { ...request, [key]: "other" }),
        "unverified",
      );
    }
    assert.equal(
      await classify([change("output.tsv")], { ...request, grantRoot: work }),
      "unverified",
    );
    assert.equal(
      await classify([change("output.tsv")], {
        ...request,
        changes: [change("different.tsv")],
      }),
      "unverified",
    );
    assert.equal(
      await classify([{ path: "x", kind: { type: "future" }, diff: "" }]),
      "unverified",
    );
    assert.equal(
      await classify([
        { path: "x", kind: { type: "update", to: "unknown" }, diff: "" },
      ]),
      "unverified",
    );
    if (process.platform !== "win32") {
      await symlink(raw, join(work, "alias"));
      assert.equal(await classify([change("alias/future")]), "unverified");
    }
    const e = started([change("output.tsv")]);
    trace.clear();
    trace.started(e);
    trace.started(e);
    assert.equal(trace.get(request, "thread", "turn"), undefined);
    trace.clear();
    trace.started(e);
    trace.completed(e);
    assert.equal(trace.get(request, "thread", "turn"), undefined);
    trace.started(e);
    assert.equal(trace.get(request, "thread", "turn"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Send native-schema events over stdio; no account or upstream request is made.
test(
  "Codex session preserves native file approvals and faithfully records completed, declined and failed",
  { skip: process.platform === "win32" },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "glint-filechange-session-")),
    );
    const home = await realpath(await mkdtemp(join(tmpdir(), "glint-filechange-profile-")));
    const oldHome = process.env.CODEX_HOME, oldSqlite = process.env.CODEX_SQLITE_HOME;
    process.env.CODEX_HOME = process.env.CODEX_SQLITE_HOME = home;
    await mkdir(join(home,"sessions")); await mkdir(join(home,"thread-writer-locks"));
    const rollout=join(home,"sessions","t.jsonl");
    await writeFile(rollout,"");
    const cli = join(root, "vendor"),
      raw = join(root, "raw");
    await mkdir(raw);
    await writeFile(join(raw, "input"), "keep");
    await writeFile(
      cli,
      `#!${process.execPath}
const read=require("node:readline").createInterface({input:process.stdin}), fs=require("node:fs");
const write=m=>console.log(JSON.stringify(m)),reply=(id,result)=>write({id,result}),notify=(method,params)=>write({method,params});
const scope={threadId:"t",turnId:"a"},itemId="file"; let mode,changes;
read.on("line",l=>{
 const m=JSON.parse(l);
 if(m.method==="initialize") return reply(m.id,{});
 if(m.method==="initialized")return;
 if(m.method==="config/read")return reply(m.id,{config:{}});
 if(m.method==="account/read")return reply(m.id,{account:{type:"chatgpt"}});
 if(m.method==="model/list")return reply(m.id,{data:[{id:"test",isDefault:true}]});
 if(m.method==="thread/name/set")return reply(m.id,{});
 if(m.method==="thread/start"||m.method==="thread/resume")return reply(m.id,{thread:{id:"t",cwd:process.cwd(),path:${JSON.stringify(rollout)}},model:"test"});
 if(m.method==="turn/start"){
  mode=m.params.input[0].text;
  const path=mode==="locked"?"raw/input":"old.tsv";
  changes=[{path,kind:{type:"update",move_path:"output.tsv"},diff:"delta"}];
  reply(m.id,{turn:{id:"a"}}); notify("turn/started",{threadId:"t",turn:{id:"a"}});
  if(mode!=="unknown")notify("item/started",{...scope,item:{id:itemId,type:"fileChange",changes,status:"inProgress"}});
  if(mode==="withdrawn")setTimeout(()=>notify("item/completed",{...scope,item:{type:"fileChange",id:itemId,status:"declined",changes}}),60);
  return write({id:777,method:"item/fileChange/requestApproval",params:{...scope,itemId,startedAtMs:0}});
 }
 if(m.id===777){
  const decision=m.result.decision;notify("item/agentMessage/delta",{delta:decision});
  const status=decision==="decline"?"declined":mode==="fail"?"failed":"completed";
  if(mode!=="withdrawn")notify("item/completed",{...scope,item:{type:"fileChange",id:itemId,status,changes}});
  notify("turn/completed",{threadId:"t",turn:{id:"a",status:"completed"}});
 }
});`,
      { mode: 0o700 },
    );
    try {
      for (const [
        protectedPaths,
        permissionMode,
        mode,
        decision,
        ok,
        approvals,
        status,
      ] of [
        [[raw], "workspace_auto", "safe", "accept", true, 1, "completed"],
        [[raw], "workspace_auto", "deny", "decline", false, 1, "declined"],
        [[raw], "workspace_auto", "withdrawn", "decline", false, 1, "declined"],
        [[raw], "workspace_auto", "locked", "decline", false, 0, "declined"],
        [[raw], "workspace_auto", "unknown", "decline", false, 0, "declined"],
        [[raw], "read_only", "safe", "decline", false, 0, "declined"],
        [[], "workspace_auto", "unknown", "accept", true, 1, "completed"],
        [[], "workspace_auto", "fail", "accept", false, 1, "failed"],
      ] as const) {
        const events: any[] = [],
          asked: any[] = [];
        const handle = await session(
          root,
          {
            cwd: root,
            binaryPath: cli,
            providerId: "codex",
            modelId: "test",
            permissionMode,
            protectedPaths,
          },
          {
            onEvent: (e) => events.push(e),
            onApproval: async (req) => {
              asked.push(req);
              if (mode === "withdrawn")
                await new Promise((r) => setTimeout(r, 220));
              return mode === "deny" ? "deny" : "allow_once";
            },
          },
        );
        try {
          const out = await handle.send(mode);
          assert.equal(out.text, decision, mode);
          assert.equal(asked.length, approvals, mode);
          if (asked.length && mode !== "unknown") {
            assert.deepEqual(asked[0].detail.touchedFiles, [
              "old.tsv",
              "output.tsv",
            ]);
            assert.match(asked[0].summary, /output\.tsv/);
          }
          const ended = events.filter((e) => e.type === "tool.finished");
          assert.equal(ended.length, 1, mode);
          assert.equal(ended[0].nativeStatus, status, mode);
          assert.equal(ended[0].ok, ok, mode);
        } finally {
          await handle.close();
        }
      }
    } finally {
      if (oldHome===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=oldHome;
      if (oldSqlite===undefined) delete process.env.CODEX_SQLITE_HOME; else process.env.CODEX_SQLITE_HOME=oldSqlite;
      await rm(home, { recursive:true,force:true });
      await rm(root, { recursive: true, force: true });
    }
  },
);
