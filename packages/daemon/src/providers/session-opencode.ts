import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fail, type Dict } from "./common.ts";
import { trustedReview } from "./collaboration-policy.ts";
import { requireFree, sessionFreeModels } from "./free.ts";
import { openCodePersonalPaths } from "./mac-acp-storage.ts";
import { openCodeHistoryRuntime, restrictOpenCodeCatalog } from "./opencode-history.ts";

export async function openCodeEnv(dir: string, model: string | undefined, p: Dict) {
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

export function restoreOpenCodeActivationEnv(env: NodeJS.ProcessEnv, privateEnv: NodeJS.ProcessEnv) {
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

export function bypassOpenCodeProxy(launchEnv: NodeJS.ProcessEnv, windowsGuarded = false) {
  if (!launchEnv.HTTPS_PROXY && !launchEnv.HTTP_PROXY && !launchEnv.https_proxy &&
      !launchEnv.http_proxy && !launchEnv.ALL_PROXY && !launchEnv.all_proxy) return;
  // The ACP client calls OpenCode's own local server. Windows may insert
  // the user's proxy when constructing the guarded launch environment.
  // PSEC only permits the checked proxy for outbound traffic. A copied
  // NO_PROXY=* (or a mixed-case duplicate) would make the ACP process try
  // forbidden direct connections. Keep only its own local service here.
  if (windowsGuarded) {
    for (const key of Object.keys(launchEnv))
      if (/^no_proxy$/i.test(key)) delete launchEnv[key];
  }
  const bypass = [launchEnv.no_proxy, launchEnv.NO_PROXY, "127.0.0.1", "localhost", "::1", "[::1]"]
    .flatMap((value) => (value ?? "").split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  launchEnv.no_proxy = launchEnv.NO_PROXY = [...new Set(bypass)].join(",");
}

export async function verifyOpenCodeDispatch(modelId: string, pinAcpModel?: () => Promise<void>, signal?: AbortSignal) {
  try {
    await pinAcpModel?.();
  } catch (e: any) {
    throw fail(e.message, e.code || "ERR_MODEL_UNAVAILABLE");
  }
  requireFree(modelId, await sessionFreeModels(signal));
  return new Date().toISOString();
}

export async function openOpenCode<T extends { close(): Promise<void> }>(
  p: Dict,
  diagnostic: boolean,
  macGuarded: boolean,
  open: (params: Dict, prices?: Set<string>) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw fail("已停止。", "ERR_CANCELLED");
  if (macGuarded)
    p = {...p, openCodePersonalPaths: await openCodePersonalPaths(p.binaryPath, p.cwd)};
  if (p.openCodeHistory !== "personal" || diagnostic) return open(p);
  const prices = await sessionFreeModels(signal);
  requireFree(p.modelId, prices);
  const runtime = await openCodeHistoryRuntime(p.binaryPath, p.cwd);
  try {
    const handle = await open({...p, historyRuntime: runtime}, prices);
    return {...handle, close: async () => {
      try { await handle.close(); }
      finally { await runtime.close(); }
    }};
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
