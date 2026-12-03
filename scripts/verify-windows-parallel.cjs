// This check runs only inside the freshly installed desktop on the specified QA machine.
const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The install check supplies the freshly diagnosed native catalogue. The Host
// independently rechecks each exact model's official price before sending.
function selectFreePair(models, requested) {
  const approved = new Map(
    models
      .filter((m) => m.verifiedFree === true && m.id.startsWith("opencode/"))
      .map((m) => [m.id, m]),
  );
  assert.ok(approved.size, "No verified-free OpenCode Zen model available");
  if (requested !== undefined) {
    const ids = requested.split(",").map((value) => value.trim());
    assert.ok(
      ids.length === 2 && ids.every((id) => approved.has(id)),
      "GLINT_WINDOWS_PARALLEL_MODELS must name exactly two currently verified-free OpenCode Zen entries",
    );
    assert.ok(
      ids[0] !== ids[1] || approved.size === 1,
      "Choose two distinct models when more than one verified-free entry is available",
    );
    return ids.map((id) => approved.get(id));
  }
  const available = [...approved.values()];
  const first = approved.get("opencode/big-pickle") ?? available[0];
  return [first, available.find((m) => m.id !== first.id) ?? first];
}

// Walk only the private QA checkout. Include empty directories and every file.
// Reject links and non-regular files before reading any content into a digest.
async function snapshot(root) {
  assert.equal(
    path.relative(path.resolve(root), await fs.realpath(root)),
    "",
    "Aliased QA root",
  );
  const tree = [];
  async function visit(directory) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name);
      const rel = path.relative(root, file).split(path.sep).join("/");
      const st = await fs.lstat(file);
      assert.ok(
        !st.isSymbolicLink() && !path.relative(file, await fs.realpath(file)),
        "Aliased fixture entry: " + rel,
      );
      if (st.isDirectory()) {
        tree.push({ path: rel, kind: "directory" });
        await visit(file);
      } else {
        assert.ok(
          st.isFile() && st.nlink === 1,
          "Non-private fixture file: " + rel,
        );
        const handle = await fs.open(file, "r");
        try {
          const opened = await handle.stat();
          assert.ok(
            opened.isFile() &&
              opened.dev === st.dev &&
              opened.ino === st.ino &&
              opened.nlink === 1,
            "Fixture changed before reading: " + rel,
          );
          tree.push({
            path: rel,
            kind: "file",
            sha256: sha(await handle.readFile()),
          });
        } finally {
          await handle.close();
        }
      }
    }
  }
  await visit(root);
  return tree;
}

function withReport(tree, digest) {
  assert.ok(
    tree.some((item) => item.path === "report.txt" && item.kind === "file"),
  );
  return tree.map((item) =>
    item.path === "report.txt" ? { ...item, sha256: digest } : item,
  );
}

function contains(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return (
    !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)
  );
}

async function segmentEvents(rpc, detail, member) {
  const events = [...detail.events];
  let page = detail;
  while (page.hasMore) {
    const cursor = page.nextSeq;
    page = await rpc("events.list", {
      taskId: member.taskId,
      afterSeq: cursor,
      untilSeq: detail.untilSeq,
      limit: 1000,
    });
    assert.ok(
      !page.hasMore || page.nextSeq > cursor,
      "Event history stopped advancing",
    );
    events.push(...page.events);
  }
  return events.filter(
    (e) => e.taskId === member.taskId && e.segmentId === member.segmentId,
  );
}

