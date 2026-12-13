import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fail, type Dict, type Hooks } from "./common.ts";
import { codexEnvironment, codexGroupingScope } from "./state.ts";
import type { ProtectedCodex } from "./codex-protected.ts";
import type { stdioRpc } from "./rpc.ts";
import { reasoningLevels, requireEffort } from "./session-models.ts";
import { codexTiers } from "./codex-turn.ts";

export async function prepareCodexEnv(env: NodeJS.ProcessEnv) {
  delete env.CODEX_HOME;
  delete env.CODEX_SQLITE_HOME;
  const personal = await codexEnvironment();
  Object.assign(env, personal);
  return codexGroupingScope(personal);
}

export function codexAppServerArgs() {
  return ["app-server", "--listen", "stdio://", "-c", 'model_provider="openai"'];
}

export async function retryCodexAccountRouting<T>(hooks: Hooks, open: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (error) {
      // The account/read failure may remain cached for the life of app-server.
      // Initialization has closed the process and sent no turn.
      if ((error as Dict)?.code !== "ERR_CODEX_ACCOUNT_ROUTING" || attempt >= 3 || hooks.signal?.aborted)
        throw error;
      await delay(400 * attempt, undefined, { signal: hooks.signal });
    }
  }
}

export async function negotiateCodex(
  rpc: Pick<ReturnType<typeof stdioRpc>, "call" | "notify">,
  p: Dict,
  hooks: Hooks,
  diagnostic: boolean,
  clientInfo: Dict,
  protectedCodex?: ProtectedCodex,
) {
  const expectedCodexId = p.vendorSessionId || protectedCodex?.threadId;
  let vendorSessionId = "";
  let confirmedReasoningEffort: string | undefined;
  let verifiedIdle = false;
  hooks.onStartupStage?.("initialize");
  const client = await rpc.call("initialize", { clientInfo, capabilities: { experimentalApi: true } }).catch(error => {
    if (protectedCodex && error?.windowsAccessDenied) {
      const target = error.windowsAccessTarget;
      const failure = fail(
        "Codex 在 Windows 目录保护下初始化时因访问被拒绝而退出（系统错误 5）。可能无法访问所需的本地文件。目录保护仍有效，本回合未发送。",
        "ERR_WINDOWS_CODEX_ACCESS",
      );
      if (target === "installation" || target === "writer")
        Object.assign(failure, { windowsAccessTarget: target });
      throw failure;
    }
    throw error;
  });
  hooks.onStartupStage?.("account");
  rpc.notify("initialized");
  // Both calls read metadata from this initialized process. Start/resume
  // still requires the checked ChatGPT route AND the exact offered model.
  const account = rpc.call("account/read", { refreshToken: false });
  const catalog = rpc.call("model/list", { limit: 100 });
  // On an auth failure close() rejects any still-pending catalogue read.
  void catalog.catch(() => {});
  const acct = await account;
  if (acct.account?.type !== "chatgpt")
    throw fail(
      "请在此执行机以 ChatGPT 登录 Codex。",
      "ERR_PROVIDER_AUTH_REQUIRED",
    );
  const models = await catalog;
  // The mode endpoint is optional. An older server must still be usable
  // without it, and plan requires a supported route back to normal mode.
  const modeList = typeof client?.userAgent === "string" || models.data?.some((m: Dict) => Array.isArray(m.serviceTiers))
    ? await rpc.call("collaborationMode/list", {}, 2000).catch(() => undefined)
    : undefined;
  const supportsPlan = Array.isArray(modeList?.data) &&
    ["plan", "default"].every(mode => modeList.data.some((m: Dict) => m?.mode === mode));
  const offeredModels: Dict[] = (models.data || []).map((m: Dict) => ({
    id: m.model || m.id,
    label: m.displayName || m.model || m.id,
    isDefault: !!m.isDefault,
    ...(Array.isArray(m.serviceTiers) ? { serviceTiers: codexTiers(m.serviceTiers) } : {}),
    ...(supportsPlan ? { supportsPlan: true } : {}),
    ...reasoningLevels((m.supportedReasoningEfforts || []).map((v: Dict) => v.reasoningEffort), m.defaultReasoningEffort),
    source: "native",
  }));
  const modelId: string =
    p.modelId ||
    offeredModels.find((m) => m.isDefault)?.id ||
    offeredModels[0]?.id;
  if (!modelId || !offeredModels.some((m) => m.id === modelId))
    throw fail("执行机的 Codex 未提供所选模型。", "ERR_MODEL_UNAVAILABLE");
  if (!diagnostic) {
    requireEffort(p.reasoningEffort, offeredModels.find(m => m.id === modelId));
    hooks.onStartupStage?.("session");
    const params = {
      cwd: p.cwd,
      model: modelId,
      ...(p.capabilityProbe ? { ephemeral: true } : {}),
      modelProvider: "openai",
      approvalPolicy:
        p.permissionMode === "full_access"
          ? "never"
          : p.permissionMode === "read_only" ||
              (p.permissionMode === "workspace_auto" &&
                p.protectInstallDelete !== false)
            ? "untrusted"
            : "on-request",
      sandbox:
        p.permissionMode === "full_access"
          ? "danger-full-access"
          : p.permissionMode === "read_only"
            ? "read-only"
            : "workspace-write",
      ...(p.reasoningEffort
        ? { config: { model_reasoning_effort: p.reasoningEffort } }
        : {}),
    };
    if (expectedCodexId && !protectedCodex?.rollout) {
      const read = await rpc.call("thread/read", {
        threadId: expectedCodexId,
        includeTurns: false,
      });
      if (typeof read.thread?.path === "string" && read.thread.path.split(sep).includes("archived_sessions"))
        throw fail("这条 Codex 会话已归档，请先在 Codex 中恢复。", "ERR_BRANCH_UNAVAILABLE");
      if (read.thread?.id !== expectedCodexId ||
          (read.thread?.cwd && await realpath(read.thread.cwd) !== await realpath(p.cwd)))
        throw fail(
          "Codex 未确认选定的个人会话和工作目录。",
          "ERR_BRANCH_IDENTITY_CHANGED",
        );
    }
    const start = expectedCodexId
      ? await rpc.call("thread/resume", { ...params, threadId: expectedCodexId })
      : await rpc.call("thread/start", params);
    vendorSessionId = start.thread?.id;
    if (expectedCodexId && vendorSessionId !== expectedCodexId)
      throw fail(
        "Codex 未恢复选定的助理会话。",
        "ERR_BRANCH_IDENTITY_CHANGED",
      );
    if (start.modelProvider && start.modelProvider !== "openai")
      throw fail(
        "Codex 未确认 OpenAI 订阅线路。",
        "ERR_BRANCH_IDENTITY_CHANGED",
      );
    if (start.model !== modelId)
      throw fail(
        "助理返回的模型与已选模型不一致。",
        "ERR_MODEL_UNAVAILABLE",
      );
    verifiedIdle = !!expectedCodexId && start.thread?.status?.type === "idle";
    if (typeof start.reasoningEffort === "string") {
      if (p.reasoningEffort && start.reasoningEffort !== p.reasoningEffort)
        throw fail("Codex 回报的推理强度与选择不符。", "ERR_REASONING_UNAVAILABLE");
      confirmedReasoningEffort = start.reasoningEffort;
    }
  }
  return {
    vendorSessionId, modelId, offeredModels, confirmedReasoningEffort,
    billingRoute: "native_chatgpt", loadSession: true, pinAcpModel: undefined, verifiedIdle,
  };
}
