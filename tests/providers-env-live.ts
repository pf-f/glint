// Exercise a selected project venv through a real native file-producing command.
import { mkdtemp, realpath, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exec } from "../packages/daemon/src/providers/common.ts";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
const [providerId, modelId] = process.argv.slice(2);
if (!["codex", "antigravity", "opencode"].includes(providerId) || !modelId)
  throw Error("Pass explicit provider and model.");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-env-live-"))),
  cwd = join(root, "task"),
  prefix = join(cwd, ".venv");
await mkdir(cwd);
await exec("/usr/bin/python3", ["-m", "venv", "--without-pip", prefix]);
const adapters = createAdapters({ dataDir: join(root, "state") });
const params = {
  cwd,
  providerId,
  modelId,
  permissionMode: "workspace_auto",
  profileId: "data-analysis",
  envKey: "venv:" + prefix,
};
const result: Record<string, any> = {
  providerId,
  modelId,
  date: new Date().toISOString(),
  scope: "native-adapter",
};
let handle: Awaited<ReturnType<typeof adapters.open>> | undefined;
const stop = setTimeout(() => {
  void handle?.close().catch(() => {});
}, 90000);
try {
  const cfg = await adapters.resolveLaunch(params);
  const code =
    'import json,sys;open("binding.json","w").write(json.dumps([sys.prefix,sys.executable]))';
  const command = cfg.pythonExecutable + " -c '" + code + "'";
  handle = await adapters.open(params, {
    onApproval: async (req) => {
      const d = req.detail ?? {},
        t = d.toolCall ?? {};
      const cmd =
        d.command ?? t.rawInput?.command ?? t.rawInput?.CommandLine ?? "";
      return cmd.includes(cfg.pythonExecutable) && cmd.includes("binding.json")
        ? "allow_once"
        : "deny";
    },
  });
  const outcome = await handle.send(
    cfg.profileInstructions +
      "\n" +
      cfg.environmentInstructions +
      "\nIn this fresh fixture run exactly this command to record your actual interpreter, then finish. Do not substitute a different interpreter.\n" +
      command,
  );
  result.status = outcome.status;
  const data = JSON.parse(await readFile(join(cwd, "binding.json"), "utf8"));
  result.actualPrefixMatched =
    (await realpath(data[0])) === (await realpath(prefix));
  result.actualExecutableMatched = data[1] === cfg.pythonExecutable;
} catch (e: any) {
  result.status = "error";
  result.reason = e.message;
} finally {
  clearTimeout(stop);
  await handle?.close();
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(result));
  if (!result.actualPrefixMatched || !result.actualExecutableMatched)
    process.exitCode = 1;
}
