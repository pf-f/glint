import { version as clientVersion } from "../../package.json";
import { applyExecutionEnv } from "../profiles/activation.ts";
import { type Dict, type Provider, type Hooks, fail } from "./common.ts";
import { guardCommand, protectedEdit } from "./guard.ts";
import { trustedReview, validateCollaborationLaunch } from "./collaboration-policy.ts";
import { windowsProxyForProvider } from "./windows-proxy.ts";
import {
  changedPaths,
  codexFileProposals,
  fileApprovalScope,
} from "./codex-file-changes.ts";
import { requireFree, sessionFreeModels } from "./free.ts";
import { legacyCodexIdentity } from "./state.ts";
import { nativeError, stdioRpc } from "./rpc.ts";
import { codexQuota } from "./quota.ts";
import { prepareProtectedCodex, removeCodexScratch } from "./codex-protected.ts";
import { negotiateAcp } from "./session-acp.ts";
import { codexAppServerArgs, negotiateCodex, prepareCodexEnv, retryCodexAccountRouting } from "./session-codex.ts";
import { antigravityArgs, openAntigravity } from "./session-antigravity.ts";
import { bypassOpenCodeProxy, openCodeEnv, openOpenCode, restoreOpenCodeActivationEnv, verifyOpenCodeDispatch } from "./session-opencode.ts";
import { allowWorkspaceDeletion, workspaceReadScope } from "./permissions.ts";
import { codexTurnParameters } from "./codex-turn.ts";

import { attachmentLimits, attachmentText, supportedImage } from "../../../core/src/attachments.ts";
import { TaskError, type FrozenAttachment as Snapshot, type TurnOptions } from "../../../protocol/src/tasks.ts";
import { verifyHostAttachment } from "../attachment-upload.ts";

export type FrozenAttachment = Snapshot |
  (Pick<Snapshot, "name" | "bytesBase64" | "mimeType"> & { storage?: undefined });
export function blocks(
  text: string,
  attachments: FrozenAttachment[],
  provider: Provider,
  host?: { dataDir: string; isolated?: boolean },
) {
  const items: Dict[] = [
    provider === "codex"
      ? { type: "text", text, text_elements: [] }
      : { type: "text", text },
  ];
  for (const a of attachments) {
    if (
      !a ||
      typeof a.bytesBase64 !== "string" ||
      typeof a.name !== "string" ||
      a.bytesBase64.length > 4 * Math.ceil(attachmentLimits.inlineFileBytes / 3)
    )
      throw fail("附件不是可核对的冻结快照。", "ERR_ATTACHMENT_UNSUPPORTED");
    if (a.storage === "host_file") {
      if (!host || host.isolated)
        throw fail("当前隔离环境无法读取执行机附件。", "ERR_ATTACHMENT_ISOLATED");
      let path: string;
      try { path = verifyHostAttachment(host.dataDir, a); }
      catch (error) {
        if (error instanceof TaskError) throw fail(error.message, error.code);
        throw fail("执行机上的附件无法读取，请重新选择。", "ERR_ATTACHMENT_UPLOAD_MISSING");
      }
      const content = "附件仅提供执行机路径。请按需使用现有文件工具读取，不要修改或执行附件。无法读取时请告知用户。\n" +
        JSON.stringify({ name: a.name, path, mimeType: a.mimeType, size: a.size, sha256: a.sha256 });
      items.push(provider === "codex" ? { type: "text", text: content, text_elements: [] }
        : { type: "text", text: content });
      continue;
    }
    const bytes = Buffer.from(a.bytesBase64, "base64");
    if (bytes.toString("base64") !== a.bytesBase64)
      throw fail("附件快照编码无效。", "ERR_ATTACHMENT_UNSUPPORTED");
    const mime = a.mimeType || "application/octet-stream";
    if (supportedImage(mime)) {
      items.push(
        provider === "codex"
          ? { type: "image", url: "data:" + mime + ";base64," + a.bytesBase64 }
          : { type: "image", data: a.bytesBase64, mimeType: mime },
      );
      continue;
    }
    let body: string;
    try {
      body = attachmentText(bytes);
    } catch {
      throw fail(
        "目标助理当前支持 UTF-8 文本和常用图片附件。",
        "ERR_ATTACHMENT_UNSUPPORTED",
      );
    }
    if (body.includes("\0"))
      throw fail(
        "无法将此类型作为文本附件发送。",
        "ERR_ATTACHMENT_UNSUPPORTED",
      );
    const content = "附件 " + a.name + "\n" + body;
    items.push(
      provider === "codex"
        ? { type: "text", text: content, text_elements: [] }
        : { type: "text", text: content },
    );
  }
  return items;
}
function approved(val: any) {
  const decision = typeof val === "object" ? val?.decision : val;
  return [true, "accept", "approved", "allow_once", "allow", "once"].includes(
    decision,
  );
}
const clientInfo = { name: "glint", title: "Glint", version: clientVersion };
export async function session(
  dataDir: string,
  p: Dict,
  hooks: Hooks = {},
  diagnostic = false,
) {
  const macGuarded = process.platform === "darwin" && (p.protectedPaths?.length || p.parallelIsolation ||
    (p.permissionMode === "read_only" && !trustedReview(p) && !diagnostic));
  const open = (params: Dict, prices?: Set<string>) =>
    openProviderSession(dataDir, params, hooks, diagnostic, prices);
  if (p.providerId === "antigravity")
    return openAntigravity(p, macGuarded && !diagnostic, open, hooks.signal);
  if (p.providerId === "opencode") {
    hooks.onStartupStage?.("pricing");
    return openOpenCode(p, diagnostic, macGuarded, open, hooks.signal);
  }
  return p.providerId === "codex" ? retryCodexAccountRouting(hooks, () => open(p)) : open(p);
}

