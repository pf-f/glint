import {
  mkdir,
  readFile,
  writeFile,
  rename,
  realpath,
  stat,
  mkdtemp,
  rm,
  rmdir,
} from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { createProfiles, environments, inspectEnv } from "../profiles/index.ts";
import { executionEnvironmentDigest } from "../profiles/activation.ts";
import { environmentInspector } from "../profiles/cache.ts";
import { executableInvocation } from "./windows.ts";
import { groupPersistedCodexThread, inspectNative, readCodexSection } from "./native-access.ts";
import type { GroupMode, NativeGroup } from "./native-groups.ts";
import { CodexGroupingQueue } from "./native-group-queue.ts";
import { session } from "./session.ts";
import { nativeError } from "./rpc.ts";
import { antigravityQuota, cachedQuota } from "./quota.ts";
import type { QuotaSnapshot } from "../../../protocol/src/rpc-methods.ts";
import { officialFreeModels } from "./free.ts";
import {
  codexEnvironment,
  legacyCodexIdentity,
} from "./state.ts";
import {
  providers,
  names,
  checkProvider,
  findBinary,
  refreshDiscovery,
  executable,
  exec,
  fail,
  type Provider,
  type Dict,
  type Hooks,
} from "./common.ts";
import { guardCommand } from "./guard.ts";
import { validateCollaborationLaunch } from "./collaboration-policy.ts";
import { createCollaborationProbe } from "./collaboration-probe.ts";

async function removeBusyCatalogDirectory(cwd: string) {
  // A detached agy helper may keep its cwd open after `agy models` exits.
  // Only remove an empty directory on delayed attempts.
  for (const ms of [1000, 2000, 4000, 8000, 16000, 32000]) {
    await delay(ms, undefined, { ref: false });
    try {
      await rmdir(cwd);
      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return;
      if (code !== "EBUSY") break;
    }
  }
  console.warn("Glint could not remove an Antigravity catalog directory.");
}

async function antigravityCatalog(path: string, cwd: string) {
  const env = { ...process.env };
  for (const key of ["GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"])
    delete env[key];
  const call = executableInvocation(path, ["models"], env);
  // A cold CLI may briefly report a missing login or time out fetching models.
  // Only retry this read-only query. A task is never resent here.
  async function list(retry: boolean): Promise<string> {
    try {
      return (await exec(call.binary, call.args, { cwd, env: call.env, timeout: 40000, maxBuffer: 1024 * 1024 })).stdout;
    } catch (error) {
      const { stderr, killed } = error as Dict;
      const problem = nativeError(killed ? "timeout" : String(stderr || "").replace(/Fetching available models\.*/gi, ""));
      if (retry && (problem.code === "ERR_PROVIDER_AUTH_REQUIRED" || problem.code === "ERR_PROVIDER_NETWORK")) {
        await delay(450);
        return list(false);
      }
      throw fail(problem.message, problem.code);
    }
  }
  const stdout = await list(true);
  const offeredModels: Dict[] = stdout.split(/\r?\n/).flatMap(line => {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)\t(.+)$/.exec(line.trim());
    return match ? [{id:match[1], label:match[2], source:"native", isDefault:false}] : [];
  });
  if (!offeredModels.length) throw fail("Antigravity did not return any available models.", "ERR_MODEL_UNAVAILABLE");
  const usage = executableInvocation(path, ["usage", "--json"], env);
  const quota = await exec(usage.binary, usage.args, { cwd, env: usage.env, timeout: 12000, maxBuffer: 1024 * 1024 })
    .then(({ stdout }) => antigravityQuota(JSON.parse(stdout)))
    .catch(() => undefined);
  return { offeredModels, authState: "ready", quota,
    billingRoute: "native_acp_gemini", close: async () => {} };
}

