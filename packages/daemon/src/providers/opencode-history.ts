import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { exec, fail } from "./common.ts";

const unavailable = (reason: string) =>
  fail("OpenCode 免费模型核验失败：" + reason, "ERR_FREE_MODEL_UNCONFIRMED");

// Ask the installed CLI for its own history location. Only the configuration
// of the fee-limited Glint process is temporary.
export async function openCodeHistoryRuntime(binary: string, cwd: string) {
  const { stdout } = await exec(binary, ["debug", "paths", "db"], {
    cwd, timeout: 6000, maxBuffer: 16384,
  });
  const database = stdout.trim();
  if (!isAbsolute(database) || /[\r\n\0]/.test(database))
    throw unavailable("官方 CLI 未返回有效的个人历史路径。");

  const managed = [
    "/Library/Application Support/opencode",
    "/Library/Managed Preferences/ai.opencode.managed.plist",
    join("/Library/Managed Preferences", userInfo().username, "ai.opencode.managed.plist"),
  ];
  for (const path of managed) {
    // Machine-managed plugins/config take precedence over per-process settings.
    const entry = await stat(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry) throw unavailable("这台 Mac 有优先级更高的托管配置。");
  }
  const home = await realpath(await mkdtemp(join(tmpdir(), "glint-opencode-runtime-")));
  return { home, database, close: () => rm(home, { recursive: true, force: true }) };
}

export async function restrictOpenCodeCatalog(binary: string, cwd: string, env: NodeJS.ProcessEnv, modelId: string) {
  const inspect = async (args: string[]) => (await exec(binary, args, {
    cwd, env, timeout: 18000, maxBuffer: 2 * 1024 * 1024,
  })).stdout;
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  config.policies = ["plugin.use", "websearch.use"].map(action => ({ action, resource: "*", effect: "deny" }));
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  // A cold CLI can discover additional upstream models after its first read.
  // Keep all exclusions and require two consecutive singleton reads before ACP
  // independently checks the actual options of its own session.
  const excluded = new Set<string>();
  let singletonReads = 0;
  for (let scan = 0; scan < 5 && singletonReads < 2; scan++) {
    const list = (await inspect(["models", "--standalone"])).trim().split(/\r?\n/);
    if (!list.includes(modelId) || list.some(id => !/^opencode\/[\w.-]+$/.test(id)))
      throw unavailable("本次模型列表与所选的官方上游不符。");
    if (list.length === 1) {
      singletonReads++;
      continue;
    }
    singletonReads = 0;
    for (const id of list) if (id !== modelId) excluded.add(id.slice("opencode/".length));
    const models = Object.fromEntries(Array.from(excluded, id => [id, { disabled: true }]));
    config.providers = { opencode: { models } };
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  }
  if (singletonReads < 2) throw unavailable("执行机模型列表仍在变化，未能确认只允许所选免费模型。");
  const sources = JSON.parse(await inspect(["debug", "config", "--standalone"]));
  const docs = Array.isArray(sources) ? sources.filter(row => row.type === "document") : [];
  const current = docs.length === 1 ? docs[0].info : undefined;
  const matches = (model?: { providerID?: string; model?: string }) =>
    model?.providerID === "opencode" && "opencode/" + model.model === modelId;
  if (!matches(current?.model) ||
      !["title", "compaction", "summary"].every(agent => matches(current?.agents?.[agent]?.model)))
    throw unavailable("主模型、标题、摘要或压缩模型与所选模型不符。");
}

export function verifyOpenCodeChoices(ids: Iterable<string>, modelId: string) {
  const choices = Array.from(ids);
  if (choices.length !== 1 || choices[0] !== modelId)
    throw unavailable("助理实际提供的可选模型超出了本次免费范围。");
}