async function openProviderSession(
  dataDir: string,
  p: Dict,
  hooks: Hooks,
  diagnostic: boolean,
  openingPrices?: Set<string>,
) {
  const provider = p.providerId as Provider;
  await validateCollaborationLaunch(p);
  const codex = provider === "codex";
  const attachmentHost = {
    dataDir,
    isolated: trustedReview(p) || (process.platform !== "darwin" &&
      (!!p.parallelIsolation || !!p.protectedPaths?.length || (p.permissionMode === "read_only" && !codex))),
  };
  const legacyId = legacyCodexIdentity(p);
  if (legacyId && diagnostic)
    throw fail("旧版会话仅可由明确的恢复动作打开。", "ERR_BRANCH_UNAVAILABLE");
  const free =
    provider === "opencode" ? openingPrices ?? await sessionFreeModels(hooks.signal) : new Set<string>();
  const priceCheckedAt = provider === "opencode" ? new Date().toISOString() : undefined;
  if (provider === "opencode" && !diagnostic) requireFree(p.modelId, free);
  hooks.onStartupStage?.("launch");
  const privateEnv =
    provider === "opencode"
      ? await openCodeEnv(dataDir, p.modelId, p)
      : undefined;
  let env = { ...(privateEnv ?? process.env) };
  if (p.executionEnv) env = await applyExecutionEnv(env, p.executionEnv, p);
  if (privateEnv) restoreOpenCodeActivationEnv(env, privateEnv);
  for (const name of [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_GENAI_USE_VERTEXAI",
  ])
    delete env[name];
  const groupingScope = codex ? await prepareCodexEnv(env) : undefined;
  const args = codex ? codexAppServerArgs() : provider === "opencode" ? ["acp"] : antigravityArgs(p);
  if (trustedReview(p) && p.mcpServers?.length)
    throw fail("普通评审不启用外部场景工具。", "ERR_LOCK_UNSUPPORTED");
  const activeTools: Dict[] = diagnostic ? [] : (p.mcpServers ?? []);
  const mcpServers: Dict[] = activeTools.map((m) => {
    if (m.transport === "http")
      return { type: "http", name: m.name, url: m.url, headers: [] };
    const references = new Set<string>();
    const explicit: Record<string, string> = {};
    for (const [key, value] of Object.entries(m.env ?? {})) {
      if (value === "${" + key + "}") references.add(key);
      else explicit[key] = String(value);
    }
    if (p.profileId === "data-analysis" && m.name === "jupyter-kernel")
      for (const key of [
        "JUPYTER_URL",
        "JUPYTER_TOKEN",
        "DOCUMENT_ID",
        "DOCUMENT_URL",
        "DOCUMENT_TOKEN",
        "CODE_SANDBOX_URL",
        "CODE_SANDBOX_TOKEN",
      ])
        references.add(key);
    if (codex) {
      args.push(
        "-c",
        "mcp_servers." + m.name + ".command=" + JSON.stringify(m.command),
        "-c",
        "mcp_servers." + m.name + ".args=" + JSON.stringify(m.args),
      );
      const vars = [...references].filter(
        (key) => process.env[key] !== undefined,
      );
      if (vars.length)
        args.push(
          "-c",
          "mcp_servers." + m.name + ".env_vars=" + JSON.stringify(vars),
        );
      for (const [key, v] of Object.entries(explicit))
        args.push(
          "-c",
          "mcp_servers." + m.name + ".env." + key + "=" + JSON.stringify(v),
        );
    }
    return {
      name: m.name,
      command: m.command,
      args: m.args,
      env: [
        ...Object.entries(explicit).map(([name, value]) => ({ name, value })),
        ...[...references].flatMap((name) =>
          process.env[name] !== undefined
            ? [{ name, value: process.env[name]! }]
            : [],
        ),
      ],
    };
  });
  if (codex)
    for (const m of activeTools.filter((m) => m.transport === "http"))
      args.push(
        "-c",
        "mcp_servers." + m.name + ".url=" + JSON.stringify(m.url),
      );
  const protectedCodex = codex && (p.protectedPaths?.length || p.parallelIsolation)
    ? await prepareProtectedCodex(p, env, clientInfo, diagnostic)
    : undefined;
  if (protectedCodex)
    args.push("-c", "sqlite_home=" + JSON.stringify(protectedCodex.scratch));
  const guarded = await guardCommand(
    p.cwd,
    p.protectedPaths || [],
    p.binaryPath,
    args,
    {
      provider,
      dataDir,
      env,
      protectedCodex,
      agyStorage: p.agyStorage,
      openCodePersonalPaths: p.openCodePersonalPaths,
      executionEnv: p.executionEnv,
      parallelIsolation: p.parallelIsolation === true,
      parallelSourceRoot: p.parallelIsolation ? p.parallelSourceRoot : undefined,
      readOnly: p.permissionMode === "read_only" && !trustedReview(p) &&
        (!diagnostic || p.parallelIsolation === true) && (!codex || p.parallelIsolation === true),
    },
  ).catch(async error => { await removeCodexScratch(protectedCodex); throw error; });
  if (hooks.signal?.aborted) {
    await removeCodexScratch(protectedCodex);
    throw fail("已停止。", "ERR_CANCELLED");
  }
  const launchEnv = { ...env, ...guarded.env };
  // PSEC already checked the endpoint (including an explicit disabled
  // result) when creating its network policy. Do not read a second setting.
  const windowsGuarded = process.platform === "win32" && !!guarded.env?.GLINT_PRIVATE_PSEC_COUNT;
  if (process.platform === "win32" && !windowsGuarded && (p.collaborationProtection === "trusted" || provider === "opencode") &&
      !launchEnv.HTTPS_PROXY && !launchEnv.HTTP_PROXY && !launchEnv.https_proxy && !launchEnv.http_proxy &&
      !launchEnv.ALL_PROXY && !launchEnv.all_proxy) {
    const configured = await windowsProxyForProvider(launchEnv);
    if (configured) launchEnv.HTTPS_PROXY = launchEnv.HTTP_PROXY = configured;
  }
  if (provider === "opencode") bypassOpenCodeProxy(launchEnv, windowsGuarded);
  let vendorSessionId = "",
    turnId = "",
    text = "",
    closed = false,
    active = false,
    turnFinished = false,
    cancelRequested = false,
    modelId = "";
  let acpPromptInFlight = false;
  let dispatchCheck: AbortController | undefined;
  let dispatchPriceCheckedAt: string | undefined;
  const cancelPermissions = new Set<() => void>();
  const fileProposals = codexFileProposals();
  let finish: ((value: Dict) => void) | undefined,
    abortTurn: ((e: Error) => void) | undefined;
  const emit = (type: string, fields: Dict = {}) => {
    try {
      hooks.onEvent?.({ type, vendorSessionId, ...fields });
    } catch {}
  };
  const toolStarts = new Map<string, { started: number; title: string }>();
  function toolEvent(
    id: string,
    title: string | undefined,
    end: boolean,
    success: boolean,
    details: Dict = {},
  ) {
    const known = toolStarts.get(id);
    const label = title || known?.title || "Tool";
    if (!end && known) return;
    if (!end) toolStarts.set(id, { started: Date.now(), title: label });
    else toolStarts.delete(id);
    emit(end ? "tool.finished" : "tool.started", {
      id,
      callId: id,
      name: label,
      title: label,
      inputSummary: label,
      ...details,
      ...(end
        ? {
            ok: success,
            ...(known ? { durationMs: Date.now() - known.started } : {}),
          }
        : {}),
    });
  }
  let quota: ReturnType<typeof codexQuota>;
  const rpc = stdioRpc(
    guarded.command,
    guarded.args,
    p.cwd,
    launchEnv,
    async (method, params, id) => {
      if (
        !codex &&
        (!acpPromptInFlight ||
          !vendorSessionId ||
          params.sessionId !== vendorSessionId)
      ) {
        // ACP session/load can replay past tool calls and messages. Only a prompt
        // written by this process authorizes callbacks or contributes to its timeline.
        if (id === undefined) return;
        if (method === "session/request_permission")
          return { outcome: { outcome: "cancelled" } };
        throw Error("No matching live prompt");
      }
      if (id !== undefined) {
        if (
          method === "session/request_permission" ||
          method === "mcpServer/elicitation/request" ||
          /^item\/(?:commandExecution|fileChange|permissions)\/requestApproval$/.test(
            method,
          )
        ) {
          const fileApproval =
            codex && method === "item/fileChange/requestApproval";
          const guardedFile =
            fileApproval &&
            (p.permissionMode === "read_only" || !!p.protectedPaths?.length);
          const proposal =
            fileApproval && active
              ? fileProposals.get(params, vendorSessionId, turnId)
              : undefined;
          const paths = proposal && changedPaths(proposal);
          const scope = guardedFile
            ? await fileApprovalScope(
                p.cwd,
                p.protectedPaths ?? [],
                params,
                proposal,
              )
            : undefined;
          const blocked = guardedFile
            ? p.permissionMode === "read_only" || scope !== "verified"
            : await protectedEdit(
                p.cwd,
                p.protectedPaths ?? [],
                method,
                params,
              );
          const denyFile = (verifiedHit: boolean) =>
            emit("provider.permissionDenied", {
              method,
              itemId: params.itemId,
              touchedFiles: paths ?? [],
              errorCode: verifiedHit
                ? "ERR_PROTECTED_PATH_VIOLATION"
                : "ERR_PROVIDER_DENIED",
            });
          if (blocked && guardedFile) denyFile(scope === "protected");
          else if (blocked)
            toolEvent(
              String(params.toolCall?.toolCallId ?? params.itemId ?? id),
              "Protected file",
              true,
              false,
              { errorCode: "ERR_PROTECTED_PATH_VIOLATION" },
            );
          let allowed =
            !blocked &&
            !cancelRequested &&
            (await allowWorkspaceDeletion(p, method, params));
          if (
            !blocked &&
            !allowed &&
            (p.permissionMode !== "read_only" ||
              workspaceReadScope(p.cwd, method, params) !== null) &&
            !cancelRequested &&
            hooks.onApproval
          ) {
            let stop!: () => void;
            const interrupted = new Promise<string>((resolve) => {
              stop = () => resolve("deny");
            });
            cancelPermissions.add(stop);
            try {
              allowed = approved(
                await Promise.race([
                  interrupted,
                  hooks.onApproval({
                    id: String(id),
                    method,
                    summary:
                      (paths?.length ? paths.join(" · ") : undefined) ||
                      params.command ||
                      params.toolCall?.title ||
                      params.message ||
                      method,
                    detail: proposal
                      ? { ...params, changes: proposal, touchedFiles: paths }
                      : params,
                    options: params.options || [],
                  }),
                ]),
              );
            } finally {
              cancelPermissions.delete(stop);
            }
          }
          if (guardedFile && allowed) {
            const current = fileProposals.get(params, vendorSessionId, turnId);
            allowed =
              !!proposal &&
              active &&
              !cancelRequested &&
              current === proposal &&
              (await fileApprovalScope(
                p.cwd,
                p.protectedPaths ?? [],
                params,
                current,
              )) === "verified" &&
              fileProposals.get(params, vendorSessionId, turnId) === proposal &&
              active &&
              !cancelRequested;
            if (!allowed) denyFile(false);
          }
          if (method === "mcpServer/elicitation/request") {
            if (params.mode === "url" || !allowed || cancelRequested)
              return {
                action: cancelRequested ? "cancel" : "decline",
                content: null,
                _meta: null,
              };
            const fields = params.requestedSchema?.properties ?? {};
            const content: Dict = {};
            for (const [name, field] of Object.entries(fields) as [
              string,
              Dict,
            ][]) {
              const choices =
                field.enum ?? field.oneOf?.map((v: Dict) => v.const);
              const once = Array.isArray(choices)
                ? choices.find(
                    (x) =>
                      typeof x === "string" &&
                      /^(accept|allow|approve|allow_once|accept_once|approve_once|once)$/i.test(
                        x,
                      ),
                  )
                : undefined;
              if (once) content[name] = once;
              else if (
                field.type === "boolean" &&
                ["allow", "approve", "confirmed"].includes(name)
              )
                content[name] = true;
              else if (params.requestedSchema?.required?.includes(name))
                return { action: "decline", content: null, _meta: null };
            }
            return { action: "accept", content, _meta: null };
          }
          if (method === "session/request_permission") {
            if (cancelRequested) return { outcome: { outcome: "cancelled" } };
            const preferred = (params.options || []).find(
              (o: Dict) => o.kind === (allowed ? "allow_once" : "reject_once"),
            );
            return {
              outcome: preferred
                ? { outcome: "selected", optionId: preferred.optionId }
                : { outcome: "cancelled" },
            };
          }
          if (method === "item/permissions/requestApproval")
            return {
              permissions: allowed ? params.permissions : {},
              scope: "turn",
            };
          return { decision: allowed ? "accept" : "decline" };
        }
        if (method === "item/tool/requestUserInput" && hooks.onQuestion) {
          const q = params.questions ?? [];
          const response = await hooks.onQuestion({
            id: String(id),
            questions: q,
            detail: params,
          });
          if (response?.answers) return response;
          return {
            answers: Object.fromEntries(
              q.map((v: Dict) => [
                v.id,
                { answers: typeof response === "string" ? [response] : [] },
              ]),
            ),
          };
        }
        emit("provider.unsupported_request", { method });
        throw Error("unsupported client request");
      }
      if (codex && method === "account/rateLimits/updated") {
        if (!legacyId) quota = codexQuota(params) ?? quota;
        return;
      }
      if (!active) return; // Old ACP history may replay while loading a session.
      if (method === "turn/started") {
        turnId = params.turn?.id || turnId;
        emit("provider.turn", { vendorTurnId: turnId });
      }
      if (
        method === "turn/completed" &&
        (!turnId || params.turn?.id === turnId)
      ) {
        const status = params.turn?.status;
        turnFinished = true;
        fileProposals.clear();
        let error: string | undefined;
        let errorCode: string | undefined;
        if (status !== "completed" && status !== "interrupted") {
          const raw = params.turn?.error;
          const rawMsg = typeof raw === "string"
            ? raw
            : typeof raw?.message === "string"
              ? raw.message
              : typeof raw?.error === "string"
                ? raw.error
                : "";
          if (rawMsg) {
            const classified = nativeError(rawMsg);
            errorCode = classified.code === "ERR_PROVIDER_REJECTED" ? "ERR_PROVIDER_TURN_FAILED" : classified.code;
            error = classified.code === "ERR_PROVIDER_REJECTED" ? rawMsg.slice(0, 300) : classified.message;
          } else {
            error = "助理回合失败。";
            errorCode = "ERR_PROVIDER_TURN_FAILED";
          }
        }
        finish?.({
          status:
            status === "completed"
              ? "completed"
              : status === "interrupted"
                ? "interrupted"
                : "failed",
          text,
          vendorSessionId,
          vendorTurnId: turnId,
          error,
          errorCode,
        });
      }
      if (
        method === "item/reasoning/summaryTextDelta" &&
        typeof params.delta === "string"
      )
        emit("agent.delta", { text: params.delta, channel: "thinking" });
      if (method === "item/agentMessage/delta") {
        const delta = String(params.delta ?? "");
        text += delta;
        emit("agent.delta", { text: delta });
      }
      if (
        method === "item/completed" &&
        params.item?.type === "agentMessage" &&
        !text
      ) {
        text = String(params.item.text ?? "");
        if (text) emit("agent.delta", { text });
      }
      // Completed plan text is canonical; the native delta stream is provisional.
      if (method === "item/completed" && params.item?.type === "plan" &&
          params.turnId === turnId && params.threadId === vendorSessionId && typeof params.item.text === "string") {
        const plan = params.item.text.trim();
        if (plan && !text.trimEnd().endsWith(plan)) {
          const delta = (text ? "\n\n" : "") + plan;
          text += delta;
          emit("agent.delta", { text: delta });
        }
      }
      if (
        (method === "item/started" || method === "item/completed") &&
        params.item &&
        !["agentMessage", "userMessage", "reasoning", "plan"].includes(params.item.type)
      ) {
        const item = params.item;
        if (item.type === "fileChange") {
          if (
            method === "item/started" &&
            params.threadId === vendorSessionId &&
            params.turnId === turnId
          )
            fileProposals.started(params);
          else if (method === "item/completed") fileProposals.completed(params);
        }
        const touchedFiles =
          item.type === "fileChange" && Array.isArray(item.changes)
            ? item.changes
                .flatMap((c: Dict) => [c?.path, c?.kind?.move_path])
                .filter((path: any) => typeof path === "string")
            : [];
        toolEvent(
          item.id,
          item.type,
          method === "item/completed",
          !item.error &&
            (item.type === "fileChange"
              ? item.status === "completed"
              : item.status !== "failed" && item.status !== "declined") &&
            (item.exitCode == null || item.exitCode === 0),
          {
            touchedFiles,
            ...(typeof item.status === "string"
              ? { nativeStatus: item.status }
              : {}),
            ...(item.error
              ? { error: String(item.error.message ?? "").slice(0, 200) }
              : {}),
          },
        );
      }
      if (method === "session/update") {
        const u = params.update || {};
        if (
          u.sessionUpdate === "agent_message_chunk" &&
          u.content?.type === "text"
        ) {
          text += u.content.text;
          emit("agent.delta", { text: u.content.text });
        }
        if (
          u.sessionUpdate === "tool_call" ||
          u.sessionUpdate === "tool_call_update"
        ) {
          const done = ["completed", "failed"].includes(u.status);
          const touchedFiles =
            Array.isArray(u.locations) &&
            ["edit", "delete", "move"].includes(u.kind)
              ? u.locations
                  .map((l: Dict) => l.path)
                  .filter((path: any) => typeof path === "string")
              : [];
          toolEvent(u.toolCallId, u.title, done, u.status !== "failed", {
            status: u.status,
            touchedFiles,
          });
        }
      }
    },
    (error) => {
      closed = true;
      abortTurn?.(error);
    },
    (method) => {
      if (method === "turn/start" || method === "session/prompt" || method === "turn/steer")
        emit("provider.request_queued", {
          method, modelId, vendorSessionId,
          ...(dispatchPriceCheckedAt ? { priceCheckedAt: dispatchPriceCheckedAt } : {}),
        });
    },
  );
  const negotiation = await (async () => {
    // During startup there is no session to interrupt yet. Closing the child
    // rejects its pending RPC immediately, even when initialize never replies.
    const cancelStartup = () => {
      cancelRequested = true;
      void rpc.close().catch(() => {});
    };
    hooks.signal?.addEventListener("abort", cancelStartup, { once: true });
    try {
      if (hooks.signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
      const route = codex
        ? await negotiateCodex(rpc, p, hooks, diagnostic, clientInfo, protectedCodex)
        : await negotiateAcp(rpc, p, hooks, diagnostic, clientInfo, mcpServers, free, priceCheckedAt,
            windowsGuarded, () => cancelRequested);
      if (hooks.signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
      if (!diagnostic && !route.vendorSessionId)
        throw fail("助理缺少会话回执。", "ERR_PROVIDER_PROTOCOL");
      return route;
    } catch (e) {
      await rpc.close();
      await removeCodexScratch(protectedCodex);
      if (hooks.signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
      if ((e as Dict)?.code === "ERR_PROVIDER_TIMEOUT")
        throw fail("助理启动超时，消息尚未发送。", "ERR_PROVIDER_STARTUP_TIMEOUT");
      throw e;
    } finally {
      hooks.signal?.removeEventListener("abort", cancelStartup);
    }
  })();
  if (codex && diagnostic && p.checkQuota)
    quota = await rpc.call("account/rateLimits/read", {}, 5000).then(codexQuota).catch(() => undefined) ?? quota;
  ({ vendorSessionId, modelId } = negotiation);
  const { confirmedReasoningEffort, offeredModels, billingRoute, loadSession, pinAcpModel, verifiedIdle } = negotiation;
  if (!diagnostic) emit("provider.session", {
    vendorSessionId, modelId, processId:rpc.processId,
    ...(p.reasoningEffort ? { requestedReasoningEffort:p.reasoningEffort } : {}),
    ...(confirmedReasoningEffort ? { confirmedReasoningEffort } : {}),
  });
  const interrupt = async () => {
    cancelRequested = true;
    for (const stop of cancelPermissions) stop();
    if (!active || closed || turnFinished) return;
    if (dispatchCheck) {
      dispatchCheck.abort();
      return;
    }
    if (codex) {
      if (turnId)
        await rpc.call(
          "turn/interrupt",
          { threadId: vendorSessionId, turnId },
          10000,
        );
    } else rpc.notify("session/cancel", { sessionId: vendorSessionId });
  };
  const abort = () => {
    void interrupt().catch(() => {});
  };
  hooks.signal?.addEventListener("abort", abort, { once: true });
  return {
    vendorSessionId,
    groupingScope,
    modelId,
    offeredModels,
    billingRoute,
    loadSession,
    verifiedIdle,
    get quota() { return quota; },
    interrupt,
    canSteer: codex
      ? () => active && !!turnId && !cancelRequested && !turnFinished && !closed
      : undefined,
    steer: codex
      ? async (prompt: string, attachments: FrozenAttachment[] = []) => {
          if (!active || !turnId || cancelRequested)
            throw fail("没有可引导的助理回合。", "ERR_STEER_UNAVAILABLE");
          const result = await rpc.call("turn/steer", {
            threadId: vendorSessionId,
            expectedTurnId: turnId,
            input: blocks(prompt, attachments, provider, attachmentHost),
          });
          if (result.turnId !== turnId)
            throw fail(
              "助理未确认引导目标。",
              "ERR_PROVIDER_PROTOCOL",
              "unknown",
            );
          return { vendorSessionId, vendorTurnId: turnId };
        }
      : undefined,
    close: async () => {
      hooks.signal?.removeEventListener("abort", abort);
      await rpc.close();
      await removeCodexScratch(protectedCodex);
    },
    send: async (prompt: string, attachments: FrozenAttachment[] = [], options?: TurnOptions) => {
      if (diagnostic || active || closed || hooks.signal?.aborted)
        throw fail("该段无法投递新回合。", "ERR_SEGMENT_UNAVAILABLE");
      if (options && !codex) throw fail("仅 Codex 支持此回合选项。", "ERR_TURN_OPTION_UNAVAILABLE");
      const turnParams = codex
        ? codexTurnParameters(offeredModels.find((m: Dict) => m.id === modelId)!, p.reasoningEffort || confirmedReasoningEffort, options)
        : {};
      const content = blocks(prompt, attachments, provider, attachmentHost);
      active = true;
      turnFinished = false;
      toolStarts.clear();
      fileProposals.clear();
      text = "";
      turnId = "";
      cancelRequested = false;
      try {
        if (provider === "opencode") {
          dispatchCheck = new AbortController();
          try {
            dispatchPriceCheckedAt = await verifyOpenCodeDispatch(modelId, pinAcpModel, dispatchCheck.signal);
          } finally {
            dispatchCheck = undefined;
          }
        }
        if (cancelRequested || hooks.signal?.aborted)
          throw fail("投递前已停止。", "ERR_CANCELLED");
        if (codex) {
          const end = new Promise<Dict>((resolve, reject) => {
            finish = resolve;
            abortTurn = reject;
          });
          void end.catch(() => {});
          const started = await rpc.call("turn/start", {
            threadId: vendorSessionId,
            model: modelId,
            input: content,
            ...turnParams,
            ...(p.reasoningEffort ? { effort:p.reasoningEffort } : {}),
          });
          turnId = started.turn?.id || turnId;
          if (!turnId)
            throw fail("未收到回合标识。", "ERR_PROVIDER_PROTOCOL", "unknown");
          if (cancelRequested && !turnFinished) await interrupt().catch(() => {});
          return await end;
        }
        acpPromptInFlight = true;
        const end = await rpc.call(
          "session/prompt",
          { sessionId: vendorSessionId, prompt: content },
          0,
        );
        const acpFailed = end.stopReason !== "cancelled" && end.stopReason !== "end_turn";
        let acpError: string | undefined;
        let acpErrorCode: string | undefined;
        if (acpFailed) {
          const rawReason = String(end.error?.message || end.error || end.stopReason || "");
          const classified = rawReason ? nativeError(rawReason) : undefined;
          if (classified && classified.code !== "ERR_PROVIDER_REJECTED") {
            acpError = classified.message;
            acpErrorCode = classified.code;
          } else {
            acpError = end.stopReason ? `助理未完成回复 (${end.stopReason})。` : "助理回合失败。";
            acpErrorCode = "ERR_PROVIDER_TURN_FAILED";
          }
        }
        return {
          status:
            end.stopReason === "cancelled"
              ? "interrupted"
              : end.stopReason === "end_turn"
                ? "completed"
                : "failed",
          vendorSessionId,
          text,
          stopReason: end.stopReason,
          ...(acpError ? { error: acpError, errorCode: acpErrorCode } : {}),
        };
      } finally {
        active = false;
        acpPromptInFlight = false;
        fileProposals.clear();
        finish = undefined;
        abortTurn = undefined;
      }
    },
  };
}
