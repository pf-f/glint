import { version as clientVersion } from "../../package.json";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, stat, realpath, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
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
import { openCodeHistoryRuntime, restrictOpenCodeCatalog, verifyOpenCodeChoices } from "./opencode-history.ts";
import { officialFreeModels, requireFree } from "./free.ts";
import {
  codexEnvironment,
  codexGroupingScope,
  legacyCodexIdentity,
} from "./state.ts";
import { stdioRpc } from "./rpc.ts";
import { prepareProtectedCodex, removeCodexScratch } from "./codex-protected.ts";
import { prepareAgyStorage, openCodePersonalPaths } from "./mac-acp-storage.ts";
import { allowWorkspaceDeletion, workspaceReadScope } from "./permissions.ts";

import { attachmentLimits, attachmentText, supportedImage } from "../../../core/src/attachments.ts";

export interface FrozenAttachment {
  name: string;
  bytesBase64: string;
  mimeType?: string;
}
export function blocks(
  text: string,
  attachments: FrozenAttachment[],
  provider: Provider,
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
      a.bytesBase64.length > 4 * Math.ceil(attachmentLimits.fileBytes / 3)
    )
      throw fail("附件不是可核对的冻结快照。", "ERR_ATTACHMENT_UNSUPPORTED");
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
function reasoningLevels(values: unknown[], defaultLevel?: unknown) {
  const reasoningEfforts = [...new Set(values.filter((v): v is string =>
    typeof v === "string" && v.length > 0 && v !== "default"))];
  return {
    reasoningEfforts,
    supportsReasoning: reasoningEfforts.length > 0,
    ...(typeof defaultLevel === "string" && reasoningEfforts.includes(defaultLevel)
      ? { defaultReasoningEffort: defaultLevel } : {}),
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
function requireEffort(level: unknown, model?: Dict) {
  if (level != null && level !== "" && !model?.reasoningEfforts?.includes(level))
    throw fail("助理未提供该模型的这档推理强度，请重新选择。", "ERR_REASONING_UNAVAILABLE");
}
function approved(val: any) {
  const decision = typeof val === "object" ? val?.decision : val;
  return [true, "accept", "approved", "allow_once", "allow", "once"].includes(
    decision,
  );
}
const clientInfo = { name: "glint", title: "Glint", version: clientVersion };
async function openCodeEnv(dir: string, model: string | undefined, p: Dict) {
  const scope = JSON.stringify([
    p.storageScopeId ?? p.branchId ?? p.segmentId ?? p.cwd,
    p.permissionMode ?? "",
    p.protectedPaths ?? [],
    ...(p.collaborationProtection === "trusted" ? ["trusted"] : []),
  ]);
  const home = p.historyRuntime?.home ?? join(
    dir,
    "provider-state",
    "free-opencode",
    createHash("sha256").update(scope).digest("hex").slice(0, 32),
  );
  await mkdir(home, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {};
  for (const k of [
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ])
    if (process.env[k]) env[k] = process.env[k];
  env.HOME = home;
  if (process.platform === "win32") {
    env.USERPROFILE = home;
    env.APPDATA = join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(home, "AppData", "Local");
    await Promise.all(
      [env.APPDATA, env.LOCALAPPDATA].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
  }
  for (const k of [
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "OPENCODE_CONFIG_DIR",
  ]) {
    env[k] = join(home, k.toLowerCase());
    await mkdir(env[k]!, { recursive: true, mode: 0o700 });
  }
  Object.assign(env, {
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ["opencode"],
      ...(model ? { model, small_model: model } : {}),
      permission: trustedReview(p) ? {
        "*": "deny",
        read: "ask",
        external_directory: "deny",
      } : {
        "*": p.permissionMode === "full_access" ? "allow" : "ask",
        ...(p.permissionMode === "workspace_auto" &&
        p.protectInstallDelete === false
          ? { read: "allow" }
          : {}),
        task: "deny",
        websearch: "deny",
        generate_image: "deny",
      },
      ...(model
        ? {
            agents: {
              title: { model },
              compaction: { model },
              summary: { model },
            },
          }
        : {}),
      share: "disabled",
      plugin: [],
    }),
  });
  if (p.historyRuntime) {
    env.OPENCODE_DB = p.historyRuntime.database;
    await restrictOpenCodeCatalog(p.binaryPath, p.cwd, env, model!);
  }
  return env;
}
export async function session(
  dataDir: string,
  p: Dict,
  hooks: Hooks = {},
  diagnostic = false,
) {
  const macGuarded = process.platform === "darwin" && (p.protectedPaths?.length || p.parallelIsolation ||
    (p.permissionMode === "read_only" && !trustedReview(p) && !diagnostic));
  if (macGuarded && p.providerId === "antigravity" && !diagnostic) {
    const scope = await prepareAgyStorage(p.binaryPath, p.cwd, p.vendorSessionId);
    const cleanup = () => rm(scope.scratch, {recursive:true,force:true});
    try {
      const handle = await openProviderSession(dataDir, {...p, agyStorage:scope, vendorSessionId:scope.id}, hooks, diagnostic);
      return {...handle, close:async () => { try { await handle.close(); } finally { await cleanup(); } }};
    } catch (e) { await cleanup(); throw e; }
  }
  if (macGuarded && p.providerId === "opencode")
    p = {...p, openCodePersonalPaths:await openCodePersonalPaths(p.binaryPath,p.cwd)};
  if (p.providerId === "opencode" && p.openCodeHistory === "personal" && !diagnostic) {
    const prices = await officialFreeModels();
    requireFree(p.modelId, prices);
    const runtime = await openCodeHistoryRuntime(p.binaryPath,p.cwd);
    try {
      const handle = await openProviderSession(dataDir,{...p, historyRuntime:runtime},hooks,diagnostic,prices);
      return {...handle, close:async () => { try { await handle.close(); } finally { await runtime.close(); } }};
    } catch (error) { await runtime.close(); throw error; }
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await openProviderSession(dataDir, p, hooks, diagnostic);
    } catch (error) {
      // This account/read error can stay cached for the lifetime of app-server.
      // openProviderSession has already closed it; no thread or turn was sent.
      if (
        p.providerId !== "codex" ||
        (error as Dict)?.code !== "ERR_CODEX_ACCOUNT_ROUTING" ||
        attempt >= 3 ||
        hooks.signal?.aborted
      )
        throw error;
      await delay(400 * attempt, undefined, { signal: hooks.signal });
    }
  }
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
  const legacyId = legacyCodexIdentity(p);
  if (legacyId && diagnostic)
    throw fail("旧版会话仅可由明确的恢复动作打开。", "ERR_BRANCH_UNAVAILABLE");
  if (provider === "opencode") hooks.onStartupStage?.("pricing");
  const free =
    provider === "opencode" ? openingPrices ?? await officialFreeModels() : new Set<string>();
  const priceCheckedAt = provider === "opencode" ? new Date().toISOString() : undefined;
  if (provider === "opencode" && !diagnostic) requireFree(p.modelId, free);
  hooks.onStartupStage?.("launch");
  const privateEnv =
    provider === "opencode"
      ? await openCodeEnv(dataDir, p.modelId, p)
      : undefined;
  let env = { ...(privateEnv ?? process.env) };
  if (p.executionEnv) env = await applyExecutionEnv(env, p.executionEnv, p);
  if (privateEnv) {
    // Activate interpreters without importing a different provider configuration
    // or billing route through environment activation scripts.
    for (const key of Object.keys(env)) {
      if (
        /^(?:OPENCODE_|XDG_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/i.test(
          key,
        )
      ) {
        if (privateEnv[key] === undefined) delete env[key];
        else env[key] = privateEnv[key];
      }
    }
    for (const [key, value] of Object.entries(privateEnv)) {
      if (
        /^(?:OPENCODE_|XDG_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/i.test(
          key,
        )
      )
        env[key] = value;
    }
  }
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
  let groupingScope: string | undefined;
  if (codex) {
    delete env.CODEX_HOME;
    delete env.CODEX_SQLITE_HOME;
    const personal = await codexEnvironment();
    Object.assign(env, personal);
    groupingScope = codexGroupingScope(personal);
  }
  const args = codex
    ? [
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        'model_provider="openai"',
      ]
    : provider === "opencode"
      ? ["acp"]
      : [
          "acp",
          ...(p.permissionMode === "full_access"
            ? ["--dangerously-skip-permissions"]
            : ["--sandbox"]),
          "--include-default-customizations=false",
          "--disable-telemetry",
          ...(p.agyStorage ? ["--process-per-session", "--gemini-dir", p.agyStorage.gemini,
            "--log-file", join(p.agyStorage.scratch, "acp.log")] : []),
        ];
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
  const expectedCodexId = p.vendorSessionId || protectedCodex?.threadId;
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
  if (process.platform === "win32" && p.collaborationProtection === "trusted" &&
      !launchEnv.HTTPS_PROXY && !launchEnv.HTTP_PROXY && !launchEnv.https_proxy && !launchEnv.http_proxy) {
    const configured = await windowsProxyForProvider(launchEnv);
    if (configured) launchEnv.HTTPS_PROXY = launchEnv.HTTP_PROXY = configured;
  }
  if (
    provider === "opencode" &&
    (launchEnv.HTTPS_PROXY || launchEnv.HTTP_PROXY || launchEnv.https_proxy || launchEnv.http_proxy)
  ) {
    // The ACP client calls OpenCode's own local server. Windows may insert
    // the user's proxy when constructing the guarded launch environment.
    const bypass = [launchEnv.no_proxy, launchEnv.NO_PROXY, "127.0.0.1", "localhost", "::1", "[::1]"]
      .flatMap((value) => (value ?? "").split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    launchEnv.no_proxy = launchEnv.NO_PROXY = [...new Set(bypass)].join(",");
  }
  let vendorSessionId = "",
    turnId = "",
    text = "",
    closed = false,
    active = false,
    cancelRequested = false,
    modelId = "";
  let acpPromptInFlight = false;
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
        fileProposals.clear();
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
          error: status === "failed" ? "助理回合失败。" : undefined,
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
      if (
        (method === "item/started" || method === "item/completed") &&
        params.item &&
        !["agentMessage", "userMessage", "reasoning"].includes(params.item.type)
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
  // A cold OpenCode initializes and then loads its catalogue in separate ACP calls.
  // Bound the whole handshake; a later model-selection check gets its own budget.
  const openCodeStartupMs = 90_000;
  let openingDeadline: number | undefined = performance.now() + openCodeStartupMs;
  const startupCall = (method: string, params: Dict) => {
    if (provider !== "opencode") return rpc.call(method, params);
    const timeout = openingDeadline === undefined
      ? openCodeStartupMs
      : Math.max(1, Math.ceil(openingDeadline - performance.now()));
    return rpc.call(method, params, timeout);
  };
  let pinAcpModel: (() => Promise<void>) | undefined;
  let confirmedReasoningEffort: string | undefined;
  let offeredModels: Dict[] = [],
    billingRoute = "unknown",
    loadSession = false;
  try {
    hooks.onStartupStage?.("initialize");
    const init = await startupCall(
      "initialize",
      codex
        ? { clientInfo, capabilities: {} }
        : { protocolVersion: 1, clientCapabilities: {}, clientInfo },
    ).catch((error) => {
      if (protectedCodex && error?.windowsAccessDenied)
        throw fail(
          "Codex 在 Windows 目录保护下初始化时因访问被拒绝而退出（系统错误 5）。可能无法访问所需的本地文件。目录保护仍有效，本回合未发送。",
          "ERR_LOCK_UNSUPPORTED",
        );
      throw error;
    });
    if (codex) {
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
      billingRoute = "native_chatgpt";
      const models = await catalog;
      offeredModels = (models.data || []).map((m: Dict) => ({
        id: m.model || m.id,
        label: m.displayName || m.model || m.id,
        isDefault: !!m.isDefault,
        ...reasoningLevels((m.supportedReasoningEfforts || []).map((v: Dict) => v.reasoningEffort), m.defaultReasoningEffort),
        source: "native",
      }));
      modelId =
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
        if (typeof start.reasoningEffort === "string") {
          if (p.reasoningEffort && start.reasoningEffort !== p.reasoningEffort)
            throw fail("Codex 回报的推理强度与选择不符。", "ERR_REASONING_UNAVAILABLE");
          confirmedReasoningEffort = start.reasoningEffort;
        }
      }
      loadSession = true;
    } else {
      if (init.protocolVersion !== 1)
        throw fail("不支持的 ACP 版本。", "ERR_PROVIDER_PROTOCOL");
      if (
        typeof init.agentInfo?.name === "string" &&
        !(provider === "opencode" ? /opencode/i : /antigravity/i).test(
          init.agentInfo.name,
        )
      )
        throw fail(
          "所选程序与预期的助理身份不符。",
          "ERR_BRANCH_IDENTITY_CHANGED",
        );
      loadSession = init.agentCapabilities?.loadSession === true;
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
          provider === "opencode" && process.platform === "win32" &&
          guarded.env?.HTTPS_PROXY && error?.rpcServerUnavailable
        ) {
          throw fail(
            "OpenCode 的本机服务在 Windows 代理隔离下不可达。",
            "ERR_PROVIDER_NETWORK",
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
      vendorSessionId = p.vendorSessionId || setup.sessionId;
      const m = modelOptions(setup);
      if (p.historyRuntime) verifyOpenCodeChoices(m.options.keys(), p.modelId);
      offeredModels = [...m.options]
        .filter(([id, label]) =>
          provider === "opencode"
            ? free.has(id)
            : /gemini/i.test(id + " " + label),
        )
        .map(([id, label]) => ({
          id,
          label,
          isDefault: m.current === id,
          verifiedFree: free.has(id),
          ...(free.has(id) ? { priceCheckedAt } : {}),
          ...(m.current === id ? acpLevels(setup) : {}),
          source: "native",
        }));
      modelId =
        p.modelId ||
        offeredModels.find((x) => x.isDefault)?.id ||
        offeredModels[0]?.id;
      if (provider === "opencode") billingRoute = "official_free_only";
      else billingRoute = "native_acp_gemini";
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
                cancelRequested || hooks.signal?.aborted) throw error;
            await delay(150, undefined, { signal: hooks.signal });
            await configureRoute(true);
          }
        };
        pinAcpModel = () => confirmRoute(true);
        await confirmRoute(m.current !== modelId);
      }
    }
    if (!diagnostic && !vendorSessionId)
      throw fail("助理缺少会话回执。", "ERR_PROVIDER_PROTOCOL");
    openingDeadline = undefined;
  } catch (e) {
    await rpc.close();
    await removeCodexScratch(protectedCodex);
    throw e;
  }
  if (!diagnostic) emit("provider.session", {
    vendorSessionId, modelId, processId:rpc.processId,
    ...(p.reasoningEffort ? { requestedReasoningEffort:p.reasoningEffort } : {}),
    ...(confirmedReasoningEffort ? { confirmedReasoningEffort } : {}),
  });
  const interrupt = async () => {
    cancelRequested = true;
    for (const stop of cancelPermissions) stop();
    if (!active || closed) return;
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
    interrupt,
    steer: codex
      ? async (prompt: string, attachments: FrozenAttachment[] = []) => {
          if (!active || !turnId || cancelRequested)
            throw fail("没有可引导的助理回合。", "ERR_STEER_UNAVAILABLE");
          const result = await rpc.call("turn/steer", {
            threadId: vendorSessionId,
            expectedTurnId: turnId,
            input: blocks(prompt, attachments, provider),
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
    send: async (prompt: string, attachments: FrozenAttachment[] = []) => {
      if (diagnostic || active || closed || hooks.signal?.aborted)
        throw fail("该段无法投递新回合。", "ERR_SEGMENT_UNAVAILABLE");
      const content = blocks(prompt, attachments, provider);
      active = true;
      toolStarts.clear();
      fileProposals.clear();
      text = "";
      turnId = "";
      cancelRequested = false;
      try {
        if (provider === "opencode") {
          try {
            await pinAcpModel?.();
          } catch (e: any) {
            throw fail(e.message, e.code || "ERR_MODEL_UNAVAILABLE");
          }
          requireFree(modelId, await officialFreeModels());
          dispatchPriceCheckedAt = new Date().toISOString();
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
            ...(p.reasoningEffort ? { effort:p.reasoningEffort } : {}),
          });
          turnId = started.turn?.id || turnId;
          if (!turnId)
            throw fail("未收到回合标识。", "ERR_PROVIDER_PROTOCOL", "unknown");
          if (cancelRequested) await interrupt();
          return await end;
        }
        acpPromptInFlight = true;
        const end = await rpc.call(
          "session/prompt",
          { sessionId: vendorSessionId, prompt: content },
          0,
        );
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
