import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { session } from "../packages/daemon/src/providers/session.ts";
import { hostRequestTimeout } from "../packages/daemon/src/transport.ts";
import { codexEnvironment } from "../packages/daemon/src/providers/state.ts";

async function fixture() {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "glint-branch-test-")),
  );
  const dataDir = join(dir, "host"),
    cli = join(dir, "vendor"),
    log = join(dir, "protocol.jsonl"),
    mode = join(dir, "mode");
  await writeFile(log, "");
  await writeFile(mode, "normal");
  await mkdir(dataDir);
  await writeFile(
    cli,
    `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
const record = (r) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(r)+'\\n');
if (process.argv.includes('--version')) { record({method:'version'});console.log('2.4.2'); process.exit(0); }
const send = o => console.log(JSON.stringify({jsonrpc:'2.0', ...o}));
const update = (sessionId,text) => send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
const models = {currentModelId:'opencode/glint-free', availableModels:[{modelId:'opencode/glint-free'}]};
require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
 const m=JSON.parse(line);if(!m.method) {record({callback:m.result});return}
 record({method:m.method, home:process.env.HOME, session:m.params.sessionId, codexHome:process.env.CODEX_HOME, config:process.env.OPENCODE_CONFIG_CONTENT});
 if(m.method==='initialize')return send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'OpenCode'},agentCapabilities:{loadSession:mode!=='unsupported'}}});
 if(m.method==='session/new')return send({id:m.id,result:{sessionId:'native-a2',models}});
 if(m.method==='session/load'){
  update(m.params.sessionId,'old');send({id:75,method:'session/request_permission',params:{sessionId:m.params.sessionId,toolCall:{title:'old'},options:[]}});
  if(mode==='missing')return send({id:m.id,error:{code:-32002,message:'session does not exist'}});
  if(mode==='network')return send({id:m.id,error:{code:-32603,message:'network connection timed out'}});
  return send({id:m.id,result:{models,...(mode==='wrong'?{sessionId:'different'}:{})}});
 }
 if(m.method==='session/set_model')return send({id:m.id,result:mode==='model'?{modelId:'unexpected'}:{}});
 if(m.method==='session/prompt'){
  update('other','wrong');update(m.params.sessionId,'live');
  return send({id:m.id,result:{stopReason:'end_turn'}});
 }
});
`,
    { mode: 0o700 },
  );
  return {
    dir,
    dataDir,
    cli,
    log,
    mode,
    records: async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
  };
}
function freeResponse() {
  return Response.json({
    data: [
      {
        id: "glint-free",
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      },
    ],
  });
}
test("trusted OpenCode reviews pin free helpers, limit native tools and require an independent unlocked member", { skip: process.platform === "win32" }, async () => {
  const f = await fixture();
  const original = globalThis.fetch;
  const source = join(f.dir,"source");
  const cwd = join(f.dir,"member");
  try {
    await Promise.all([mkdir(source),mkdir(cwd)]);
    globalThis.fetch = async () => freeResponse();
    const p = {providerId:"opencode", binaryPath:f.cli, modelId:"opencode/glint-free", cwd,
      parallelSourceRoot:source, collaborationProtection:"trusted", permissionMode:"read_only"};
    for (const change of [{protectedPaths:[cwd]}, {parallelIsolation:true}, {cwd:source}, {permissionMode:"full_access"}]) {
      await assert.rejects(session(f.dataDir, {...p,...change}));
    }
    assert.deepEqual(await f.records(), []);
    const handle = await session(f.dataDir,p);
    try { assert.equal(handle.vendorSessionId,"native-a2"); }
    finally { await handle.close(); }
    const log = await f.records();
    const config = JSON.parse(log.find(entry => entry.method === "initialize").config);
    assert.deepEqual(config.permission, { "*":"deny", read:"ask", external_directory:"deny" });
    assert.deepEqual(config.enabled_providers, ["opencode"]);
    assert.equal(config.model, p.modelId);
    assert.equal(config.small_model, p.modelId);
    assert.ok(Object.values(config.agents).every(agent => (agent as any).model === p.modelId));
    assert.ok(!log.some(entry => entry.method === "session/prompt"));
  } finally {
    globalThis.fetch = original;
    await rm(f.dir,{recursive:true,force:true});
  }
});
test(
  "native ACP resume verifies identity, suppresses replay and preserves original OpenCode storage scope",
  { skip: process.platform === "win32" },
  async () => {
    const f = await fixture(),
      original = globalThis.fetch;
    try {
      globalThis.fetch = async () => freeResponse();
      const base = {
        providerId: "opencode",
        modelId: "opencode/glint-free",
        cwd: f.dir,
        binaryPath: f.cli,
        permissionMode: "workspace_auto",
        branchId: "branch",
        storageScopeId: "old-segment",
        segmentId: "replacement-segment",
        vendorSessionId: "native-a",
      };
      let approvals = 0;
      const text: string[] = [];
      const h = await session(f.dataDir, base, {
        onApproval: async () => {
          approvals++;
          return "deny";
        },
        onEvent: (e) => {
          if (e.type === "agent.delta") text.push(e.text);
        },
      });
      assert.equal(h.vendorSessionId, "native-a");
      assert.equal(h.loadSession, true);
      assert.deepEqual(text, []);
      const result = await h.send("new prompt");
      await h.close();
      assert.equal(result.text, "live");
      assert.deepEqual(text, ["live"]);
      assert.equal(approvals, 0);
      const expected = createHash("sha256")
        .update(JSON.stringify(["old-segment", "workspace_auto", []]))
        .digest("hex")
        .slice(0, 32);
      assert.equal(
        (await f.records()).find((r) => r.method === "session/load").home,
        join(f.dataDir, "provider-state", "free-opencode", expected),
      );
      for (const [mode, code] of [
        ["wrong", "ERR_BRANCH_IDENTITY_CHANGED"],
        ["missing", "ERR_BRANCH_UNAVAILABLE"],
        ["network", "ERR_PROVIDER_NETWORK"],
        ["unsupported", "ERR_RESUME_UNSUPPORTED"],
      ]) {
        await writeFile(f.mode, mode);
        await assert.rejects(session(f.dataDir, base), { code });
      }
      assert.equal(
        (await f.records()).some((r) => r.method === "session/new"),
        false,
      );
      await writeFile(f.mode, "model");
      const wrong = await session(f.dataDir, base);
      await assert.rejects(wrong.send("never sent"), {
        code: "ERR_MODEL_UNAVAILABLE",
      });
      await wrong.close();
      assert.equal(
        (await f.records()).filter((r) => r.method === "session/prompt").length,
        1,
      );
    } finally {
      globalThis.fetch = original;
      await rm(f.dir, { recursive: true, force: true });
    }
  },
);
test(
  "cold and concurrent diagnostics stay targeted, retain display cache, verify price before starting ACP",
  { skip: process.platform === "win32" },
  async () => {
    const f = await fixture(),
      original = globalThis.fetch;
    try {
      const a = createAdapters({ dataDir: f.dataDir });
      const cold: any = await a.call("provider.list", { cachedOnly: true });
      assert.equal(cold.providers.length, 3);
      assert.ok(cold.providers.every((p: any) => p.installed === null));
      await a.call("provider.setBinaryPath", {
        providerId: "opencode",
        customPath: f.cli,
      });
      let prices = 0;
      globalThis.fetch = async () => {
        prices++;
        return freeResponse();
      };
      const probe = () =>
        a.call("provider.listModels", {
          providerId: "opencode",
          forceRefresh: true,
        });
      await Promise.all([probe(), probe(), probe()]);
      assert.equal(prices, 1);
      assert.equal(
        (await f.records()).filter((r) => r.method === "session/new").length,
        1,
      );
      const restart = createAdapters({ dataDir: f.dataDir });
      const saved: any = await restart.call("provider.listModels", {
        providerId: "opencode",
        cachedOnly: true,
      });
      assert.equal(saved.status, "ready");
      assert.equal(saved.models[0].verifiedFree, true);
      const count = (await f.records()).length;
      globalThis.fetch = async () => new Response("denied", { status: 403 });
      await assert.rejects(
        session(f.dataDir, {
          providerId: "opencode",
          cwd: f.dir,
          binaryPath: f.cli,
          modelId: "opencode/glint-free",
        }),
        { code: "ERR_FREE_MODEL_UNCONFIRMED" },
      );
      assert.equal((await f.records()).length, count);
      await assert.rejects(
        restart.resolveLaunch({
          providerId: "opencode",
          cwd: f.dir,
          noProbe: true,
        }),
        { code: "ERR_FREE_MODEL_UNCONFIRMED" },
      );
    } finally {
      globalThis.fetch = original;
      await rm(f.dir, { recursive: true, force: true });
    }
  },
);
test(
  "Codex sign-in, diagnostics and runtime share the user's configured directories",
  async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "glint-codex-home-")));
    const home = join(dir, "personal"), sqlite = join(dir, "index");
    const cli = join(dir, "codex");
    try {
      const oldHome = process.env.CODEX_HOME, oldSqlite = process.env.CODEX_SQLITE_HOME;
      t.after(() => {
        for (const [key,value] of [["CODEX_HOME",oldHome],["CODEX_SQLITE_HOME",oldSqlite]] as const) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      });
      process.env.CODEX_HOME = home;
      process.env.CODEX_SQLITE_HOME = sqlite;
      assert.deepEqual(await codexEnvironment(), { CODEX_HOME: home, CODEX_SQLITE_HOME: sqlite });
      await mkdir(home);
      await mkdir(sqlite);
      await writeFile(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const adapter = createAdapters({dataDir: dir});
      await adapter.call("provider.setBinaryPath", {providerId:"codex",customPath:cli});
      const route=await adapter.call("provider.loginEnvironment", {providerId:"codex"});
      assert.ok("args" in route && "env" in route);
      assert.deepEqual(route.args, ["login"]);
      assert.deepEqual(route.env, { CODEX_HOME: home, CODEX_SQLITE_HOME: sqlite });
      await assert.rejects(realpath(join(dir, "provider-state", "codex")), {code:"ENOENT"});
    } finally { await rm(dir, {recursive:true,force:true}); }
  },
);

