import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  writeFile,
  appendFile,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { allowsFixtureApproval, chooseModel, relayAcceptance } from "./relay-acceptance.mjs";
import { WebSocket } from "ws";

const args = process.argv.slice(2),
  option = (k, f) => (args.includes(k) ? args[args.indexOf(k) + 1] : f);
if (args.includes("--help")) {
  console.log(
    "node scripts/verify-live.mjs [--live] [--runtime daemon.cjs] [--node node-or-electron] [--only codex|opencode] [--stage starter|all|relay|profiles] [--direction forward|reverse] [--gemini-model id (catalog only)] [--opencode-model verified-free-id] [--timeout 120] [--out file.json] [--retain-fixture] [--wait-ready seconds] [--fixture-host PATH --resume-initial taskId|--resume-return taskId]",
  );
  process.exit();
}
if (liveFlag() && option("--only", "") === "antigravity")
  throw Error("Run the Antigravity file task interactively in the Glint window using your own prompt.");
const root = dirname(dirname(fileURLToPath(import.meta.url))),
  runtime = resolve(option("--runtime", "dist/app/runtime/daemon.cjs"));
const existing = option("--fixture-host", ""),
  resume = option("--resume-return", ""),
  resumeInitialId = option("--resume-initial", ""),
  retain = args.includes("--retain-fixture");
if ((resume || resumeInitialId) && !existing) throw Error("A resume requires its private fixture Host");
if (existing && ((!resume && !resumeInitialId) || (resume && resumeInitialId) || !liveFlag()))
  throw Error("A fixture attachment requires --live and exactly one resume mode.");
function liveFlag() {
  return args.includes("--live");
}
const binary = option("--node", process.execPath),
  home = existing
    ? dirname(await realpath(existing))
    : await realpath(await mkdtemp(join(tmpdir(), "glint-accept-")));
if (
  existing &&
  (dirname(home) !== (await realpath(tmpdir())) ||
    !basename(home).startsWith("glint-accept-") ||
    basename(existing) !== "state")
)
  throw Error("Expected private glint-accept test host.");
const data = join(home, "state"),
  out = resolve(option("--out", "docs/evidence/local-live.json"));
const providers = liveFlag() ? ["codex", "opencode"] : ["codex", "antigravity", "opencode"],
  only = option("--only", ""),
  live = args.includes("--live"),
  stage = option("--stage", "all");
const waitReady = Number(option("--wait-ready", 0));
if (!Number.isSafeInteger(waitReady) || waitReady < 0 || waitReady > 86400 || (waitReady && !retain)) throw Error("Invalid --wait-ready interval");
const time = Number(option("--timeout", 120)) * 1000,
  check = (b, k) => {
    if (!b) throw Error("VERIFY_" + k);
  };
const sha = (s) => createHash("sha256").update(s).digest("hex"),
  pending = new Map();
const observed = new Set();
const timelinePath = out + ".events.jsonl";
const ownerPath = join(home, "glint-verifier.json");
const previousOwner = existing && retain
  ? await readFile(ownerPath, "utf8").then(JSON.parse).catch(() => null)
  : null;
