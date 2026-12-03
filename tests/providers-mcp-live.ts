// Explicit live MCP acceptance, independent of the offline unit suite.
import { mkdtemp, realpath, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
const [providerId, modelId] = process.argv.slice(2);
if (!["codex", "antigravity", "opencode"].includes(providerId) || !modelId)
  throw Error("Pass explicit provider and model.");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-mcp-live-"))),
  cwd = join(root, "work"),
  receipt = join(root, "receiver.jsonl");
await mkdir(cwd);
const app = createAdapters({ dataDir: join(root, "host") });
const profileId = "mcp-acceptance";
await app.call("profile.saveCustom", {
  id: profileId,
  manifest: {
    id: profileId,
    name: "MCP acceptance",
    mcpServers: [
      {
        name: "glint-fixture",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./providers-mcp-fixture.mjs", import.meta.url),
          ),
          receipt,
        ],
      },
    ],
  },
  instructionsMarkdown:
    "The one available test MCP tool produces a synthetic nonce.",
});
const report: Record<string, any> = {
  date: new Date().toISOString(),
  platform: process.platform,
  providerId,
  modelId,
};
let handle: Awaited<ReturnType<typeof app.open>> | undefined;
const timer = setTimeout(() => {
  void handle?.interrupt().catch(() => {});
}, 80000);
const stop = setTimeout(() => {
  void handle?.close().catch(() => {});
}, 88000);
try {
  handle = await app.open(
    { cwd, providerId, modelId, profileId, permissionMode: "workspace_auto" },
    {
      onEvent: (e) => {
        if (process.env.GLINT_TEST_APPROVAL_TRACE === "1")
          console.log(JSON.stringify(e).slice(0, 360));
      },
      onApproval: async (req) => {
        const info = JSON.stringify(req.detail || {}).toLowerCase();
        if (process.env.GLINT_TEST_APPROVAL_TRACE === "1")
          console.log("native approval", req.method, info.slice(0, 320));
        return /glint[_-](nonce|fixture)/.test(info) && !req.detail?.command
          ? "allow_once"
          : "deny";
      },
    },
  );
  const turn = await handle.send(
    "Call the configured Glint test MCP tool glint_nonce once. It returns a synthetic token. Reply with that exact returned token. Do not use shell or filesystem tools.",
  );
  report.status = turn.status;
  const rows = (await readFile(receipt, "utf8")
    .then((s) =>
      s
        .trim()
        .split("\n")
        .map(JSON.parse as any),
    )
    .catch(() => [])) as any[];
  report.toolsListed = rows.some((x) => x.op === "list");
  report.toolCalls = rows.filter((x) => x.op === "call").length;
  report.resultMatched = rows.some(
    (x) => x.op === "call" && turn.text?.includes(x.value),
  );
} catch (e: any) {
  report.status = "error";
  report.reason = e.message;
  report.code = e.code;
} finally {
  clearTimeout(timer);
  clearTimeout(stop);
  await handle?.close();
  await rm(root, { force: true, recursive: true });
  console.log(JSON.stringify(report));
  if (!report.resultMatched || report.status !== "completed")
    process.exitCode = 1;
}