test(
  "migrated Codex branch only reads and resumes its original thread after exact native ID checks",
  { skip: process.platform === "win32" },
  async () => {
    const f = await fixture();
    try {
      await writeFile(
        f.cli,
        `#!${process.execPath}
const fs=require('node:fs');const log=${JSON.stringify(f.log)}, mode=fs.readFileSync(${JSON.stringify(f.mode)},'utf8');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);fs.appendFileSync(log,JSON.stringify({method,threadId:params?.threadId,turns:params?.includeTurns})+'\\n');
 if(id==null)return;let result={};
 if(method==='account/read')result={account:{type:'chatgpt'}};
 if(method==='model/list')result={data:[{model:'sample',isDefault:true}]};
 if(method==='thread/read')result={thread:{id:mode==='wrong-read'?'different':params.threadId}};
 if(method==='thread/resume' && mode==='writer-busy'){
   console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32600,message:'thread confidential-thread-id already has an active writer'}}));return;
 }
 if(method==='thread/resume')result={thread:{id:mode==='wrong-resume'?'different':params.threadId},model:'sample',modelProvider:'openai'};
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});`,
        { mode: 0o700 },
      );
      const launch = {
        providerId: "codex",
        modelId: "sample",
        nativeStorageRoute: "legacy_codex",
        vendorSessionId: "legacy-thread",
        binaryPath: f.cli,
        cwd: f.dir,
      };
      const restored = await session(f.dataDir, launch);
      assert.equal(restored.vendorSessionId, "legacy-thread");
      await restored.close();
      let methods = await f.records();
      assert.deepEqual(
        methods
          .filter((x) => x.method === "thread/read")
          .map((r) => [r.threadId, r.turns]),
        [["legacy-thread", false]],
      );
      assert.equal(
        methods.filter((x) => x.method === "thread/resume").length,
        1,
      );
      await writeFile(f.mode, "writer-busy");
      await assert.rejects(session(f.dataDir, launch), (error: any) =>
        error.code === "ERR_CODEX_WRITER_BUSY" && error.delivery === "not_sent" &&
        error.message.includes("关闭这条会话") && !error.message.includes("confidential-thread-id"));
      for (const mode of ["wrong-read", "wrong-resume"]) {
        await writeFile(f.mode, mode);
        await assert.rejects(session(f.dataDir, launch), {
          code: "ERR_BRANCH_IDENTITY_CHANGED",
        });
      }
      await assert.rejects(
        session(f.dataDir, { ...launch, vendorSessionId: undefined }),
        { code: "ERR_BRANCH_UNAVAILABLE" },
      );
      methods = await f.records();
      assert.equal(
        methods.filter((x) => x.method === "thread/resume").length,
        3,
      );
      assert.ok(
        methods.every(
          (x) =>
            !["turn/start", "thread/start", "thread/list"].includes(x.method),
        ),
      );
    } finally {
      await rm(f.dir, { recursive: true, force: true });
    }
  },
);