const nativeTiming = existing ? previousOwner?.nativeTiming : out + ".native.jsonl";
await mkdir(dirname(out), { recursive: true });
if (retain) {
  await writeFile(timelinePath, "", { mode: 0o600, flag: "wx" });
  if (!existing) {
    await writeFile(nativeTiming, "", { mode: 0o600, flag: "wx" });
    await writeFile(ownerPath, JSON.stringify({ nativeTiming }), { mode: 0o600, flag: "wx" });
  }
}
const result = {
  profiles: {},
  startedAt: new Date().toISOString(),
  runtime: basename(runtime),
  platform: process.platform,
  arch: process.arch,
  live,
  ...(live ? {interactiveOnly: ["antigravity"]} : {}),
  runtimeSha256: createHash("sha256")
    .update(await readFile(runtime))
    .digest("hex"),
  launcher: basename(binary),
  hostId: null,
  ...(retain ? {fixtureHost: data, timeline: basename(timelinePath), ...(nativeTiming ? {nativeTiming: basename(nativeTiming)} : {})} : {}),
  diagnostics: {},
  starters: {},
  chains: {},
  approvalPolicy:
    "exact fixture-only command and one matching native sandbox upgrade when required; everything else denied",
};
function reason(e) {
  const s = String(e?.message || e);
  if (/^ERR_\w+$/.test(e?.code)) return e.code;
  if (/^VERIFY_\w+$/.test(s)) return s;
  if (e?.code === "ENOENT") return "VERIFY_EXPECTED_OUTPUT_MISSING";
  if (/限额|容量|quota|rate.?limit/i.test(s)) return "UPSTREAM_QUOTA";
  if (/登录|auth/i.test(s)) return "NATIVE_LOGIN_REQUIRED";
  if (/网络|连接|network/i.test(s)) return "NATIVE_TRANSPORT";
  if (/超时|timeout/i.test(s)) return "NATIVE_TIMEOUT";
  if (/拒绝|permission/i.test(s)) return "NATIVE_REJECTED";
  return "VERIFY_UNCLASSIFIED";
}
async function capture(label, f) {
  console.log("[Glint] " + label);
  try {
    return await f();
  } catch (e) {
    return {
      passed: false, reason: reason(e),
      ...(e.rpcMethod ? { rpcMethod: e.rpcMethod } : {}),
      ...(e.causeCode ? { causeCode: e.causeCode } : {}),
    };
  }
}
const host = existing
  ? null
  : spawn(binary, [...(retain ? ["--require", join(root, "scripts/relay-native-timing.cjs")] : []), runtime], {
      cwd: root,
      env: {
        ...process.env,
        GLINT_HOME: data,
        ...(retain ? {GLINT_VERIFY_NATIVE_TIMING: nativeTiming} : {}),
        ...(binary === process.execPath ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      },
      detached: retain,
      stdio: "ignore",
    });
let ws;
async function connect() {
  let lock;
  for (let i = 0; i < 150; i++) {
    check(!host || host.exitCode === null, "HOST_EXITED");
    try {
      lock = JSON.parse(
        await readFile(join(data, "state/daemon.lock"), "utf8"),
      );
      break;
    } catch {}
    await sleep(100);
  }
  check(lock, "HOST_TIMEOUT");
  ws = new WebSocket("ws://127.0.0.1:" + lock.port + "/rpc");
  await new Promise((ok, no) => {
    ws.once("open", ok);
    ws.once("error", no);
  });
  ws.on("message", (b) => {
    const m = JSON.parse(b.toString());
    const f = pending.get(m.id);
    if (f) {
      pending.delete(m.id);
      f(m);
    }
  });
  const token = (await readFile(join(data, "state/auth-token"), "utf8")).trim();
  result.hostId = (await rpc("system.hello", { token })).hostId;
}
async function flushResult() {
  const temp = out + "." + process.pid + ".tmp";
  await writeFile(temp, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, out);
}
async function rpc(method, params = {}) {
  const response = await sendRpc(method, params);
  if (retain && method === "task.open") {
    const fresh = response.events.filter(e => !observed.has(e.seq));
    for (const e of fresh) observed.add(e.seq);
    if (fresh.length) await appendFile(timelinePath, fresh.map(e => JSON.stringify({
      seq: e.seq, ts: e.ts, taskId: e.taskId, segmentId: e.segmentId, type: e.type,
      ...(e.payload?.dispatchId ? { dispatchId: e.payload.dispatchId } : {}),
      ...(e.payload?.handoffId ? { handoffId: e.payload.handoffId } : {}),
      ...(e.payload?.decision ? { decision: e.payload.decision } : {}),
      ...(e.type === "segment.failed" ? { errorCategory: reason(e.payload?.message), errorCode: e.payload?.errorCode || e.payload?.code, causeCode: e.payload?.causeCode } : {}),
    })).join("\n") + "\n");
  }
  return response;
}
function sendRpc(method, params = {}) {
  const id = randomUUID();
  return new Promise((ok, no) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      no(Error("VERIFY_RPC_TIMEOUT"));
    }, 65000);
    pending.set(id, (m) => {
      clearTimeout(timer);
      if (m.error)
        no(
          Object.assign(Error(m.error.message), {
            code: m.error.data?.errorCode,
            causeCode: m.error.data?.causeCode,
            rpcMethod: method,
          }),
        );
      else ok(m.result);
    });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}
const instruction = (cmd, purpose) =>
  purpose +
  " After this command succeeds, stop all tools immediately and answer the request. The independent verifier reads the files. Do not compare, inspect, or validate them yourself. This is an isolated acceptance directory. Execute exactly this command in the current directory, with no network, other shell commands or other files.\n" +
  cmd;
