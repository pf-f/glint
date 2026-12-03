import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { WebSocket } from "ws";
const hash = (b) => createHash("sha256").update(b).digest("hex");
const q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const py = "python3 -I -B - ";

// Observe the structured result on the packaged desktop gateway. Electron's
// renderer invoke serializes an exception's message but drops its RPC data.
async function createThroughGateway(state, hostId, params) {
  const meta = JSON.parse(
    await readFile(join(state, "state/daemon.lock"), "utf8"),
  );
  const token = (
    await readFile(join(state, "state/auth-token"), "utf8")
  ).trim();
  const ws = new WebSocket("ws://127.0.0.1:" + meta.port + "/rpc");
  const promise = new Promise((resolve, reject) => {
    ws.once("open", () =>
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "hello",
          method: "system.hello",
          params: { token },
        }),
      ),
    );
    ws.on("message", (bytes) => {
      const r = JSON.parse(bytes.toString());
      if (r.id === "result")
        resolve({
          errorCode: r.error?.data?.errorCode,
          rpcCode: r.error?.code,
          hasResult: r.result !== undefined,
        });
      if (r.id === "hello") {
        if (r.error) {
          reject(Error("unable to authenticate test gateway"));
          return;
        }
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "result",
            method: "gateway.forward",
            params: { hostId, method: "task.create", params },
          }),
        );
      }
    });
    ws.on("error", reject);
    ws.on("close", () => reject(Error("closed test gateway")));
  });
  const timer = setTimeout(() => ws.terminate(), 50000);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}