test(
  "OpenCode's empty-session handshake outlasts the general RPC deadline, with an end-to-end gateway budget",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(),
      previous = globalThis.fetch,
      timer = globalThis.setTimeout;
    const waits: number[] = [];
    t.mock.method(
      globalThis,
      "setTimeout",
      (callback: (...args: any[]) => void, ms: number, ...rest: any[]) => {
        waits.push(ms);
        // The shorter deadline elapses while the fixture executable is still starting.
        return Reflect.apply(timer, globalThis, [
          callback,
          ms === 25_000 ? 1 : ms,
          ...rest,
        ]);
      },
    );
    try {
      globalThis.fetch = async () => freeResponse();
      const opened = await session(
        f.dataDir,
        { cwd: f.dir, providerId: "opencode", binaryPath: f.cli },
        {},
        true,
      );
      try {
        assert.equal(opened.offeredModels[0]?.id, "opencode/glint-free");
      } finally {
        await opened.close();
      }
      assert(waits.filter((ms) => ms > 25_000 && ms <= 90_000).length >= 2);
      const calls = (await f.records()).map((row) => row.method);
      assert.deepEqual(calls, ["initialize", "session/new"]);
      const params = { providerId: "opencode" };
      assert.equal(hostRequestTimeout("provider.listModels", params), 180_000);
      assert.equal(
        hostRequestTimeout("gateway.forward", {
          method: "provider.listModels",
          params,
        }),
        180_000,
      );
      assert.equal(
        hostRequestTimeout("provider.listModels", {
          ...params,
          cachedOnly: true,
        }),
        120_000,
      );
      assert.equal(
        hostRequestTimeout("provider.listModels", { providerId: "codex" }),
        120_000,
      );
    } finally {
      globalThis.fetch = previous;
      await rm(f.dir, { recursive: true, force: true });
    }
  },
);