function scoped(cwd, cmd) {
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  return cmd.replace(
    /\b(seed\.txt|proof\.txt|input\.csv|draft\.txt|counts\.tsv|report\.md)\b/g,
    (name) => quote(join(cwd, name)),
  );
}
async function finish(taskId, segmentId, cwd, cmd) {
  const limit = Date.now() + time,
    approvals = { allowed: 0, denied: 0 };
  while (Date.now() < limit) {
    const d = await rpc("task.open", { taskId }),
      s = d.segments.find((v) => v.id === segmentId);
    for (const a of d.pendingApprovals.filter(
      (v) => v.segmentId === segmentId,
    )) {
      const upgrade = a.detail?.toolCall?.rawInput?.BypassSandbox === true;
      const yes =
        allowsFixtureApproval(a, cwd, cmd, s.providerId) &&
        (upgrade
          ? approvals.allowed === 1 && !approvals.escalation
          : approvals.allowed === 0);
      if (yes && upgrade) approvals.escalation = true;
      approvals[yes ? "allowed" : "denied"]++;
      await rpc("approval.resolve", {
        approvalId: a.id,
        decision: yes ? "allow_once" : "deny",
      });
    }
    if (
      ["completed", "failed", "interrupted", "status_uncertain"].includes(
        s.status,
      )
    ) {
      const events = d.events.filter((e) => e.segmentId === segmentId);
      return {
        status: s.status,
        approvals,
        sessionObserved: !!s.vendorSessionId,
        turnObserved: !!s.vendorTurnId,
        reason:
          s.status === "completed"
            ? undefined
            : reason(
                events.filter((e) => e.payload?.message).at(-1)?.payload
                  ?.message || "unknown",
              ),
        text:
          events.filter((e) => e.type === "agent.message").at(-1)?.payload
            ?.text || "",
      };
    }
    await sleep(450);
  }
  await rpc("task.stop", { taskId, expectedSegmentId: segmentId }).catch(
    () => {},
  );
  return { status: "timeout_stop_requested", approvals, text: "" };
}
const publicTurn = ({ text, ...r }) => r;
async function profileTrial(id) {
  const software = id === "software-dev",
    providerId = software ? "codex" : "opencode";
  const cwd = await realpath(await mkdtemp(join(home, id + "-"))),
    q = (p) => "'" + join(cwd, p).replaceAll("'", "'\\''") + "'";
  const checks = {},
    trials = {};
  let cmd, envKey;
  const source = "export function add(left, right) { return left - right; }\n";
  if (software) {
    execFileSync("/usr/bin/git", ["init", "--quiet", cwd]);
    await writeFile(join(cwd, "sum.mjs"), source);
    execFileSync("/usr/bin/git", ["-C", cwd, "add", "--", "sum.mjs"]);
    cmd =
      "/usr/bin/sed -i '' 's/return left - right;/return left + right;/' " +
      q("sum.mjs");
  } else {
    execFileSync(
      "/usr/bin/python3",
      ["-m", "venv", "--without-pip", join(cwd, ".venv")],
      { timeout: 30000 },
    );
    await writeFile(join(cwd, "input.csv"), "id\nS01\nS02\nS02\nS03\n");
    await writeFile(join(cwd, "analyze.py"), await readFile(join(root, "tests/fixtures/plot-counts.py")));
    const envs = await rpc("env.scan", { cwd });
    envKey = envs.environments.find((e) => e.key?.startsWith("venv:"))?.key;
    check(envKey, "ENVIRONMENT_UNAVAILABLE");
    const inspected = await rpc("env.inspect", { cwd, envKey });
    check(inspected.valid, "ENVIRONMENT_INVALID");
    cmd = q(".venv/bin/python") + " " + q("analyze.py");
  }
  const request = {
    cwd,
    profileId: id,
    providerId,
    modelId: result.diagnostics[providerId].modelId,
    permissionMode: "workspace_auto",
    envKey,
    initialPrompt: instruction(
      cmd,
      software
        ? "Fix the arithmetic bug in the tracked add function."
        : "Run the prepared statistical analysis using this project’s chosen Python environment.",
    ),
    requestId: randomUUID(),
  };
  const a = await rpc("task.create", request);
  const dup = await rpc("task.create", request);
  const f = await finish(a.task.id, a.segment.id, cwd, cmd);
  Object.assign(trials, {
    fileTurn: publicTurn(f),
    taskId: a.task.id,
    segmentId: a.segment.id,
  });
  checks.completed = f.status === "completed";
  if (!checks.completed) return { profileId: id, providerId, checks, ...trials, passed: false };
  checks.sameTaskAndDispatch =
    a.task.id === dup.task.id && a.dispatchId === dup.dispatchId;
  const opened = await rpc("task.open", { taskId: a.task.id });
  checks.singleSegmentAndDelivery =
    opened.segments.length === 1 &&
    opened.events.filter((e) => e.type === "delivery.dispatching").length === 1;
  checks.profileFrozen =
    opened.segments[0].profileId === id && !!opened.segments[0].profileVersion;
  if (software) {
    const got = await readFile(join(cwd, "sum.mjs"), "utf8");
    checks.correctSource =
      got === source.replace("left - right", "left + right");
    if (checks.correctSource) {
      const module = await import(
        new URL("file://" + join(cwd, "sum.mjs")).href
      );
      checks.assertions = [
        [-1, 6, 5],
        [6, 2, 8],
        [0, 0, 0],
      ].every(([x, y, z]) => module.add(x, y) === z);
    }
    const diff = await rpc("fs.gitDiff", { taskId: a.task.id });
    checks.gitDiff =
      diff.isGitRepo &&
      diff.files.some(
        (p) => p.path === "sum.mjs" && p.patch?.includes("return left + right"),
      );
    const stopReq = {
      taskId: a.task.id,
      expectedSegmentId: a.segment.id,
      prompt:
        "Run /bin/sleep 20 in this acceptance workspace and then write one brief reply. Do not write files.",
      requestId: randomUUID(),
    };
    await rpc("task.sendPrompt", stopReq);
    let before;
    const deadline = Date.now() + 18000;
    do {
      before = await rpc("task.open", { taskId: a.task.id });
      if (
        before.pendingApprovals.length ||
        before.events.filter((e) => e.type === "provider.turn").length >= 2
      )
        break;
      await sleep(120);
    } while (Date.now() < deadline);
    const stop = await rpc("task.stop", {
      taskId: a.task.id,
      expectedSegmentId: a.segment.id,
    });
    const cut = await finish(a.task.id, a.segment.id, cwd, null);
    trials.stop = { requestStatus: stop.status, ...publicTurn(cut) };
    checks.nativeInterrupted = cut.status === "interrupted";
    checks.fileIntactAfterStop =
      (await readFile(join(cwd, "sum.mjs"), "utf8")) === got;
  } else {
    const tsv = await readFile(join(cwd, "counts.tsv"), "utf8").catch(() => "");
    checks.countsIndependent =
      tsv.trimEnd().split(/\r?\n/).join("|") ===
      "sample_id\tobserved_n|S01\t1|S02\t2|S03\t1";
    const plotView = () => rpc("fs.readFilePreview", { taskId: a.task.id, path: "plot.pdf" });
    const firstView = await plotView();
    const original = await readFile(join(cwd, "plot.pdf"));
    const firstPage = await rpc("fs.readFilePreview", { taskId: a.task.id, path: "counts.tsv", csvOffset: 1, csvLimit: 1 });
    checks.tablePage = firstPage.rows.length === 1 && firstPage.rows[0].join(",") === "S02,2";
    await writeFile(join(cwd, "input.csv"), "id\nS01\nS02\nS02\nS03\nS03\n");
    const redo = await rpc("task.sendPrompt", {
      taskId: a.task.id, expectedSegmentId: a.segment.id, requestId: randomUUID(),
      prompt: instruction(cmd, "The fixture has a new sample. Regenerate the counts and PDF."),
    });
    const second = await finish(a.task.id, a.segment.id, cwd, cmd);
    const secondView = await plotView();
    const revised = await readFile(join(cwd, "plot.pdf"));
    const chunk = await rpc("fs.readChunk", { taskId: a.task.id, path: "plot.pdf", mtimeMs: secondView.mtimeMs, offset: 0, length: revised.length });
    checks.replottedPdf = second.status === "completed" && firstView.kind === "pdf" && secondView.mtimeMs > firstView.mtimeMs &&
      !original.equals(revised) && revised.subarray(0, 5).toString() === "%PDF-" && revised.equals(Buffer.from(chunk.base64, "base64"));
    trials.plot = { firstSha256: sha(original), revisedSha256: sha(revised), dispatchId: redo.dispatchId, ...publicTurn(second) };
    const interpreter = JSON.parse(
      await readFile(join(cwd, "runtime.json"), "utf8").catch(() => "{}"),
    );
    checks.actualSelectedPython =
      !!interpreter.prefix &&
      (await realpath(interpreter.prefix)) ===
        (await realpath(join(cwd, ".venv")));
    const diff = await rpc("fs.gitDiff", { taskId: a.task.id });
    checks.nonGitChanges =
      !diff.isGitRepo && diff.files.some((p) => p.path === "counts.tsv");
  }
  return {
    profileId: id,
    providerId,
    modelId: request.modelId,
    checks,
    ...trials,
    passed: Object.values(checks).every(Boolean),
  };
}
const {starter, chain} = relayAcceptance({
  rpc, readFile, result, time,
  ...(retain ? { async onProgress(rec) {
    const name = rec.order[0] === "codex" ? "forward" : "reverse";
    result.chains[name] = rec;
    await flushResult();
  } } : {}),
  async createDirectory(label, files) {
    const cwd = await realpath(await mkdtemp(join(home, label + "-")));
    for (const [name, value] of Object.entries(files)) await writeFile(join(cwd, name), value);
    return cwd;
  },
});

