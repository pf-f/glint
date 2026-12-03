import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { release } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkProvider, exec, fail, type Dict, type Hooks, type Provider } from "./common.ts";
import { officialFreeModels, requireFree } from "./free.ts";
import { assertParallelIsolation } from "./parallel-isolation.ts";
import { session } from "./session.ts";

export type ProbeInput = {
  cwd: string;
  providerId: string;
  protection: "strict" | "trusted";
  mode: "review" | "write";
  modelId?: string;
  taskSample?: { permissionMode: "read_only" | "workspace_auto" | "full_access"; locked: boolean };
  forceRefresh?: boolean;
};
type State = "ready" | "blocked" | "manual" | "unknown";
type Receipt = {
  providerId: string; mode: ProbeInput["mode"]; protection: ProbeInput["protection"];
  state: State; stage: string; checkedAt: string | null; reason?: string; errorCode?: string;
  modelId?: string;
  modelDispatches: 0;
};

async function networkIdentity() {
  const hash = createHash("sha256");
  for (const key of ["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY","http_proxy","https_proxy","all_proxy","no_proxy"])
    hash.update(JSON.stringify([key, process.env[key] ?? null]));
  if (process.platform === "win32") {
    const reg = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    // Fingerprint settings without storing or returning proxy addresses.
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const values = await Promise.all(["ProxyEnable", "ProxyServer", "AutoConfigURL"].map(name =>
      exec(reg, ["query", key, "/v", name], { timeout: 3000, windowsHide: true })
        .then(result => result.stdout).catch(() => "")));
    hash.update(JSON.stringify(values));
  }
  return hash.digest("hex");
}

