import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const providers = ["codex", "antigravity", "opencode"];
export const directions = {
  forward: providers,
  reverse: ["codex", "opencode", "antigravity"],
};
export const sha = (s) => createHash("sha256").update(s).digest("hex");
const check = (value, name) => {
  if (!value) throw Error("VERIFY_" + name);
};
export function classify(error) {
  const value = String(error?.message || error);
  const tag = value.match(/\b(?:ERR|VERIFY)_[A-Z0-9_]+\b/)?.[0];
  if (tag) return tag;
  if (/host key verification|host identification has changed/i.test(value))
    return "SSH_TRUST_REQUIRED";
  if (
    /permission denied.*(?:publickey|password|keyboard-interactive)/i.test(
      value,
    )
  )
    return "SSH_NATIVE_LOGIN_REQUIRED";
  if (/quota|rate.?limit|限额|容量/i.test(value)) return "UPSTREAM_QUOTA";
  if (/login|authentication|登录/i.test(value)) return "NATIVE_LOGIN_REQUIRED";
  if (/timed? ?out|超时/i.test(value)) return "TIMEOUT";
  if (/refused|unreachable|no route|connection|连接|网络/i.test(value))
    return "TRANSPORT";
  if (/denied|permission|拒绝/i.test(value)) return "PERMISSION_DENIED";
  return "CHECK_FAILED";
}
export async function awaitModelEligibility({
  provider,
  initial,
  seconds,
  probe,
  progress,
  now = Date.now,
  pause = sleep,
}) {
  let row = initial;
  if (row?.passed && row.modelId) return row;
  const loginMissing = (r) =>
    /LOGIN_REQUIRED|AUTH_REQUIRED|UNAUTHENTICATED|NOT_AUTHENTICATED/i.test(
      r?.reason || "",
    );
  if (!seconds || !loginMissing(row))
    throw Error(row?.reason || "VERIFY_ELIGIBLE_MODEL_MISSING");
  const started = now(),
    deadline = started + seconds * 1000;
  let checks = 0;
  while (now() < deadline) {
    await progress({
      provider,
      state: "waiting_for_native_login",
      since: new Date(started).toISOString(),
      deadline: new Date(deadline).toISOString(),
      checks,
    });
    row = await probe();
    checks++;
    if (row?.passed && row.modelId) {
      await progress({ provider, state: "native_model_ready", checks });
      return row;
    }
    if (!loginMissing(row))
      throw Error(row.reason || "VERIFY_ELIGIBLE_MODEL_MISSING");
    const remaining = deadline - now();
    if (remaining > 0) await pause(Math.min(20000, remaining));
  }
  await progress({
    provider,
    state: "login_wait_timed_out",
    since: new Date(started).toISOString(),
    deadline: new Date(deadline).toISOString(),
    checks,
  });
  throw Error("VERIFY_LOGIN_WAIT_TIMEOUT");
}
export function chooseModel(provider, models) {
  return provider === "opencode"
    ? models.find(
        (m) =>
          m.verifiedFree === true &&
          m.id === "opencode/deepseek-v4.1-flash-free",
      ) || models.find((m) => m.verifiedFree === true)
    : provider === "antigravity"
      ? models.find((m) => m.id === "gemini-4-neon-high") ||
        models.find((m) => /gemini/i.test(m.id))
      : models.find((m) => m.isDefault) || models[0];
}
export function fixtureCommands(
  cwd,
  commands = {
    cp: "/bin/cp",
    wc: "/usr/bin/wc",
    awk: "/usr/bin/awk",
    cat: "/bin/cat",
  },
) {
  const copy = "/bin/cp seed.txt proof.txt",
    draft = "/usr/bin/wc -l input.csv > draft.txt";
  const count = String.raw`/usr/bin/awk 'NR>1{gsub(/\r$/,"",$1);n[$1]++} END{print "sample_id\tobserved_n";for(i in n)print i "\t" n[i]}' input.csv > counts.tsv`;
  const report = String.raw`/usr/bin/awk -F '\t' 'NR>1{total+=$2;n++;if($2>1)d=$1" occurs "$2" times"} END{print "Total rows: "total"; unique IDs: "n"; duplicate: "d"."}' counts.tsv > report.md`;
  function scoped(cwd, cmd) {
    const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
    return cmd.replace(
      /\b(seed\.txt|proof\.txt|input\.csv|draft\.txt|counts\.tsv|report\.md)\b/g,
      (name) => quote(posix.join(cwd, name)),
    );
  }
  return {
    copy: scoped(cwd, copy.replace("/bin/cp", commands.cp)),
    draft: scoped(cwd, draft.replace("/usr/bin/wc", commands.wc)),
    count: scoped(cwd, count.replace("/usr/bin/awk", commands.awk)),
    report: scoped(cwd, report.replace("/usr/bin/awk", commands.awk)),
    readBack: scoped(cwd, commands.cat + " counts.tsv report.md"),
  };
}
// Native Codex renders an argv element using adjacent single and double quoted
// chunks. Decode one fully quoted word, without executing or expanding it.
function matchesCodexQuotedArgv(detail, forms) {
  const argv = detail.proposedExecpolicyAmendment;
  if (
    !Array.isArray(argv) ||
    argv.length !== 3 ||
    !forms.includes(argv[2]) ||
    !/^\/(?:usr\/)?bin\/(?:bash|sh|zsh)$/.test(argv[0]) ||
    !["-lc", "-c"].includes(argv[1]) ||
    detail.commandActions?.length !== 1 ||
    detail.commandActions[0]?.command !== argv[2] ||
    typeof detail.command !== "string"
  )
    return false;
  const prefix = argv[0] + " " + argv[1] + " ";
  if (!detail.command.startsWith(prefix)) return false;
  const word = detail.command.slice(prefix.length);
  let quote = "",
    decoded = "";
  for (let index = 0; index < word.length; index++) {
    const char = word[index];
    if (!quote) {
      if (char !== "'" && char !== '"') return false;
      quote = char;
    } else if (char === quote) {
      quote = "";
    } else if (
      quote === '"' &&
      char === "\\" &&
      ['"', "\\", "$", "`"].includes(word[index + 1])
    ) {
      decoded += word[++index];
    } else {
      if (quote === '"' && (char === "$" || char === "`" || char === "\n"))
        return false;
      decoded += char;
    }
  }
  return !quote && decoded === argv[2];
}
export function allowsFixtureApproval(a, cwd, cmd, provider) {
  const d = a.detail || {};
  if (
    !cmd ||
    d.networkApprovalContext ||
    d.proposedNetworkPolicyAmendments?.length ||
    d.additionalPermissions ||
    Object.keys(d.permissions || {}).length
  )
    return false;
  const valid = new Set();
  // Some CLI command renderers drop quotes around simple absolute path arguments.
  const forms = [cmd, cmd.replace(/'(\/[A-Za-z0-9_.\/-]+)'/g, "$1")];
  for (const form of forms) {
    valid.add(form);
    for (const shell of [
      "/bin/sh",
      "/bin/bash",
      "/bin/zsh",
      "/usr/bin/sh",
      "/usr/bin/bash",
      "/usr/bin/zsh",
    ]) {
      for (const flag of ["-lc", "-c"]) {
        valid.add(shell + " " + flag + " " + JSON.stringify(form));
        valid.add(
          shell + " " + flag + " '" + form.replaceAll("'", "'\\''") + "'",
        );
        valid.add(
          shell + " " + flag + " '" + form.replaceAll("'", "'\"'\"'") + "'",
        );
      }
    }
  }
  if (a.kind === "item/commandExecution/requestApproval")
    return (
      d.cwd === cwd &&
      (Array.isArray(d.command)
        ? d.command.length === 3 &&
          [
            "/bin/sh",
            "/bin/bash",
            "/bin/zsh",
            "/usr/bin/sh",
            "/usr/bin/bash",
            "/usr/bin/zsh",
          ].includes(d.command[0]) &&
          ["-lc", "-c"].includes(d.command[1]) &&
          forms.includes(d.command[2])
        : valid.has(d.command) || matchesCodexQuotedArgv(d, forms))
    );
  const tool = d.toolCall || {},
    raw = tool.rawInput || {};
  if (
    a.kind !== "session/request_permission" ||
    tool.kind !== "execute" ||
    raw.network ||
    (raw.cwd && raw.cwd !== cwd)
  )
    return false;
  if (!["shell", "run_command"].includes(tool.name)) {
    // OpenCode 1.19.6 omits the operation name. Its observed Linux shape
    // supplies the complete command twice. Accept only that exact shape.
    return (
      provider === "opencode" &&
      !tool.name &&
      Object.keys(raw).length === 1 &&
      Object.hasOwn(raw, "command") &&
      tool.title === cmd &&
      raw.command === cmd &&
      cmd.includes(cwd + "/") &&
      !!tool.toolCallId &&
      Object.keys(tool).every((k) =>
        [
          "toolCallId",
          "title",
          "kind",
          "status",
          "locations",
          "rawInput",
        ].includes(k),
      )
    );
  }
  if (!cmd.includes(cwd + "/")) return false;
  return (
    valid.has(raw.command || raw.CommandLine) &&
    (!tool.args?.CommandLine || tool.args.CommandLine === raw.CommandLine)
  );
}
export function relayAcceptance({
  rpc,
  createDirectory,
  readFile,
  result,
  commands,
  time = 120000,
  reason = classify,
  onPendingApproval,
  onConfirmed,
  ensureProvider = async (id) => result.diagnostics[id],
  onProgress = async () => {},
}) {
  const instruction = (cmd, purpose) =>
    purpose +
    " After this command succeeds, stop all tools immediately and answer the request. The independent verifier reads the files. Do not compare, inspect, or validate them yourself. This is an isolated acceptance directory. Execute exactly this command in the current directory, with no network, other shell commands or other files.\n" +
    cmd;
  async function finish(taskId, segmentId, dispatchId, cwd, cmd) {
    check(dispatchId, "DISPATCH_ID");
    const seen = new Set(),
      events = [];
    let cursor = 0;
    const limit = Date.now() + time,
      approvals = { allowed: 0, denied: 0 };
    while (Date.now() < limit) {
      let d;
      do {
        d = await rpc("task.open", { taskId, afterSeq: cursor, limit: 500 });
        events.push(...d.events.filter((e) => e.segmentId === segmentId));
        const next = d.nextSeq ?? d.events.at(-1)?.seq ?? cursor;
        if (next <= cursor) break;
        cursor = next;
      } while (d.hasMore);
      const s = d.segments.find((v) => v.id === segmentId);
      check(s, "SEGMENT_MISSING");
      for (const a of d.pendingApprovals.filter(
        (v) =>
          v.segmentId === segmentId &&
          v.dispatchId === dispatchId &&
          !seen.has(v.id),
      )) {
        if (onPendingApproval)
          await onPendingApproval({ taskId, segmentId, approvalId: a.id });
        const upgrade = a.detail?.toolCall?.rawInput?.BypassSandbox === true;
        const yes =
          allowsFixtureApproval(a, cwd, cmd, s.providerId) &&
          (upgrade
            ? approvals.allowed === 1 && !approvals.escalation
            : approvals.allowed === 0);
        await rpc("approval.resolve", {
          approvalId: a.id,
          decision: yes ? "allow_once" : "deny",
        });
        seen.add(a.id);
        if (yes && upgrade) approvals.escalation = true;
        approvals[yes ? "allowed" : "denied"]++;
      }
      if (
        ["completed", "failed", "interrupted", "status_uncertain"].includes(
          s.status,
        )
      ) {
        const turn = events.filter((e) => e.payload?.dispatchId === dispatchId);
        const decisions = events.filter(
          (e) =>
            e.type === "approval.resolved" && seen.has(e.payload.approvalId),
        );
        approvals.persisted = decisions.length;
        check(
          decisions.filter((e) => e.payload.decision === "allow_once")
            .length === approvals.allowed &&
            decisions.filter((e) => e.payload.decision === "deny").length ===
              approvals.denied,
          "APPROVAL_COUNT",
        );
        const failure = turn.filter(e => e.type === "segment.failed" || e.payload?.message).at(-1)?.payload;
        const deliveries = turn.filter(
          (e) => e.type === "delivery.dispatching",
        ).length;

        return {
          status: s.status,
          dispatchId,
          deliveries,
          approvals,
          branchId: s.branchId ?? null,
          vendorSessionId: s.vendorSessionId ?? null,
          sessionObserved: !!s.vendorSessionId,
          turnObserved: !!s.vendorTurnId,
          reason:
            s.status === "completed"
              ? undefined
              : reason(failure?.causeCode || failure?.errorCode || failure?.message || "unknown"),
          text:
            turn.filter((e) => e.type === "agent.message").at(-1)?.payload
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
  async function starter(id) {
    const seed = randomUUID() + "\n",
      cwd = await createDirectory(id + "-starter", { "seed.txt": seed });
    const cmd = fixtureCommands(cwd, commands).copy;
    const r = await rpc("task.create", {
      cwd,
      providerId: id,
      modelId: result.diagnostics[id].modelId,
      permissionMode: "workspace_auto",
      initialPrompt: instruction(
        cmd,
        "Copy seed.txt byte-for-byte to proof.txt.",
      ),
      requestId: randomUUID(),
    });
    const finished = await finish(
      r.task.id,
      r.segment.id,
      r.dispatchId,
      cwd,
      cmd,
    );
    const bytes = await readFile(posix.join(cwd, "proof.txt")).catch(
        () => null,
      ),
      fileMatched = !!bytes && sha(bytes) === sha(seed);
    return {
      ...publicTurn(finished),
      passed:
        fileMatched &&
        finished.status === "completed" &&
        finished.deliveries === 1,
      fileMatched,
      taskId: r.task.id,
      segmentId: r.segment.id,
      expectedSha256: sha(seed),
    };
  }
  async function chain(order, resumeInitialId) {
    const [first, second, third] = order,
      word = "review-" + randomUUID();
    const prior = resumeInitialId ? await rpc("task.open", { taskId: resumeInitialId, limit: 500 }) : null;
    if (prior) {
      check(!prior.hasMore && prior.segments.length === 1 && prior.segments[0].providerId === first &&
        prior.segments[0].status === "failed" && !prior.segments[0].vendorSessionId &&
        !prior.pendingApprovals.length && !prior.handoffs.length &&
        !prior.events.some(e => ["delivery.dispatching", "delivery.received", "approval.requested"].includes(e.type)),
        "INITIAL_TURN_NOT_PROVEN_UNSENT");
    }
    const csvInput = "id\nS01\nS02\nS02\nS03\n";
    const cwd = prior?.task.cwd || await createDirectory("relay-" + order.join("-"), { "input.csv": csvInput });
    if (prior) check(await readFile(posix.join(cwd, "input.csv"), "utf8") === csvInput, "FIXTURE_INPUT");
    const rec = {
      cwd,
      order: [...order, first],
      passed: false,
      reviewWordDigest: sha(word),
      turns: [],
      handoffs: [],
    };
    const progress = async (stage, extra = {}) => {
      rec.stage = stage;
      Object.assign(rec, extra);
      await onProgress(rec);
    };
    try {
      await progress("awaiting_first_provider", { nextProvider: first });
      const firstModel = await ensureProvider(first);
      check(
        firstModel?.modelId && firstModel.passed === true,
        "ELIGIBLE_MODEL_MISSING",
      );
      const {
        draft: draftCmd,
        count: countCmd,
        report: reportCmd,
        readBack,
      } = fixtureCommands(cwd, commands);
      const firstPrompt = instruction(draftCmd, "Check the CSV and make a line-count draft.");
      let created;
      if (prior) {
        const previous = prior.events.find(e => e.type === "user.message");
        check(previous?.payload?.text === firstPrompt && previous.payload.dispatchId, "FIRST_PROMPT_MISMATCH");
        const reply = await rpc("task.sendPrompt", { taskId: prior.task.id, expectedSegmentId: prior.segments[0].id,
          prompt: firstPrompt, requestId: randomUUID() });
        rec.previousUndeliveredDispatch = previous.payload.dispatchId;
        created = { task: prior.task, segment: prior.segments[0], dispatchId: reply.dispatchId };
      } else {
        created = await rpc("task.create", { cwd, providerId: first, modelId: firstModel.modelId,
          permissionMode: "workspace_auto", initialPrompt: firstPrompt, requestId: randomUUID() });
      }
      const taskId = created.task.id;
      rec.taskId = taskId;
      await progress("first_segment_started", {
        activeSegmentId: created.segment.id,
      });
      const take = async (s, dispatchId, cmd) => {
        const r = await finish(taskId, s.id, dispatchId, cwd, cmd);
        rec.turns.push({
          provider: s.providerId,
          segmentId: s.id,
          ...publicTurn(r),
        });
        await progress("turn_finished");
        if (r.status !== "completed") throw Error(r.reason || "VERIFY_TURN");
        check(r.deliveries === 1, "DISPATCH_COUNT");
        return r;
      };
      await take(created.segment, created.dispatchId, draftCmd);
      check(
        /\b5\s+[^\n]*input\.csv/.test(
          await readFile(posix.join(cwd, "draft.txt"), "utf8"),
        ),
        "DRAFT",
      );
      const followup = await rpc("task.sendPrompt", {
        taskId,
        prompt:
          "Use columns sample_id and observed_n. Our private review word is " +
          word +
          ". Keep it in our conversation only. These are task-wide decisions for the next assistant.",
        requestId: randomUUID(),
      });
      await take(created.segment, followup.dispatchId, null);
      async function hand(target, extra, cmd, cancel = false) {
        await progress("awaiting_receiving_provider", { nextProvider: target });
        const qualified = await ensureProvider(target);
        check(
          qualified?.modelId && qualified.passed === true,
          "ELIGIBLE_MODEL_MISSING",
        );
        const p = {
          taskId,
          toProviderId: target,
          toModelId: qualified.modelId,
          userExtraNote: extra,
        };
        if (cancel) {
          const before = await rpc("task.open", { taskId }),
            x = (await rpc("handoff.preparePreview", p)).handoffDraft;
          await rpc("handoff.cancel", { handoffId: x.id });
          const after = await rpc("task.open", { taskId }),
            item = (await rpc("handoff.get", { handoffId: x.id })).handoff;
          rec.cancelZeroHostDispatch =
            before.segments.length === after.segments.length &&
            item.state === "cancelled" &&
            !item.toSegmentId &&
            !item.receipt;
          check(rec.cancelZeroHostDispatch, "CANCEL");
        }
        const x = (await rpc("handoff.preparePreview", p)).handoffDraft;
        const returning = target === first;
        // On 1.1 the returning branch already has its original private marker.
        // A later assistant can also mention it in the delta. Either is valid.
        if (!returning || !x.branch) check(x.compiledPrompt.includes(word), "MARKER_IN_PREVIEW");
        if (returning && x.branch) {
          check(x.branch.mode === "resume" && x.branch.id === rec.turns[0].branchId &&
            x.branch.lastSeenSeq > 0, "RETURN_BRANCH_PREVIEW");
        }
        await progress("handoff_preview_frozen", {
          pendingHandoff: { id: x.id, digest: x.digest, provider: target },
        });
        const next = await rpc("handoff.confirm", {
          handoffId: x.id,
          digest: x.digest,
          requestId: randomUUID(),
        });
        await progress("handoff_confirmed", {
          activeSegmentId: next.newSegment.id,
          pendingHandoff: null,
        });
        if (onConfirmed)
          await onConfirmed({
            taskId,
            segmentId: next.newSegment.id,
            handoffId: x.id,
            digest: x.digest,
          });
        const finished = await take(
            next.newSegment,
            next.handoff.receipt?.id,
            cmd,
          ),
          item = (await rpc("handoff.get", { handoffId: x.id })).handoff;
        const matches =
          x.digest === item.digest &&
          x.compiledPrompt === item.compiledPrompt &&
          item.state === "delivered" &&
          item.receipt?.id === finished.dispatchId &&
          item.toSegmentId === next.newSegment.id &&
          next.newSegment.providerId === target;
        if (returning && x.branch) {
          rec.nativeBranchResumed = !!finished.vendorSessionId &&
            finished.vendorSessionId === rec.turns[0].vendorSessionId &&
            finished.branchId === rec.turns[0].branchId && finished.branchId === x.branch.id;
          check(rec.nativeBranchResumed, "RETURN_NATIVE_ID");
        }
        rec.handoffs.push({
          ...(x.branch ? { branchMode: x.branch.mode, branchId: x.branch.id, lastSeenSeq: x.branch.lastSeenSeq } : {}),
          markerInFrozenPreview: x.compiledPrompt.includes(word),
          provider: target,
          segmentId: next.newSegment.id,
          digest: x.digest,
          receiptMatches: matches,
        });
        await progress("handoff_receipt_checked");
        check(matches, "RECEIPT");
        return finished;
      }
      await hand(
        second,
        instruction(
          countCmd,
          "Generate counts.tsv from our input using the agreed columns.",
        ),
        countCmd,
        true,
      );
      const lines = (await readFile(posix.join(cwd, "counts.tsv"), "utf8"))
        .trimEnd()
        .split(/\r?\n/);
      rec.countsMatched =
        lines.shift() === "sample_id\tobserved_n" &&
        lines.sort().join("|") === ["S01\t1", "S02\t2", "S03\t1"].join("|");
      check(rec.countsMatched, "COUNTS");
      const reportPrompt = instruction(reportCmd,
        "Generate report.md from counts.tsv. Repeat our private review word in your reply only.");
      let f;
      if (third) f = await hand(third, reportPrompt, reportCmd);
      else {
        const detail = await rpc("task.open", { taskId });
        const current = detail.segments.find(s => s.id === detail.task.activeSegmentId);
        check(current?.providerId === second, "REPORT_BRANCH");
        const follow = await rpc("task.sendPrompt", {taskId, expectedSegmentId: current.id,
          prompt: reportPrompt, requestId: randomUUID()});
        f = await take(current, follow.dispatchId, reportCmd);
      }
      const md = await readFile(posix.join(cwd, "report.md"), "utf8");
      rec.reportMatched =
        /Total rows:\s*4/i.test(md) &&
        /unique IDs:\s*3/i.test(md) &&
        /S02 occurs 2 times/i.test(md);
      rec.reviewRecalled = f.text.includes(word) && !md.includes(word);
      check(rec.reportMatched && rec.reviewRecalled, "REPORT_OR_REVIEW");

      const last = await hand(
        first,
        instruction(
          readBack,
          "This final segment asks for a status report. Read the preceding work and return a JSON object with these fields: count_file (basename of the TSV), report_file (basename of the Markdown report), total_rows (integer), unique_ids (integer), duplicated_id and review_word. Fill in the values from the actual task. Return only the JSON status report.",
        ),
        readBack,
      );
      const jsons = [...last.text.matchAll(/[{][^{}]*[}]/g)].reverse();
      let proof = {};
      for (const match of jsons) {
        try {
          const parsed = JSON.parse(match[0]);
          if (parsed.review_word) {
            proof = parsed;
            break;
          }
        } catch {}
      }
      rec.returnChecks = {
        countFile: proof.count_file === "counts.tsv",
        reportFile: proof.report_file === "report.md",
        total: proof.total_rows === 4,
        unique: proof.unique_ids === 3,
        repeated: proof.duplicated_id === "S02",
        reviewWord: proof.review_word === word,
      };
      rec.returnMatched = Object.values(rec.returnChecks).every(Boolean);
      check(rec.returnMatched, "RETURN");
      rec.passed = true;
      await progress("complete", { nextProvider: null });
    } catch (e) {
      rec.reason = reason(e);
      rec.stoppedAtStage = rec.stage;
      await progress("incomplete");
    }
    return rec;
  }
  return { starter, chain };
}