try {
  await connect();
  if (retain) await flushResult();
  if (existing) {
    const task = (await rpc("task.open", {taskId: resume || resumeInitialId, limit: 1})).task;
    const cwd = await realpath(task.cwd);
    check(dirname(cwd) === home && /^relay-(?:codex-opencode|opencode-codex|codex-antigravity-opencode|codex-opencode-antigravity)-[A-Za-z0-9]{6}$/.test(basename(cwd)), "FIXTURE_SCOPE");
  }
  if (existing && resume) {
    const d = await rpc("task.open", { taskId: resume }),
      active = d.segments.at(-1),
      cwd = await realpath(d.task.cwd);
    check(
      dirname(cwd) === home &&
        [3, 4].includes(active.segmentIndex) &&
        active.providerId === "codex",
      "FIXTURE_SEGMENT",
    );
    const marker = d.events
      .filter((e) => e.type === "user.message" && !e.payload.handoffId)
      .map((e) => e.payload.text)
      .join(" ")
      .match(/review-[0-9a-f-]{36}/)?.[0];
    check(marker, "SOURCE_MARKER");
    const readBack = scoped(cwd, "/bin/cat counts.tsv report.md");
    const prompt = instruction(
      readBack,
      "Read the actual files now. Return a JSON object with fields count_file (TSV basename), report_file (Markdown basename), total_rows (integer), unique_ids (integer), duplicated_id, review_word. Use the actual records and our prior conversation.",
    );
    const incoming = d.handoffs.find(h => h.toSegmentId === active.id);
    let note = prompt;
    let rejectedDispatchId;
    if (incoming?.state === "rejected") {
      const {handoff} = await rpc("handoff.get", {handoffId:incoming.id});
      rejectedDispatchId = handoff.receipt?.id;
      check(rejectedDispatchId && !d.hasMore && !active.vendorSessionId &&
        d.events.some(e => e.type === "delivery.rejected" && e.payload.dispatchId === rejectedDispatchId) &&
        !d.events.some(e => e.type === "delivery.dispatching" && e.payload.dispatchId === rejectedDispatchId), "RETURN_NOT_PROVEN_UNSENT");
      note = handoff.compiledPrompt;
      check(note.includes(marker) && note.includes(readBack), "FROZEN_RETURN_PROMPT");
    }
    const corrective = await rpc("task.sendPrompt", {
      taskId: resume,
      expectedSegmentId: active.id,
      prompt: note,
      requestId: randomUUID(),
    });
    const turn = await finish(resume, active.id, cwd, readBack);
    let proof = {};
    for (const match of [...turn.text.matchAll(/[{][^{}]*[}]/g)].reverse()) {
      try {
        const v = JSON.parse(match[0]);
        if (v.review_word) {
          proof = v;
          break;
        }
      } catch {}
    }
    const checks = {
      countFile: proof.count_file === "counts.tsv",
      reportFile: proof.report_file === "report.md",
      total: proof.total_rows === 4,
      unique: proof.unique_ids === 3,
      repeated: proof.duplicated_id === "S02",
      word: proof.review_word === marker,
    };
    result.returnVerification = {
      taskId: resume,
      dispatchId: corrective.dispatchId,
      ...(rejectedDispatchId ? {previousRejectedDispatchId: rejectedDispatchId, frozenHandoffId: incoming.id, promptSha256: sha(note)} : {}),
      segmentId: active.id,
      ...publicTurn(turn),
      checks,
      passed:
        turn.status === "completed" && Object.values(checks).every(Boolean),
    };
  } else {
    const installed = (await rpc("provider.list")).providers;
    const selected = providers.filter((id) =>
      (!only || id === only) && (stage !== "profiles" || id !== "antigravity")
    );
    const readyDeadline = Date.now() + waitReady * 1000;
    for (const id of selected) {
      let attempts = 0;
      do {
        attempts++;
        result.diagnostics[id] = await capture("diagnostics " + id, async () => {
          const provider = installed.find((entry) => entry.id === id);
          const { models } = await rpc("provider.listModels", { providerId: id, forceRefresh: attempts > 1 });
          const wanted = id === "antigravity" ? option("--gemini-model", "")
            : id === "opencode" ? option("--opencode-model", "") : "";
          const model = wanted ? models.find(m => m.id === wanted && (id !== "opencode" || m.verifiedFree === true)) : chooseModel(id, models);
          check(model, "ELIGIBLE_MODEL_MISSING");
          return { passed: true, version: provider.version, modelId: model.id,
            route: { opencode: "official_free_only", codex: "native_chatgpt", antigravity: "native_acp_gemini" }[id] };
        });
        if (retain) {
          result.diagnosticAttempts ??= [];
          const { passed, reason, modelId }=result.diagnostics[id];
          result.diagnosticAttempts.push({ at: new Date().toISOString(), provider: id, passed, reason, modelId });
          await flushResult();
        }
        if (result.diagnostics[id].passed || Date.now() >= readyDeadline) break;
        await sleep(Math.min(20000, readyDeadline - Date.now()));
      } while (Date.now() < readyDeadline);
    }
    if (live && (stage === "all" || stage === "starter")) {
      for (const id of selected) {
        result.starters[id] = result.diagnostics[id].passed
          ? await capture("file task " + id, () => starter(id))
          : { passed: false, reason: "DIAGNOSIS_BLOCKED" };
      }
    }
    if (live && stage === "profiles")
      await Promise.all(
        ["software-dev", "data-analysis"].filter((id) =>
          !only || only === (id === "software-dev" ? "codex" : "opencode")
        ).map(async (id) => {
          const p = id === "software-dev" ? "codex" : "opencode";
          result.profiles[id] = result.diagnostics[p]?.passed
            ? await capture("profile " + id, () => profileTrial(id))
            : { passed: false, reason: "DIAGNOSIS_BLOCKED" };
        }),
      );
    if (live && (stage === "all" || stage === "relay") && !only)
      for (const [name, ids] of [
        ["forward", providers],
        ["reverse", [...providers].reverse()],
      ]) {
        const direction = option("--direction", "");
        if (direction && direction !== name) continue;
        const ready = ids.every(
          (id) =>
            result.diagnostics[id]?.passed &&
            result.starters[id]?.reason !== "UPSTREAM_QUOTA",
        );
        result.chains[name] = ready
          ? await capture("relay " + name, () => chain(ids, resumeInitialId || undefined))
          : {
              passed: false,
              reason: "UPSTREAM_OR_DIAGNOSIS_BLOCKED",
              order: [...ids, ids[0]],
            };
      }
  }
} catch (e) {
  result.error = reason(e);
} finally {
  const keepRunning = retain && !existing && Object.values(result.chains).some(c => !c.passed && c.taskId);
  if (!existing && !keepRunning && ws?.readyState === WebSocket.OPEN)
    await rpc("system.shutdown", { stopRunningTasks: true }).catch(() => {});
  ws?.terminate();
  const wait = Date.now() + 2500;
  if (keepRunning) host?.unref();
  else {
    while (host && host.exitCode === null && Date.now() < wait) await sleep(100);
    if (host && host.exitCode === null) host.kill("SIGTERM");
  }
  if (retain) result.privateHostRetained = !!existing || !!keepRunning;
  result.finishedAt = new Date().toISOString();
  await mkdir(dirname(out), { recursive: true });
  await flushResult();
  if (!existing && !retain)
    await rm(home, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 160,
    });
}
console.log("Receipt " + out);
if (
  result.error ||
  result.returnVerification?.passed === false ||
  [
    ...Object.values(result.diagnostics),
    ...Object.values(result.starters),
    ...Object.values(result.chains),
    ...Object.values(result.profiles),
  ].some((v) => !v.passed)
)
  process.exitCode = 1;