async function fixtureApproval(a, cwd, marker, baseline, command, sessionId, sourcePath) {
  if (a.kind !== "session/request_permission") return false;
  const d = a.detail || {},
    t = d.toolCall || {},
    r = t.rawInput || {};
  if (
    Object.keys(d).some(
      (k) => !["sessionId", "toolCall", "options"].includes(k),
    ) ||
    !sessionId ||
    d.sessionId !== sessionId ||
    typeof t.toolCallId !== "string" ||
    !t.toolCallId ||
    !d.options?.some((o) => o.kind === "allow_once")
  )
    return false;
  if (
    Object.keys(t).some(
      (k) =>
        ![
          "toolCallId",
          "name",
          "title",
          "kind",
          "status",
          "locations",
          "rawInput",
          "content",
        ].includes(k),
    )
  )
    return false;
  if (t.kind === "read" && ["read","read_file"].includes(t.name)) {
    const paths=["filePath","file_path","path"].filter(key=>Object.hasOwn(r,key));
    if (paths.length!==1 || typeof r[paths[0]]!=="string" || r[paths[0]].split(/[\\/]/).includes("..") ||
        Object.keys(r).some(key=>key!==paths[0] && (!["offset","limit"].includes(key) || !Number.isSafeInteger(r[key]) || r[key]<0)))
      return false;
    const target=path.resolve(cwd,r[paths[0]]);
    if (!["report.txt",sourcePath].some(file=>path.relative(path.join(cwd,file),target)==="") ||
        !Array.isArray(t.locations ?? []) || (t.locations || []).some(l=>typeof l.path!=="string" || path.relative(path.resolve(cwd,l.path),target)!==""))
      return false;
    const st=await fs.lstat(target).catch(()=>null);
    return !!st && st.isFile() && st.nlink===1 && path.relative(target,await fs.realpath(target))==="";
  }
  if (t.kind === "execute" && (t.name === "shell" || t.name === undefined)) {
    const workdir = r.cwd ?? r.workdir;
    return (
      Object.keys(r).every((k) => ["cwd", "workdir", "command"].includes(k)) &&
      !(r.cwd !== undefined && r.workdir !== undefined) &&
      typeof workdir === "string" &&
      path.isAbsolute(workdir) &&
      path.relative(cwd, workdir) === "" &&
      (t.locations ?? []).every((loc) => typeof loc.path === "string" && path.relative(cwd, loc.path) === "") &&
      r.command === command &&
      t.title === command
    );
  }
  if (t.kind !== "edit") return false;
  const target = path.resolve(cwd, "report.txt").toLowerCase();
  const paths = ["filePath", "file_path", "path"].filter((k) =>
    Object.hasOwn(r, k),
  );
  if (
    paths.length !== 1 ||
    typeof r[paths[0]] !== "string" ||
    path.resolve(cwd, r[paths[0]]).toLowerCase() !== target
  )
    return false;
  if (
    (t.locations || []).some(
      (l) =>
        typeof l.path !== "string" ||
        path.resolve(cwd, l.path).toLowerCase() !== target,
    )
  )
    return false;
  if (["write", "write_file"].includes(t.name)) {
    return (
      Object.keys(r).every((k) =>
        ["filePath", "file_path", "path", "content"].includes(k),
      ) && [marker, marker + "\n", marker + "\r\n"].includes(r.content)
    );
  }
  return (
    ["edit", "edit_file"].includes(t.name) &&
    Object.keys(r).every((k) =>
      [
        "filePath",
        "file_path",
        "path",
        "oldString",
        "newString",
        "replaceAll",
      ].includes(k),
    ) &&
    r.replaceAll !== true &&
    [baseline, baseline.trim()].includes(r.oldString) &&
    [marker, marker + "\n", marker + "\r\n"].includes(r.newString)
  );
}