export { guardCommand };
export function createAdapters({ dataDir, groupMode, onGroupingChanged, onCatalogChanged }: {
  dataDir: string;
  groupMode?: () => GroupMode;
  onGroupingChanged?: (taskId: string) => void;
  onCatalogChanged?: (providerId: Provider) => void;
}) {
  const profiles = createProfiles(dataDir);
  const inspected = environmentInspector(dataDir, inspectEnv);
  const settingsDir = join(dataDir, "provider-settings");
  const grouping = new CodexGroupingQueue(join(settingsDir, "codex-grouping-jobs"), async job => {
    const found = await binary("codex");
    if (!found) throw fail("执行机未安装 Codex。", "ERR_PROVIDER_NOT_INSTALLED");
    await groupPersistedCodexThread(found.path, job.threadId, job.cwd, job.group, dataDir, job.scope);
  }, onGroupingChanged);
  type AuthState = { authState: string; authCheckedAt: string; billingRoute?: string } & Partial<QuotaSnapshot>;
  const state = new Map<Provider, AuthState>();
  type Catalog = {
    schema: number;
    at: number;
    models: Dict[];
    fingerprint: string;
    path: string;
  };
  const listings = new Map<Provider, Catalog>();
  const summaries = new Map<Provider, Dict>();
  type ModelRead = { models: Dict[]; refreshed: boolean };
  const pendingModels = new Map<Provider, Promise<ModelRead>>();
  const pendingSummaries = new Map<Provider, Promise<Dict>>();
  const errors = new Map<Provider, string>();
  const ttl = 60_000;
  const cacheDir = join(dataDir, "provider-catalog");
  const generations = new Map<Provider, number>();
  async function fingerprint(path: string, id: Provider) {
    const info = await stat(path);
    const signature: unknown[] = [await realpath(path), info.size, info.mtimeMs];
    // Old cached account checks belonged to Glint's retired private profile.
    if (id === "codex") signature.push("personal", await codexEnvironment(), "turn-options-v1");
    if (id === "antigravity") signature.push("native-catalog-all-models");
    return JSON.stringify(signature);
  }
  async function cached(id: Provider) {
    const existing = listings.get(id);
    if (
      existing &&
      existing.fingerprint !==
        (await fingerprint(existing.path, id).catch(() => null))
    ) {
      listings.delete(id);
      summaries.delete(id);
      state.delete(id);
    }
    if (!listings.has(id)) {
      try {
        const row = JSON.parse(
          await readFile(join(cacheDir, id + ".json"), "utf8"),
        );
        const configured = await readFile(
          join(settingsDir, id + ".txt"),
          "utf8",
        ).catch(() => null);
        if (
          [1, 2].includes(row.schema) &&
          row.id === id &&
          row.path &&
          (!configured || configured === row.path) &&
          row.fingerprint === (await fingerprint(row.path, id)) &&
          Number.isFinite(row.at) &&
          Array.isArray(row.models) &&
          row.models.every(
            (m: Dict) =>
              typeof m.id === "string" &&
              (id !== "opencode" || m.verifiedFree === true),
          )
        ) {
          listings.set(id, {
            schema: row.schema,
            at: row.at,
            fingerprint: row.fingerprint,
            models: row.models,
            path: row.path,
          });
          if (row.summary && !summaries.has(id)) {
            const { quotaWindows, quotaCheckedAt, remainingQuota, ...discovery } = row.summary;
            summaries.set(id, discovery);
          }
          if (!state.has(id) && ["ready", "needs_login"].includes(row.summary?.authState) &&
              Number.isFinite(Date.parse(row.summary.authCheckedAt))) {
            const { authState, authCheckedAt, billingRoute } = row.summary;
            state.set(id, { authState, authCheckedAt, billingRoute,
              ...(id === "opencode" ? {} : cachedQuota(row.summary)),
            });
          }
        }
      } catch {}
    }
    return listings.get(id);
  }
  function status(id: Provider, row: Catalog | undefined) {
    const errorCode = errors.get(id);
    return {
      status: pendingModels.has(id)
        ? "checking"
        : errorCode
          ? "error"
          : !row
            ? "unknown"
            : Date.now() - row.at >= ttl
              ? "stale"
              : row.models.length
                ? "ready"
                : "empty",
      checkedAt: row ? new Date(row.at).toISOString() : null,
      expiresAt: row ? new Date(row.at + ttl).toISOString() : null,
      ...(errorCode ? { errorCode } : {}),
    };
  }
  async function binary(p: Provider) {
    const custom = await readFile(join(settingsDir, p + ".txt"), "utf8").catch(
      () => null,
    );
    return findBinary(p === "antigravity" ? "agy" : p, custom);
  }
  const probeCollaboration = createCollaborationProbe(dataDir, binary);
  async function inspectSummary(p: Provider) {
    const b = await binary(p);
    const catalog = await cached(p);
    const prior = summaries.get(p);
    const priorAuth = catalog?.path === b?.path && prior?.authCheckedAt
      ? { authCheckedAt: prior.authCheckedAt, authState: prior.authState, billingRoute: prior.billingRoute }
      : {};
    let version: string | null = null;
    if (b)
      try {
        const call = executableInvocation(b.path, ["--version"], process.env);
        const v = await exec(call.binary, call.args, {
          env: call.env,
          timeout: 5000,
          maxBuffer: 65536,
        });
        version =
          (v.stdout + " " + v.stderr).match(
            /(?:^|[^\w])v?(\d+\.\d+\.\d+(?:-[\w.]+)?)/i,
          )?.[1] || null;
      } catch {}
    const binaryCheckedAt = new Date().toISOString();
    return {
      id: p,
      displayName: names[p],
      installed: !!b,
      binaryPath: b?.path ?? null,
      detectedSource: b?.source ?? null,
      version,
      authState: "unknown",
      billingRoute: p === "opencode" ? "official_free_only" : "unknown",
      checkedAt: binaryCheckedAt,
      binaryCheckedAt,
      ...(b && !version ? { scanIssue: "version_unavailable" } : {}),
      ...(b ? priorAuth : {}),
      capabilities: {
        steer: p === "codex",
        interrupt: true,
        approval: true,
        permissionModes: ["read_only", "workspace_auto", "full_access"],
        hardLock: "host_probe_required",
        installDeleteProtection: "native_approval",
      },
    };
  }
  function summary(p: Provider, force = false): Promise<Dict> {
    const old = summaries.get(p);
    if (!force && old && Date.now() - Date.parse(old.binaryCheckedAt) < ttl)
      return Promise.resolve(old);
    const pending = pendingSummaries.get(p);
    if (pending) return pending;
    const generation = generations.get(p);
    const work = inspectSummary(p)
      .catch((error: Error) => {
        const checkedAt = new Date().toISOString();
        return {
          id: p, displayName: names[p], installed: null, authState: "unknown",
          checkedAt, binaryCheckedAt: checkedAt,
          scanIssue: "discovery_failed", scanMessage: error.message,
        };
      })
      .then((row) => {
        if (generation === generations.get(p)) summaries.set(p, row);
        return row;
      })
      .finally(() => {
        if (pendingSummaries.get(p) === work) pendingSummaries.delete(p);
      });
    pendingSummaries.set(p, work);
    return work;
  }
  async function persistCatalog(id: Provider, row: Catalog, generation: number | undefined) {
    const discovered = await summary(id);
    const auth = state.get(id);
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const temp = join(cacheDir, randomUUID() + ".tmp");
    try {
      await writeFile(temp, JSON.stringify({ id, ...row, summary: { ...discovered, ...auth } }),
        { flag: "wx", mode: 0o600 });
      if (generation === generations.get(id) && listings.get(id) === row && state.get(id) === auth)
        await rename(temp, join(cacheDir, id + ".json"));
    } finally {
      await rm(temp, { force: true });
    }
  }
  async function inspectModels(
    id: Provider,
    force: boolean,
    generation: number | undefined,
  ) {
    const b = await binary(id);
    if (!b)
      throw fail(
        "未找到 " + names[id] + "，可手动设置可执行文件。",
        "ERR_PROVIDER_NOT_INSTALLED",
      );
    const previous = await cached(id);
    const signature = await fingerprint(b.path, id);
    if (previous && previous.fingerprint !== signature) listings.delete(id);
    if (
      previous?.fingerprint === signature &&
      previous.schema === 2 &&
      !force &&
      !errors.has(id) &&
      Date.now() - previous.at < ttl
    )
      return { models: previous.models, refreshed: false };
    const cwd = await mkdtemp(join(tmpdir(), "glint-provider-doctor-"));
    try {
      // The official catalog command does not create an Antigravity conversation.
      // OpenCode's ACP capability negotiation uses a disposable catalog-only store.
      const s = id === "antigravity"
        ? await antigravityCatalog(b.path, cwd)
        : await session(id === "opencode" ? cwd : dataDir,
            { providerId:id, cwd:await realpath(cwd), binaryPath:b.path, checkQuota: !!onCatalogChanged }, {}, true);
      try {
        const list = s.offeredModels;
        if (generation !== generations.get(id))
          throw fail("助理路径已改变，请重新诊断。", "ERR_LAUNCH_CHANGED");
        const row = {
          schema: 2,
          at: Date.now(),
          models: list,
          fingerprint: signature,
          path: b.path,
        };
        listings.set(id, row);
        errors.delete(id);
        const discoveredAuth = "authState" in s ? String(s.authState) : "ready";
        if (discoveredAuth === "ready" || !state.has(id)) {
          state.set(id, {
            authState: discoveredAuth,
            authCheckedAt: new Date(row.at).toISOString(),
            billingRoute: s.billingRoute,
            ...s.quota,
          });
        }
        await persistCatalog(id, row, generation);
        return { models: list, refreshed: true };
      } finally {
        await s.close();
      }
    } catch (e) {
      const err = e as Dict;
      if (generation === generations.get(id) && err.code === "ERR_PROVIDER_AUTH_REQUIRED") {
        state.set(id, { authState: "needs_login", authCheckedAt: new Date().toISOString() });
        if (previous && listings.get(id) === previous)
          await persistCatalog(id, previous, generation).catch(() => {});
      }
      throw e;
    } finally {
      try {
        await rm(cwd, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 8 : 0 });
      } catch (error) {
        const { code, syscall, path } = error as NodeJS.ErrnoException;
        if (process.platform !== "win32" || id !== "antigravity" ||
            code !== "EBUSY" || syscall !== "rmdir" || path !== cwd) throw error;
        // Preserve both successful discovery and the original provider error.
        void removeBusyCatalogDirectory(cwd);
      }
    }
  }
  async function models(id: Provider, force = false): Promise<Dict[]> {
    const generation = generations.get(id);
    const pending = pendingModels.get(id);
    if (pending) {
      const result = await pending;
      if (generation !== generations.get(id))
        throw fail("助理路径已改变，请重新诊断。", "ERR_LAUNCH_CHANGED");
      // A concurrent display request may finish from cache. It cannot
      // satisfy a manual refresh. Concurrent refreshes still share one probe.
      if (force && !result.refreshed) return models(id, true);
      return result.models;
    }
    let notify = false;
    const work = inspectModels(id, force, generation)
      .then(result => {
        notify = result.refreshed;
        return result;
      })
      .catch((e) => {
        if (generation === generations.get(id)) {
          const code = e.code || "ERR_PROVIDER_DIAGNOSIS";
          notify = errors.get(id) !== code;
          errors.set(id, code);
        }
        throw e;
      })
      .finally(() => {
        if (pendingModels.get(id) === work) {
          pendingModels.delete(id);
          // The UI reads the catalogue on this event. Notify only after
          // its final state replaces "checking", including on failure.
          if (notify) onCatalogChanged?.(id);
        }
      });
    pendingModels.set(id, work);
    return (await work).models;
  }
  async function resolveLaunch(params: Dict) {
    const id = checkProvider(params.providerId);
    await validateCollaborationLaunch(params);
    if (
      typeof params.cwd !== "string" ||
      !isAbsolute(params.cwd) ||
      !(await stat(params.cwd)).isDirectory()
    )
      throw fail("任务需要执行机上的绝对目录。", "ERR_WORKSPACE_INVALID");
    const cwd = await realpath(params.cwd),
      bin = await binary(id);
    if (!bin)
      throw fail("未找到 " + names[id] + "。", "ERR_PROVIDER_NOT_INSTALLED");
    if (id === "opencode" && !params.modelId)
      throw fail("请选择明确的官方零价模型。", "ERR_FREE_MODEL_UNCONFIRMED");
    const legacyId = legacyCodexIdentity(params);
    const historical = await cached(id);
    if (
      !legacyId &&
      params.noProbe &&
      (!historical ||
        historical.fingerprint !== (await fingerprint(bin.path, id)) ||
        errors.has(id))
    )
      throw fail(
        "请先单独刷新接手助理的模型列表，再预览交接。",
        "ERR_MODEL_DIAGNOSIS_REQUIRED",
      );
    // The actual native session always confirms its offered model and route.
    // A confirmed launch can use its previous catalogue without a second
    // diagnostic session just because the UI display cache expired.
    const reuse =
      params.frozenLaunch &&
      historical &&
      !errors.has(id) &&
      historical.fingerprint === (await fingerprint(bin.path, id));
    const list = legacyId
      ? [{ id: params.modelId }]
      : params.noProbe || reuse
        ? historical!.models
        : await models(id);
    const modelId =
      params.modelId || list.find((m) => m.isDefault)?.id || list[0]?.id;
    if (!modelId || !list.some((m) => m.id === modelId))
      throw fail("指定模型或计费路线当前不可用。", "ERR_MODEL_UNAVAILABLE");
    const requestedEffort = params.reasoningEffort || undefined;
    const levels = list.find(m => m.id === modelId)?.reasoningEfforts;
    if (requestedEffort && (typeof requestedEffort !== "string" ||
        (Array.isArray(levels) && !levels.includes(requestedEffort))))
      throw fail("此模型没有所选的推理强度，请刷新目录并重新选择。", "ERR_REASONING_UNAVAILABLE");
    const profileId = params.profileId || "general",
      d = await profiles.detail(profileId);
    const permissionMode = params.permissionMode || "workspace_auto";
    if (
      !["read_only", "workspace_auto", "full_access"].includes(permissionMode)
    )
      throw fail("无效的权限模式。", "ERR_PERMISSION_UNSUPPORTED");
    const protectedPaths = params.protectedPaths ?? [];
    if (
      !Array.isArray(protectedPaths) ||
      protectedPaths.some((p) => typeof p !== "string")
    )
      throw fail("保护目录配置无效。", "ERR_LOCK_UNSUPPORTED");
    if (params.parallelIsolation && params.permissionMode==="full_access")
      throw fail("此成员需要已验证的隔离执行环境。","ERR_PARALLEL_ISOLATION_UNSUPPORTED");
    if (protectedPaths.length)
      await guardCommand(cwd, protectedPaths, bin.path, []);
    const env = params.envKey
      ? await inspectEnv({
          envKey: params.envKey,
          parallelIsolation: params.parallelIsolation === true,
          cwd,
          permissionMode,
          protectedPaths,
        })
      : undefined;
    if (env && !env.valid)
      throw fail("选定环境未通过检查。", "ERR_ENV_UNAVAILABLE");
    const environmentInstructions = env
      ? [
          "运行脚本请使用所选解释器。",
          env.pythonExecutable && "Python: " + env.pythonExecutable,
          env.rExecutable && "Rscript: " + env.rExecutable,
        ]
          .filter(Boolean)
          .join("\n")
      : "";
    const mcpServers = d.manifest.mcpServers.filter((v: Dict) => v.enabled);
    if (mcpServers.some((v: Dict) => !v.available))
      throw fail(
        "场景选定的 MCP 命令不可用，请在执行机调整配置。",
        "ERR_MCP_UNAVAILABLE",
      );
    if (
      mcpServers.length &&
      (permissionMode === "read_only" || protectedPaths.length || params.parallelIsolation)
    )
      throw fail(
        "此段要求文件系统保护；外部 MCP 的执行边界未获验证，请关闭场景工具或使用隔离的任务目录。",
        "ERR_LOCK_UNSUPPORTED",
      );
    const profileInstructions = [
      d.instructionsMarkdown,
      ...d.skillFiles.map((f) => "技能 " + f.title + "\n" + f.content),
      ...mcpServers.map(
        (s: Dict) =>
          "本段 MCP 工具：" +
          JSON.stringify(
            s.transport === "http"
              ? { name: s.name, url: s.url }
              : { name: s.name, command: s.command, args: s.args },
          ),
      ),
    ]
      .filter(Boolean)
      .join("\n\n");
    const profileFingerprint = createHash("sha256")
      .update(JSON.stringify([d.manifest, profileInstructions]))
      .digest("hex")
      .slice(0, 12);
    const binStat = await stat(bin.path);
    const billingRoute =
      id === "opencode"
        ? "official_free_only"
        : id === "codex"
          ? "native_chatgpt"
          : "native_acp_gemini";
    return {
      providerId: id,
      binaryPath: bin.path,
      ...(id === "opencode" && process.platform === "darwin" && !protectedPaths.length &&
        !params.parallelIsolation && permissionMode !== "read_only" &&
        (!params.frozenLaunch || params.frozenLaunch.openCodeHistory === "personal")
        ? {openCodeHistory:"personal"} : {}),
      ...(legacyId ? { nativeStorageRoute: "legacy_codex" } : {}),
      version:
        (await realpath(bin.path)) + ":" + binStat.size + ":" + binStat.mtimeMs,
      upstream: billingRoute,
      protectInstallDelete: params.protectInstallDelete !== false,
      cwd,
      modelId,
      ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
      profileId,
      profileVersion: d.manifest.version + "+" + profileFingerprint,
      profileInstructions,
      executionProfileDigest: createHash("sha256").update(JSON.stringify([profileInstructions,mcpServers,d.manifest.environment])).digest("hex"),
      ...(params.parallelIsolation ? {parallelIsolation:true,parallelSourceRoot:params.parallelSourceRoot} : {}),
      ...(params.collaborationProtection ? {
        collaborationProtection: params.collaborationProtection,
        parallelSourceRoot: params.parallelSourceRoot,
      } : {}),
      mcpServers,
      capabilities: {
        steer: id === "codex",
        skillDelivery: "first_message",
        mcpServers: mcpServers.map((s: Dict) => s.name),
      },
      permissionMode,
      protectedPaths,
      envKey: env?.key,
      environmentInstructions,
      executionEnv: env,
      environmentDigest: env ? await executionEnvironmentDigest(env) : undefined,
      pythonExecutable: env?.pythonExecutable,
      rExecutable: env?.rExecutable,
      envPath: env?.prefix,
      billingRoute,
    };
  }
  async function open(params: Dict, hooks: Hooks = {}) {
    const launch = await resolveLaunch(params);
    const frozen = params.frozenLaunch ?? params;
    for (const key of [
      "providerId",
      "modelId",
      "reasoningEffort",
      "binaryPath",
      "nativeStorageRoute",
      "openCodeHistory",
      "version",
      "profileId",
      "profileVersion",
      "environmentDigest",
      "permissionMode",
      "environmentInstructions",
      "pythonExecutable",
      "rExecutable",
      "envKey",
      "billingRoute",
      "upstream",
      "protectedPaths",
      "protectInstallDelete",
      "collaborationProtection",
      "parallelIsolation",
      "parallelSourceRoot",
    ] as const) {
      if (
        frozen[key] !== undefined &&
        JSON.stringify(frozen[key]) !== JSON.stringify(launch[key])
      )
        throw fail("助理或场景配置已变化，请重新预览。", "ERR_LAUNCH_CHANGED");
    }
    const nativeGroup: NativeGroup | undefined = launch.providerId === "codex" && groupMode && params.taskId && params.nativeWorkspace && !params.vendorSessionId && !params.capabilityProbe
      ? { ...params.nativeWorkspace, mode: params.nativeWorkspace.isScratch ? "glint" : groupMode() } : undefined;
    const generation = generations.get(launch.providerId);
    async function rememberAuth(authState: "ready" | "needs_login", billingRoute?: string, quota?: QuotaSnapshot) {
      const id = launch.providerId;
      if (generation !== generations.get(id)) return;
      const row = await cached(id);
      if (generation !== generations.get(id)) return;
      state.set(id, {
        ...(authState === "ready" ? state.get(id) : undefined),
        ...(quota && quota.quotaCheckedAt > (state.get(id)?.quotaCheckedAt ?? "") ? quota : {}),
        authState,
        authCheckedAt: new Date().toISOString(),
        billingRoute,
      });
      if (row) await persistCatalog(id, row, generation).catch(() => {});
      onCatalogChanged?.(id);
    }
    const s = await session(dataDir, { ...params, ...launch, nativeGroup }, hooks).catch(async error => {
      if (error?.code === "ERR_PROVIDER_AUTH_REQUIRED") await rememberAuth("needs_login");
      throw error;
    });
    if (nativeGroup && s.vendorSessionId && s.groupingScope) {
      grouping.remember({
        taskId: params.taskId, threadId: s.vendorSessionId,
        cwd: params.cwd, scope: s.groupingScope, group: nativeGroup,
      });
    }
    return {
      vendorSessionId: s.vendorSessionId,
      modelId: s.modelId,
      loadSession: s.loadSession,
      verifiedIdle: s.verifiedIdle,
      send: async (...a: Parameters<typeof s.send>) => {
        const r = await s.send(...a).finally(() => { if (nativeGroup) grouping.ready(s.vendorSessionId); });
        if (r.status === "completed") void rememberAuth("ready", s.billingRoute, s.quota).catch(() => {});
        return r;
      },
      steer: s.steer,
      interrupt: s.interrupt,
      close: async () => {
        try { await s.close(); }
        finally { if (nativeGroup) grouping.ready(s.vendorSessionId); }
      },
    };
  }
  async function call(method: string, p: Dict = {}) {
    if (method.startsWith("profile.")) return profiles.call(method, p);
    if (method === "env.scan")
      return { environments: await environments(p.cwd) };
    if (method === "env.inspect") return inspected(p);
    if (method === "provider.loginEnvironment") {
      const id = checkProvider(p.providerId);
      const b = await binary(id);
      if (!b)
        throw fail("执行机未安装所选助理。", "ERR_PROVIDER_NOT_INSTALLED");
      return {
        env: id === "codex" ? await codexEnvironment() : {},
        binaryPath: b.path,
        args:
          id === "codex"
            ? ["login"]
            : id === "opencode"
              ? ["auth", "login"]
              : [],
      };
    }
    if (method === "provider.list") {
      const ids = p.providerId ? [checkProvider(p.providerId)] : providers;
      if (p.forceRefresh) refreshDiscovery();
      return {
        providers: await Promise.all(
          ids.map(async (id) => {
            if (!p.cachedOnly) {
              const discovered = await summary(id, !!p.forceRefresh);
              return discovered.installed ? { ...discovered, ...state.get(id) } : discovered;
            }
            const row = await cached(id);
            return {
              id,
              displayName: names[id],
              installed: null,
              authState: "unknown",
              billingRoute:
                id === "opencode" ? "official_free_only" : "unknown",
              ...summaries.get(id),
              ...state.get(id),
              ...status(id, row),
            };
          }),
        ),
      };
    }
    if (method === "provider.listModels") {
      const id = checkProvider(p.providerId);
      // A display request may use a fingerprint-matched previous catalogue.
      // All launch, diagnostic and pricing checks keep their normal gates.
      if (p.preferCached && !p.forceRefresh && !p.cachedOnly && !p.checkTaskSession) {
        const existing = await cached(id);
        if (existing?.models.length && state.get(id)?.authState !== "needs_login") {
          if (Date.now() - existing.at >= ttl && !errors.has(id))
            void models(id).catch(() => {});
          return { models: existing.models, ...status(id, existing) };
        }
      }
      if (!p.cachedOnly) await models(id, !!p.forceRefresh);
      const row = await cached(id);
      return {
        models: row?.models ?? [],
        ...status(id, row),
      };
    }
    if (
      method === "provider.setBinaryPath" ||
      method === "provider.setBinary"
    ) {
      const id = checkProvider(p.providerId),
        path = p.customPath ?? p.binaryPath;
      if (
        path != null &&
        !(typeof path === "string" && (await executable(path)))
      )
        throw fail(
          "请指定该执行机上的可执行文件绝对路径。",
          "ERR_BINARY_INVALID",
        );
      await mkdir(settingsDir, { recursive: true, mode: 0o700 });
      const target = join(settingsDir, id + ".txt");
      if (!path) await rm(target, { force: true });
      else {
        const t = join(settingsDir, randomUUID() + ".tmp");
        await writeFile(t, path, { mode: 0o600, flag: "wx" });
        await rename(t, target);
      }
      generations.set(id, (generations.get(id) ?? 0) + 1);
      pendingSummaries.delete(id);
      pendingModels.delete(id);
      listings.delete(id);
      summaries.delete(id);
      errors.delete(id);
      state.delete(id);
      await rm(join(cacheDir, id + ".json"), { force: true });
      return { diagnostic: await summary(id) };
    }
    throw fail("未知助理方法。", "ERR_METHOD_NOT_FOUND");
  }
  return {
    call,
    async warmCatalogs() {
      await Promise.all(providers.map(cached));
      await Promise.all(providers.map(async (id, index) => {
        await delay(index * 1200 + 200, undefined, { ref: false });
        await models(id).catch(() => {});
      }));
    },
    startGrouping: () => grouping.start(),
    stopGrouping: () => grouping.stop(),
    groupingStatus: (taskId: string) => grouping.status(taskId),
    retryGrouping: (taskId: string) => grouping.retry(taskId),
    async codexSection(threadId: string, cwd: string) {
      const found = await binary("codex");
      if (!found) throw fail("执行机未安装 Codex。", "ERR_PROVIDER_NOT_INSTALLED");
      const section = await readCodexSection(found.path, threadId, cwd);
      return { section, grouping: section ? null : grouping.threadStatus(threadId) };
    },
    probeCollaboration,
    async inspectNativeSession(provider: Provider, id: string, cwd: string, after?: string | null) {
      const found = await binary(provider);
      if (!found) throw fail("执行机未安装该助理。", "ERR_PROVIDER_NOT_INSTALLED");
      return { ...await inspectNative(provider, found.path, id, cwd, after), binary: found.path };
    },
    open,
    resolveLaunch,
    beginHandoffPriceCheck(launch: Dict) {
      if (launch.providerId === "opencode" && launch.billingRoute === "official_free_only") {
        // The launch gate only joins a still-running request. An earlier
        // settled response, including a failure, never authorizes a launch.
        void officialFreeModels().catch(() => {});
      }
    },
    async run(p: Dict, h: Hooks = {}) {
      const s = await open(p, h);
      try {
        return await s.send(p.prompt ?? "", p.attachments ?? []);
      } finally {
        await s.close();
      }
    },
  };
}
