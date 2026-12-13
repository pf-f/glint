import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fail, type Dict, type Hooks } from "./common.ts";
import { callDuringStartup, startupMs, type stdioRpc } from "./rpc.ts";
import { requireFree } from "./free.ts";
import { verifyOpenCodeChoices } from "./opencode-history.ts";
import { reasoningLevels, requireEffort } from "./session-models.ts";

function modelOptions(session: Dict) {
  const picker = (session.configOptions || []).find(
    (o: Dict) => o.id === "model" || o.category === "model",
  );
  const choices: Dict[] = (picker?.options || []).flatMap(
    (x: Dict) => x.options || [x],
  );
  const offered: Dict[] = session.models?.availableModels || [];
  const options = new Map<string, string>();
  for (const x of offered) options.set(x.modelId, x.name || x.modelId);
  for (const x of choices) options.set(x.value, x.name || x.value);
  return {
    picker,
    choices,
    options,
    current: picker?.currentValue || session.models?.currentModelId,
  };
}
function acpThoughtOption(config: Dict) {
  return config.configOptions?.find((o: Dict) =>
    o.category === "thought_level" || o.id === "thought_level" || o.id === "reasoning_effort");
}
function acpLevels(config: Dict) {
  const option = acpThoughtOption(config);
  const choices: Dict[] = (option?.options || []).flatMap((o: Dict) => o.options || [o]);
  return reasoningLevels(choices.map(o => o.value), option?.defaultValue);
}