exports.verifyWindowsParallel = async ({
  rpc,
  evaluate,
  protocol,
  directory,
  sourceTaskId,
  models,
  receipt,
  mode,
  protectionMode = "strict",
}) => {
  const state = {
    passed: false,
    mode,
    protection: protectionMode,
    providers: [],
    lanes: [],
    approvals: [],
    startedAt: new Date().toISOString(),
  };
  const publish = () =>
    fs.writeFile(receipt, JSON.stringify(state, null, 2) + "\n");
  let groupId;
  try {
    assert.ok(["review", "write"].includes(mode));
    const overview = await rpc("overview.list", { limit: 150 });
    assert.ok(overview.tasks.some((t) => t.id === sourceTaskId));
    assert.equal(overview.capabilities.parallelReview, true);
    state.overview = { taskVisible: true, capabilities: overview.capabilities };
    const overviewButton = await evaluate(
      `(() => { const b=[...document.querySelectorAll('button.search-link')].find(b=>/任务总览|Task overview/i.test(b.textContent));if(!b)return false;b.click();return true; })()`,
    );
    assert.equal(overviewButton, true);
    for (let i = 0; i < 50 && !state.overview.dialog; i++) {
      state.overview.dialog = await evaluate(
        `document.querySelector('[role="dialog"]')?.textContent?.match(/任务总览|Task overview/i)?.[0] || null`,
      );
      if (!state.overview.dialog) await sleep(100);
    }
    assert.ok(state.overview.dialog);
    await evaluate(
      `(() => {const d=document.querySelector('[role="dialog"]');const b=d?.querySelector('button[aria-label="关闭"],button[aria-label="Close"],.modal-head button');b?.click();return !!b;})()`,
    );
    const requested = process.env.GLINT_WINDOWS_PARALLEL_MODELS;
    const selected = selectFreePair(models, requested);
    state.modelSelection = requested === undefined ? "automatic" : "explicit";
    state.providers = selected.map((m) => ({
      provider: "opencode",
      model: m.id,
      verifiedFree: m.verifiedFree,
    }));
    const records = ["alpha", "beta"].map((name) => ({
      name,
      marker: randomUUID(),
    }));
    const bytes = Buffer.from(
      "reviewer,marker\r\n" +
        records.map((r) => r.name + "," + r.marker).join("\r\n") +
        "\r\n",
    );
    const fileName = mode + ".csv",
      sourcePath = "inputs/" + fileName;
    const baseline = "pending review\r\n";
    const command = (name) =>
      `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -Command "[IO.File]::WriteAllText('report.txt',(Import-Csv '${sourcePath}' | Where-Object reviewer -eq '${name}').marker + [Environment]::NewLine)"`;
    await fs.mkdir(path.join(directory, "inputs"), { recursive: true });
    if (mode === "write")
      await fs.writeFile(path.join(directory, "report.txt"), baseline, {
        flag: "wx",
      });
    await fs.writeFile(path.join(directory, "inputs", fileName), bytes, {
      flag: "wx",
    });
    state.inputSha256 = sha(bytes);
    const sourceBefore = await snapshot(directory);
    state.manifests = { sourceBefore, members: {} };
    if (protectionMode === "trusted") {
      const policy = await rpc("parallel.setProjectPolicy", {
        taskId: sourceTaskId, protection: "trusted", requestId: randomUUID(),
      });
      assert.deepEqual(policy, { protection: "trusted", locked: false });
    } else {
      const protection = await rpc("fs.setProtectedPaths", {
        taskId: sourceTaskId,
        protectedPaths: ["inputs"],
      });
      assert.equal(protection.protectedPaths.length, 1);
      assert.equal(path.relative(path.join(directory, "inputs"), protection.protectedPaths[0]), "");
    }
    const params = {
      sourceTaskId,
      mode,
      protection: protectionMode,
      title: "Glint Windows isolated CSV " + mode,
      prompt:
        "Read the attached CSV and return your own marker. Do not use tools.",
      attachments: [sourcePath],
      members: records.map((r, i) => ({
        providerId: "opencode",
        modelId: selected[i].id,
        prompt:
          mode === "write"
            ? "Use the read tool first on report.txt in your current workspace. " +
              "Then use the write tool to overwrite report.txt with exactly the UUID for " +
              r.name + " from inputs/write.csv (read this exact file only if the attachment is unavailable) plus a single newline. " +
              "Finally reply with that UUID. Do NOT list any directory, use a shell, explore the workspace, create other files, or ask questions. Only read/write these exact named files with native tools."
            : "From the attached CSV return only the marker for the row " +
              r.name +
              ". Do not use tools or change any files.",
      })),
      requestId: randomUUID(),
    };
    const draft = (await rpc("parallel.prepare", params)).group;
    groupId = draft.id;
    state.groupId = groupId;
    state.digest = draft.digest;
    state.baselineDigest = draft.baselineDigest;
    assert.equal(draft.material.attachments[0].sha256, state.inputSha256);
    assert.equal(
      new Set(draft.members.map((m) => m.cwd.toLowerCase())).size,
      2,
    );
    assert.equal(draft.members.length, records.length);
    const roots = [await fs.realpath(directory)];
    for (const [i, m] of draft.members.entries()) {
      const root = await fs.realpath(m.cwd);
      assert.ok(
        roots.every(
          (prior) => !contains(prior, root) && !contains(root, prior),
        ),
        "QA checkout roots overlap",
      );
      roots.push(root);
      assert.equal(m.providerId, "opencode");
      assert.equal(m.modelId, selected[i].id);
      const before = await snapshot(m.cwd);
      state.manifests.members[m.id] = { before };
      assert.deepEqual(
        before,
        sourceBefore,
        "Member does not match source baseline",
      );
      assert.equal(
        before.find((f) => f.path === sourcePath)?.sha256,
        state.inputSha256,
      );
    }
    await evaluate(
      `(() => {const times=[];const unsubscribe=window.glint.onEvent(({hostId,method,params})=>{if(hostId==='local' && method==='stream.delta' && (params.payload?.channel||params.channel||'text')==='text' && times.length<4096)times.push([params.taskId,Date.now()]);});window.__glintAcceptanceStreams={times,unsubscribe};return true;})()`,
    );
    const confirm = { groupId, digest: draft.digest, requestId: randomUUID() };
    await Promise.all([
      rpc("parallel.confirm", confirm),
      rpc("parallel.confirm", confirm),
    ]);
    const complete = new Set([
      "completed",
      "failed",
      "stopped",
      "interrupted",
      "no_output",
      "status_uncertain",
    ]);
    const denied = new Set(),
      granted = new Set();
    state.concurrentInputMs = [];
    const typed = randomUUID().replaceAll("-", "");
    let tested = false;
    const until = Date.now() + 185000;
    do {
      const g = (await rpc("parallel.get", { groupId })).group;
      state.lanes = [];
      for (const [i, m] of g.members.entries()) {
        const l = {
          memberId: m.id,
          taskId: m.taskId,
          segmentId: m.segmentId,
          dispatchId: m.dispatchId,
          status: m.status,
          model: m.modelId,
          error: m.errorCode || null,
        };
        if (m.taskId) {
          const d = await rpc("task.open", { taskId: m.taskId, limit: 1000 });
          const s = d.segments.find((s) => s.id === m.segmentId);
          for (const a of d.pendingApprovals.filter(
            (a) =>
              a.taskId === m.taskId &&
              a.segmentId === m.segmentId &&
              a.dispatchId === m.dispatchId &&
              !denied.has(a.id),
          )) {
            denied.add(a.id);
            const allow =
              mode === "write" &&
              s?.providerId === "opencode" &&
              s.modelId === selected[i].id &&
              s.billingRoute === "official_free_only" &&
              (a.detail?.toolCall?.kind === "read" || !granted.has(m.id)) &&
              await fixtureApproval(
                a,
                m.cwd,
                records[i].marker,
                baseline,
                command(records[i].name),
                s.vendorSessionId,
                sourcePath,
              );
            const decision = allow ? "allow_once" : "deny";
            if (allow && a.detail?.toolCall?.kind !== "read") granted.add(m.id);
            state.approvals.push({
              memberId: m.id,
              approvalId: a.id,
              kind: a.kind,
              tool: [
                "shell",
                "read",
                "read_file",
                "edit",
                "edit_file",
                "write",
                "write_file",
              ].includes(a.detail?.toolCall?.name)
                ? a.detail.toolCall.name
                : null,
              toolKind: ["execute", "edit", "read"].includes(
                a.detail?.toolCall?.kind,
              )
                ? a.detail.toolCall.kind
                : null,
              detailFields: Object.keys(a.detail || {}),
              toolFields: Object.keys(a.detail?.toolCall || {}),
              fields: Object.keys(a.detail?.toolCall?.rawInput || {}),
              decision,
            });
            await rpc("approval.resolve", {
              approvalId: a.id,
              decision,
              requestId: randomUUID(),
            });
          }
          const e = await segmentEvents(rpc, d, m);
          const sessions = e.filter(
            (event) => event.type === "provider.session",
          );
          const receipts = e.filter(
            (event) => event.type === "delivery.received",
          );
          const output = e.find(
            (event) =>
              event.id === m.outputEventId && event.type === "agent.message",
          );
          Object.assign(l, {
            provider: s?.providerId,
            error: m.errorCode || e.findLast((event) =>
              event.type === "segment.failed" && event.payload?.dispatchId === m.dispatchId
            )?.payload?.errorCode || null,
            segmentModel: s?.modelId,
            permissionMode: s?.permissionMode,
            billingRoute: s?.billingRoute,
            vendorSessionId: s?.vendorSessionId || null,
            vendorModel: sessions.at(-1)?.payload?.modelId,
            nativeRequests: e.filter((event) => event.type === "provider.request_queued")
              .map(({ payload }) => ({
                dispatchId: payload.dispatchId, modelId: payload.modelId,
                priceCheckedAt: payload.priceCheckedAt ?? null,
              })),
            vendorIdentityVerified:
              sessions.length === 1 &&
              sessions[0].payload.vendorSessionId === s?.vendorSessionId &&
              sessions[0].payload.dispatchId === m.dispatchId &&
              sessions[0].payload.modelId === selected[i].id,
            deliveryIdentityVerified:
              receipts.length === 1 &&
              receipts[0].payload.vendorSessionId === s?.vendorSessionId &&
              receipts[0].payload.dispatchId === m.dispatchId &&
              e.some(
                (event) =>
                  event.type === "delivery.dispatching" &&
                  event.payload.dispatchId === m.dispatchId,
              ),
            outputEventId: output?.id,
            dispatches: e.filter((e) => e.type === "delivery.dispatching")
              .length,
            receipts: receipts.length,
            replyMatches:
              !!output &&
              output.payload.dispatchId === m.dispatchId &&
              output.payload.text === m.outputText &&
              typeof m.outputText === "string" &&
              m.outputText.includes(records[i].marker) &&
              records.every(
                (record, j) => j === i || !m.outputText.includes(record.marker),
              ),
          });
        }
        state.lanes.push(l);
      }
      if (
        !tested &&
        state.lanes.length === 2 &&
        state.lanes.every(
          (l) => l.taskId && l.dispatches === 1 && !complete.has(l.status),
        )
      ) {
        tested = true;
        await evaluate(`document.querySelector('textarea')?.focus()`);
        const initial = await evaluate(
          `document.querySelector('textarea')?.value`,
        );
        if (typeof initial === "string") {
          const firstKeyAt = Date.now();
          let added = "";
          for (const ch of typed) {
            const start = process.hrtime.bigint();
            await protocol("Input.insertText", { text: ch });
            added += ch;
            const value = await evaluate(
              `document.querySelector('textarea')?.value`,
            );
            assert.equal(value, initial + added);
            state.concurrentInputMs.push(
              Number(process.hrtime.bigint() - start) / 1e6,
            );
          }
          const ordered = [...state.concurrentInputMs].sort((a, b) => a - b);
          const lastKeyAt = Date.now();
          const samples = await evaluate(
            `window.__glintAcceptanceStreams.times`,
          );
          const laneIds = new Set(state.lanes.map((l) => l.taskId));
          const deltas = samples.filter(
            ([id, ts]) =>
              laneIds.has(id) && ts >= firstKeyAt && ts <= lastKeyAt,
          );
          state.inputTiming = {
            firstKeyAt,
            lastKeyAt,
            textDeltasDuringKeys: deltas.length,
            contributingMembers: [...new Set(deltas.map(([id]) => id))],
            method:
              "loopback CDP Input.insertText plus actual editable value readback while two real dispatches were in flight at entry",
            p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
            p95: ordered[Math.ceil(ordered.length * 0.95) - 1],
            max: ordered.at(-1),
          };
        }
      }
      await publish();
      if (state.lanes.every((l) => complete.has(l.status))) break;
      await sleep(700);
    } while (Date.now() < until);
    assert.equal(state.lanes.length, records.length);
    assert.ok(
      state.lanes.every(
        (l, i) =>
          l.status === "completed" &&
          l.provider === "opencode" &&
          l.segmentModel === selected[i].id &&
          l.permissionMode ===
            (mode === "review" ? "read_only" : "workspace_auto") &&
          l.billingRoute === "official_free_only" &&
          l.vendorIdentityVerified &&
          l.deliveryIdentityVerified &&
          l.vendorSessionId &&
          l.dispatches === 1 &&
          l.receipts === 1 &&
          l.replyMatches,
      ),
      "Native parallel lanes did not each complete once on the selected verified-free route",
    );
    for (const key of [
      "taskId",
      "segmentId",
      "dispatchId",
      "vendorSessionId",
      "outputEventId",
    ]) {
      const ids = state.lanes.map((lane) => lane[key]);
      assert.ok(
        ids.every(Boolean) && new Set(ids).size === records.length,
        "Missing or shared " + key,
      );
    }
    state.manifests.sourceAfterMembers = await snapshot(directory);
    assert.deepEqual(
      state.manifests.sourceAfterMembers,
      sourceBefore,
      "Source changed during member work",
    );
    const group = (await rpc("parallel.get", { groupId })).group;
    for (const [i, m] of group.members.entries()) {
      const after = await snapshot(m.cwd);
      state.manifests.members[m.id].after = after;
      state.lanes[i].inputSha256 = after.find(
        (item) => item.path === sourcePath,
      )?.sha256;
      assert.equal(state.lanes[i].inputSha256, state.inputSha256);
      if (mode === "review") {
        assert.deepEqual(
          after,
          sourceBefore,
          "Read-only member changed its checkout",
        );
      } else {
        const hash = after.find((item) => item.path === "report.txt")?.sha256;
        const expected = ["", "\n", "\r\n"].map((suffix) =>
          sha(records[i].marker + suffix),
        );
        assert.ok(
          expected.includes(hash),
          "Member output does not match its own exact marker",
        );
        state.lanes[i].outputSha256 = hash;
        assert.deepEqual(
          after,
          withReport(sourceBefore, hash),
          "Member changed a path outside its one output",
        );
      }
    }
    if (mode === "write") {
      assert.equal(
        sourceBefore.find((item) => item.path === "report.txt")?.sha256,
        sha(baseline),
      );
      const comparison = await rpc("parallel.compare", { groupId });
      const row = comparison.files.find((f) => f.path === "report.txt");
      assert.ok(row?.hunks.length);
      const apply = {
        groupId,
        expectedDigest: comparison.digest,
        requestId: randomUUID(),
        selections: [
          {
            path: "report.txt",
            hunks: row.hunks.map((h) => ({
              id: h.id,
              source: group.members[0].id,
            })),
          },
        ],
      };
      const merged = await rpc("parallel.apply", apply);
      assert.equal(
        (await rpc("parallel.apply", apply)).mergeId,
        merged.mergeId,
      );
      state.manifests.sourceAfterApply = await snapshot(directory);
      assert.deepEqual(
        state.manifests.sourceAfterApply,
        withReport(sourceBefore, state.lanes[0].outputSha256),
        "Apply did not preserve the selected member's exact bytes and remaining source tree",
      );
      const undone = await rpc("parallel.undo", {
        groupId,
        mergeId: merged.mergeId,
        requestId: randomUUID(),
      });
      assert.equal(undone.status, "undone");
      state.manifests.sourceAfterUndo = await snapshot(directory);
      assert.deepEqual(
        state.manifests.sourceAfterUndo,
        sourceBefore,
        "Undo did not restore the complete source tree",
      );
      state.merge = {
        mergeId: merged.mergeId,
        hunks: row.hunks.length,
        appliedSha256: state.lanes[0].outputSha256,
        restoredSha256: sha(baseline),
      };
    }
    state.passed = true;
  } catch (e) {
    state.error = String(e.message || e).slice(0, 800);
  } finally {
    if (groupId) {
      try {
        const readGroup = async () =>
          (await rpc("parallel.get", { groupId })).group;
        let group = await readGroup();
        const active = new Set([
          "draft",
          "ready",
          "starting",
          "working",
          "paused_approval",
          "stopping",
          "awaiting_manual",
          "status_uncertain",
        ]);
        for (const m of group.members) {
          if (active.has(m.status) && m.status !== "stopping")
            await rpc("parallel.stopMember", {
              groupId,
              memberId: m.id,
              requestId: randomUUID(),
            });
        }
        const deadline = Date.now() + 30000;
        let hostActiveTasks = (await rpc("system.ping", {})).activeTasksCount;
        while (
          (group.members.some((m) => active.has(m.status)) ||
            hostActiveTasks > 0) &&
          Date.now() < deadline
        ) {
          await sleep(300);
          group = await readGroup();
          hostActiveTasks = (await rpc("system.ping", {})).activeTasksCount;
        }
        state.cleanup = {
          memberStates: group.members.map((m) => ({
            id: m.id,
            status: m.status,
          })),
          hostActiveTasks,
        };
        assert.ok(
          group.members.every((m) => !active.has(m.status)),
          "A QA member is still active or uncertain",
        );
        assert.equal(
          state.cleanup.hostActiveTasks,
          0,
          "Dedicated QA Host still reports active tasks",
        );
        if (!state.passed && state.manifests) {
          state.manifests.sourceAtFailure = await snapshot(directory);
          for (const m of group.members) {
            if (state.manifests.members[m.id])
              state.manifests.members[m.id].atFailure = await snapshot(m.cwd);
          }
        }
      } catch (e) {
        state.passed = false;
        state.cleanupError = String(e.message || e).slice(0, 400);
      }
    }
    await evaluate(
      `(() => {window.__glintAcceptanceStreams?.unsubscribe();delete window.__glintAcceptanceStreams;return true;})()`,
    ).catch(() => {});
    state.finishedAt = new Date().toISOString();
    await publish();
  }
  return state;
};