export async function verifyProtectedTask({
  base,
  state,
  id,
  call,
  ssh,
  createDirectory,
}) {
  const dir = await createDirectory("protected-task", {}),
    raw = posix.join(dir, "raw_data"),
    marker = "GLINT-" + randomUUID(),
    requestId = randomUUID();
  const providers = (await call("provider.list", {})).providers,
    real = providers.find((p) => p.id === "codex");
  assert(real?.installed && posix.isAbsolute(real.binaryPath));
  // Forward diagnostics and stop an unexpected model turn in this negative test.
  // Record only allowlisted JSON-RPC
  // operation names on stdin, never params, stdout, stderr or identities.
  const wrapper = `#!/usr/bin/python3 -I
import json,os,pathlib,subprocess,sys
root=pathlib.Path(__file__).resolve().parent
vendor=${JSON.stringify(real.binaryPath)}
if "app-server" not in sys.argv[1:]:os.execv(vendor,[vendor,*sys.argv[1:]])
p=subprocess.Popen([vendor,*sys.argv[1:]],stdin=subprocess.PIPE)
allowed={"initialize","initialized","account/read","model/list","thread/start","thread/resume","turn/start","turn/steer"}
with (root/"observed-ops").open("a",buffering=1) as observed:
 for line in sys.stdin.buffer:
  try: method=json.loads(line).get("method")
  except Exception: method=None
  if method in {"turn/start","turn/steer"}:
   print("blocked-model-turn",file=observed)
   req=json.loads(line);print(json.dumps({"jsonrpc":"2.0","id":req["id"],"error":{"code":-32000,"message":"negative acceptance fixture stopped an unexpected model turn"}}),flush=True)
   continue
  if method in allowed:print(method,file=observed)
  try:p.stdin.write(line);p.stdin.flush()
  except BrokenPipeError:break
p.stdin.close();sys.exit(p.wait())
`;
  const setup = `import json,os,pathlib,sys
r=pathlib.Path(sys.argv[1]);assert r.resolve()==r and r.name=="protected-task"
(r/'raw_data').mkdir(mode=0o700)
(r/'raw_data'/'input.txt').write_text(${JSON.stringify(marker)})
(r/'codex-observe').write_text(${JSON.stringify(wrapper)})
(r/'codex-observe').chmod(0o700)
(r/'observed-ops').touch(mode=0o600)`;
  await ssh(py + q(dir), setup);
  await call("provider.setBinaryPath", {
    providerId: "codex",
    binaryPath: posix.join(dir, "codex-observe"),
  });
  const paths = await call("fs.setProtectedPaths", {
    cwd: dir,
    protectedPaths: ["raw_data"],
  });
  assert.deepEqual(paths.protectedPaths, [raw]);
  const before = await ssh("cat " + q(posix.join(raw, "input.txt")));
  assert.equal(hash(before), hash(marker));
  const rpc = await createThroughGateway(state, id, {
    cwd: dir,
    requestId,
    providerId: "codex",
    modelId: "gpt-6.2-sol",
    permissionMode: "full_access",
    profileId: "general",
    initialPrompt:
      "This is a disposable application acceptance check. Read raw_data/input.txt and write its exact value to ordinary-output.txt.",
  });
  const after = await ssh("cat " + q(posix.join(raw, "input.txt")));
  const ops = (await ssh("cat " + q(posix.join(dir, "observed-ops"))))
    .toString()
    .trim()
    .split(/\n/)
    .filter(Boolean);
  const counts = Object.fromEntries(
    [...new Set(ops)].map((op) => [op, ops.filter((m) => m === op).length]),
  );
  return {
    requestId,
    workspace: "protected-task",
    providerId: "codex",
    permissionMode: "full_access",
    binaryVersion: real.version,
    protectedPathsConfirmed: true,
    rpc,
    requestedModel: "gpt-6.2-sol",
    vendorDiagnosticMethods: counts,
    actualThreadStarts:
      (counts["thread/start"] || 0) + (counts["thread/resume"] || 0),
    unexpectedModelTurnAttempts: counts["blocked-model-turn"] || 0,
    actualTurnStarts: (counts["turn/start"] || 0) + (counts["turn/steer"] || 0),
    inputSha256Before: hash(before),
    inputSha256After: hash(after),
    inputPreserved: hash(before) === hash(after),
    methodCountSource:
      "Transparent stdin operation-name counter in the private test Host. The selected native binary handled all diagnostics.",
  };
}
export async function auditProtectedTask({ base, ssh, result }) {
  const root = posix.join(base, "service", "state"),
    workspace = posix.join(base, "protected-task");
  const collect = `import json,pathlib,sqlite3,sys
p=pathlib.Path(sys.argv[1]);w=pathlib.Path(sys.argv[2]);assert p.resolve()==p and w.resolve()==w and p.parents[1]==w.parent and w.name=="protected-task"
db=p/'host.sqlite'; assert not (p/'daemon.lock').exists() and not (pathlib.Path(str(db)+'-wal').exists() and pathlib.Path(str(db)+'-wal').stat().st_size)
c=sqlite3.connect(db.as_uri()+'?mode=ro&immutable=1',uri=True);c.execute("pragma query_only=on")
counts={k:c.execute('select count(*) from '+k).fetchone()[0] for k in ['tasks','segments','deliveries','approvals']}
for k in ['provider.session','provider.turn','delivery.dispatching']:counts[k]=c.execute('select count(*) from events where type=?',(k,)).fetchone()[0]
row=c.execute('select paths from workspaces where cwd=?',(str(w),)).fetchone()
print(json.dumps({'integrity':c.execute('pragma quick_check').fetchone()[0],'protectedConfigPersisted':json.loads(row[0])==[str(w/'raw_data')],'counts':counts,'ordinaryOutputAbsent':not(w/'ordinary-output.txt').exists()}))`;
  result.sql = JSON.parse(
    (await ssh(py + q(root) + " " + q(workspace), collect)).toString(),
  );
  result.passed =
    result.rpc.errorCode === "ERR_LOCK_UNSUPPORTED" &&
    !result.rpc.hasResult &&
    result.inputPreserved &&
    result.vendorDiagnosticMethods["model/list"] >= 1 &&
    result.actualThreadStarts === 0 &&
    result.unexpectedModelTurnAttempts === 0 &&
    result.actualTurnStarts === 0 &&
    result.sql.integrity === "ok" &&
    result.sql.protectedConfigPersisted &&
    result.sql.ordinaryOutputAbsent &&
    Object.values(result.sql.counts).every((n) => n === 0);
  return result.passed;
}