export function createCollaborationProbe(
  dataDir: string,
  binary: (id: Provider) => Promise<{ path: string } | null | undefined>,
  openSession: (dataDir: string, params: Dict, hooks: Hooks) =>
    Promise<{ vendorSessionId?: string | null; close(): Promise<void> }> = session,
  checkIsolation = assertParallelIsolation,
) {
  const cache = new Map<string, { expires: number; receipt: Receipt }>();
  const pending = new Map<string, Promise<Receipt>>();
  const ttl = 120_000;
  return async function probe(input: ProbeInput): Promise<Receipt> {
    const providerId = checkProvider(input.providerId);
    if (typeof input.cwd !== "string" || !isAbsolute(input.cwd) || !["review", "write"].includes(input.mode) ||
        !["strict", "trusted"].includes(input.protection))
      throw fail("请选择工作目录、协作方式和保护方式。", "ERR_INVALID");
    const base = { providerId, mode: input.mode, protection: input.protection, modelDispatches: 0 as const };
    const unknown: Receipt = { ...base, state: "unknown", stage: "unverified", checkedAt: null };
    const receipt = (state: State, stage: string, reason?: string, errorCode?: string): Receipt =>
      ({ ...base, state, stage, reason, errorCode, checkedAt: new Date().toISOString() });
    if (!input.taskSample && providerId === "antigravity" && input.protection === "trusted" && input.mode === "review")
      return receipt("blocked", "permission", "Antigravity ACP 的普通评审工具限制尚未验证，请选择严格评审。", "ERR_PERMISSION_UNSUPPORTED");
    if (providerId === "antigravity")
      return receipt("manual", "manual", "Antigravity 由用户在助理回合中发起验证。");
    if (!input.forceRefresh && !cache.size) return unknown;
    const bin = await binary(providerId);
    if (!bin) return receipt("blocked", "binary", "执行机上未找到该官方命令行工具。", "ERR_PROVIDER_NOT_INSTALLED");
    const cwd = await realpath(input.cwd);
    const [volume, program, binaryPath, network] = await Promise.all([
      stat(cwd, {bigint:true}), stat(bin.path, {bigint:true}), realpath(bin.path), networkIdentity(),
    ]);
    if (!volume.isDirectory()) throw fail("协作探测需要目录。", "ERR_WORKSPACE_INVALID");
    const key = JSON.stringify([providerId, input.mode, input.protection, input.modelId ?? null, input.taskSample ?? null,
      release(), String(volume.dev), binaryPath, String(program.size), String(program.mtimeNs), network]);
    const previous = cache.get(key);
    if (!input.forceRefresh) return previous && Date.now() < previous.expires ? previous.receipt : unknown;
    const underway = pending.get(key);
    if (underway) return underway;
    async function run(): Promise<Receipt> {
      let stage = "directory";
      // This is also the volume where Glint materializes parallel member copies.
      await mkdir(dataDir, {recursive:true,mode:0o700});
      const parent = await realpath(dirname(dataDir));
      if ((await stat(parent, {bigint:true})).dev !== volume.dev)
        return receipt("unknown", stage, "目标卷与独立探测目录不同，请在成员副本所在卷复验。");
      const fixture = await mkdtemp(join(parent, ".glint-collaboration-probe-"));
      try {
        // Production member directories share a parent with other members only.
        // Strict guards hide the siblings, so provider state must live outside it.
        const member = join(fixture,"members","member");
        const source = join(fixture,"source");
        await Promise.all([mkdir(member,{recursive:true}), mkdir(source)]);
        const protectedPaths: string[] = [];
        if (input.taskSample?.locked) {
          const locked = join(member, "locked");
          await mkdir(locked);
          protectedPaths.push(locked);
        }
        if (!input.taskSample && input.protection === "strict") {
          stage = "isolation";
          await checkIsolation(member);
        }
        let modelId = input.modelId;
        if (providerId === "opencode") {
          stage = "pricing";
          const free = await officialFreeModels();
          modelId ??= free.has("opencode/big-pickle") ? "opencode/big-pickle" : [...free].sort()[0];
          requireFree(modelId, free);
        }
        stage = "initialize";
        const handle = await openSession(providerId === "codex" ? dataDir : join(fixture, "runtime"), {
          cwd: member, providerId, modelId, binaryPath,
          permissionMode: input.taskSample?.permissionMode ?? (input.mode === "review" ? "read_only" : "workspace_auto"),
          ...(input.taskSample ? {} : { collaborationProtection: input.protection, parallelIsolation: input.protection === "strict", parallelSourceRoot: source }),
          protectedPaths, capabilityProbe: true,
        }, { onStartupStage: next => { stage = next; } });
        try {
          if (!handle.vendorSessionId)
            return receipt("unknown", "session", "助理未返回空会话标识。", "ERR_PROVIDER_PROTOCOL");
          return { ...receipt("ready", "session", "助理已建立空会话，真实模型回合仍需单独验收。"),
            ...(modelId ? { modelId } : {}) };
        } finally { await handle.close(); }
      } catch (e) {
        const error = e as Dict;
        const code = /^ERR_[A-Z0-9_]+$/.test(error?.code) ? error.code : "ERR_PROVIDER_DIAGNOSIS";
        if (stage === "pricing") return receipt("unknown", stage, "无法确认官方零价模型。", code);
        if (stage === "isolation") return receipt("blocked", stage, "当前文件卷未通过系统目录保护检查。", code);
        if (stage === "account") return receipt("unknown", stage, "请检查登录状态和模型是否可用。", code);
        if (code === "ERR_PROVIDER_NETWORK" && stage === "session")
          return receipt("blocked",stage,"官方命令行工具无法连接自己的会话服务。请检查当前代理与隔离组合后复测。",code);
        return receipt("blocked", stage, "助理启动或空会话检查失败，可重新检测。", code);
      } finally { await rm(fixture,{recursive:true,force:true,maxRetries:3}); }
    }
    const work = run().then(value => {
      for (const [key,row] of cache) if (row.expires <= Date.now()) cache.delete(key);
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(key, { expires: Date.now() + ttl, receipt: value });
      return value;
    }).finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  };
}