export async function negotiateAcp(
  rpc: Pick<ReturnType<typeof stdioRpc>, "call">,
  p: Dict,
  hooks: Hooks,
  diagnostic: boolean,
  clientInfo: Dict,
  mcpServers: Dict[],
  free: Set<string>,
  priceCheckedAt: string | undefined,
  windowsGuarded: boolean | undefined,
  cancelRequested: () => boolean,
) {
  const provider = p.providerId;
  let openingDeadline: number | undefined = performance.now() + startupMs;
  const startupCall = async (method: string, params: Dict) => {
    if (hooks.signal?.aborted || cancelRequested()) throw fail("已停止。", "ERR_CANCELLED");
    if (openingDeadline === undefined) return rpc.call(method, params, startupMs);
    try {
      return await callDuringStartup(rpc, openingDeadline, method, params);
    } catch (e) {
      // A PSEC-only login failure must not invalidate the user's normal ACP
      // account in the host catalog. The prompt has not been submitted yet.
      if (windowsGuarded && provider === "antigravity" && (e as Dict)?.code === "ERR_PROVIDER_AUTH_REQUIRED")
        throw fail(
          "Windows 隔离会话无法确认 Antigravity 登录。请检查官方客户端登录后重新检测。目录保护仍有效，本回合未发送。",
          "ERR_WINDOWS_ACP_AUTH",
        );
      throw e;
    }
  };
  let pinAcpModel: (() => Promise<void>) | undefined;
  let confirmedReasoningEffort: string | undefined;
  hooks.onStartupStage?.("initialize");
  const init = await startupCall("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo });
  if (init.protocolVersion !== 1)
    throw fail("不支持的 ACP 版本。", "ERR_PROVIDER_PROTOCOL");
  if (
    typeof init.agentInfo?.name === "string" &&
    !(provider === "opencode" ? /opencode/i : /antigravity/i).test(init.agentInfo.name)
  )
    throw fail(
      "所选程序与预期的助理身份不符。",
      "ERR_BRANCH_IDENTITY_CHANGED",
    );
  const loadSession = init.agentCapabilities?.loadSession === true;
  if (
    !init.agentCapabilities?.mcpCapabilities?.http &&
    mcpServers.some((t) => t.type === "http")
  ) {
    const candidates = [
      "./profiles/_runtime/mcp-http.cjs",
      "../../../../profiles/_runtime/mcp-http.cjs",
    ].map((s) => fileURLToPath(new URL(s, import.meta.url)));
    let bridge: string | undefined;
    for (const path of candidates)
      if (
        await stat(path)
          .then((s) => s.isFile())
          .catch(() => false)
      ) {
        bridge = path;
        break;
      }
    if (!bridge)
      throw fail(
        "找不到随 Host 发布的 HTTP MCP 适配器。",
        "ERR_MCP_UNSUPPORTED",
      );
    for (const [i, tool] of mcpServers.entries())
      if (tool.type === "http")
        mcpServers[i] = {
          name: tool.name,
          command: process.execPath,
          args: [bridge, tool.url],
          env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
        };
  }
  if (p.vendorSessionId && !loadSession)
    throw fail("此助理不支持恢复该会话。", "ERR_RESUME_UNSUPPORTED");
  hooks.onStartupStage?.("session");
  const setup = await startupCall(
    p.vendorSessionId ? "session/load" : "session/new",
    {
      cwd: p.cwd,
      mcpServers,
      ...(p.vendorSessionId ? { sessionId: p.vendorSessionId } : {}),
    },
  ).catch((error: Dict) => {
    if (
      provider === "opencode" && windowsGuarded && error?.rpcServerUnavailable === true
    ) {
      throw fail(
        "Windows 隔离会话无法连接 OpenCode 本机服务。请核对代理与系统兼容性。目录保护仍有效，本回合未发送。",
        "ERR_WINDOWS_OPENCODE_LOCAL",
      );
    }
    throw error;
  });
  if (
    p.vendorSessionId &&
    setup.sessionId != null &&
    setup.sessionId !== p.vendorSessionId
  )
    throw fail("ACP 返回了不同的助理会话。", "ERR_BRANCH_IDENTITY_CHANGED");
  // A valid LoadSessionResponse does not require sessionId. Its JSON-RPC
  // response is correlated with this exact session/load request.
  const vendorSessionId: string = p.vendorSessionId || setup.sessionId;
  const m = modelOptions(setup);
  if (p.historyRuntime) verifyOpenCodeChoices(m.options.keys(), p.modelId);
  const offeredModels: Dict[] = [...m.options]
    .filter(([id]) => provider !== "opencode" || free.has(id))
    .map(([id, label]) => ({
      id,
      label,
      isDefault: m.current === id,
      verifiedFree: free.has(id),
      ...(free.has(id) ? { priceCheckedAt } : {}),
      ...(m.current === id ? acpLevels(setup) : {}),
      source: "native",
    }));
  const modelId: string =
    p.modelId ||
    offeredModels.find((x) => x.isDefault)?.id ||
    offeredModels[0]?.id;
  const billingRoute = provider === "opencode" ? "official_free_only" : "native_acp_gemini";
  // ACP thought levels describe only the currently selected model. Inspect
  // another model inside this disposable diagnostic session, never a user's thread.
  if (diagnostic && m.picker && (provider === "opencode" || acpThoughtOption(setup))) {
    for (const model of offeredModels) {
      if (model.id === m.current || !m.choices.some(c => c.value === model.id)) continue;
      const selected = await startupCall("session/set_config_option", {
        sessionId: vendorSessionId, configId: m.picker.id, value: model.id,
      }).catch(() => undefined);
      if (selected && modelOptions(selected).current === model.id)
        Object.assign(model, acpLevels(selected));
    }
  }
  if (!diagnostic) {
    hooks.onStartupStage?.("model");
    if (!modelId || !offeredModels.some((x) => x.id === modelId))
      throw fail("助理未提供符合本次线路的模型。", "ERR_MODEL_UNAVAILABLE");
    if (provider === "opencode") requireFree(modelId, free);
    let activeConfig = setup;
    const staleAck = (message: string, code: string) =>
      Object.assign(fail(message, code), { staleSelectionAck: true });
    const pinEffort = async () => {
      const option = acpThoughtOption(activeConfig);
      requireEffort(p.reasoningEffort, acpLevels(activeConfig));
      if (!p.reasoningEffort) return;
      if (option.currentValue !== p.reasoningEffort) {
        activeConfig = await startupCall("session/set_config_option", {
          sessionId: vendorSessionId, configId: option.id, value: p.reasoningEffort,
        });
        if (modelOptions(activeConfig).current !== modelId ||
            acpThoughtOption(activeConfig)?.currentValue !== p.reasoningEffort)
          throw staleAck("助理未确认选定的模型和推理强度。", "ERR_REASONING_UNAVAILABLE");
      }
      confirmedReasoningEffort = p.reasoningEffort;
    };
    const configureRoute = async (pinModel: boolean) => {
      if (!pinModel) return pinEffort();
      if (m.picker && m.choices.some((c) => c.value === modelId)) {
        const v = await startupCall("session/set_config_option", {
          sessionId: vendorSessionId,
          configId: m.picker.id,
          value: modelId,
        });
        if (
          !v.configOptions?.some(
            (o: Dict) => o.id === m.picker.id && o.currentValue === modelId,
          )
        )
          throw staleAck("模型选择缺少确认。", "ERR_MODEL_UNAVAILABLE");
        activeConfig = v;
      } else {
        const selected = await startupCall("session/set_model", {
          sessionId: vendorSessionId,
          modelId,
        });
        const actual = selected?.modelId ?? selected?.currentModelId;
        if (actual !== undefined && actual !== modelId)
          throw fail("助理未确认选定模型。", "ERR_MODEL_UNAVAILABLE");
        activeConfig = selected ?? {};
      }
      await pinEffort();
    };
    const confirmRoute = async (pinModel: boolean) => {
      try {
        await configureRoute(pinModel);
      } catch (error) {
        // OpenCode 2.4 may reply with the previous selection. Reapply the
        // full route once; only an exact native ACK may release the prompt.
        if (!(error as Dict).staleSelectionAck || !m.picker ||
            cancelRequested() || hooks.signal?.aborted) throw error;
        await delay(150, undefined, { signal: hooks.signal });
        await configureRoute(true);
      }
    };
    pinAcpModel = () => confirmRoute(true);
    await confirmRoute(m.current !== modelId);
  }
  openingDeadline = undefined;
  return { vendorSessionId, modelId, offeredModels, confirmedReasoningEffort, billingRoute, loadSession, pinAcpModel, verifiedIdle: false };
}
