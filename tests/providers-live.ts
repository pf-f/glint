// Explicit live check. A single fixture uses the selected official provider and a fresh directory.
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

const [providerId, modelId] = process.argv.slice(2);
if (!["codex", "antigravity", "opencode"].includes(providerId) || !modelId)
  throw Error("Pass an explicit provider and model.");
const root = await realpath(
  await mkdtemp(join(tmpdir(), "glint-native-smoke-")),
);
const cwd = join(root, "work"),
  dataDir = join(root, "state");
await mkdir(cwd);
const marker = randomBytes(10).toString("hex");
await writeFile(join(cwd, "source.txt"), marker + "\n");
const a = createAdapters({ dataDir });
let handle: Awaited<ReturnType<typeof a.open>> | undefined;
let approved = 0,
  denied = 0;
const started = Date.now();
const report: Record<string, any> = {
  providerId,
  modelId,
  platform: process.platform,
  scope: "native-adapter",
  date: new Date().toISOString(),
};
const timer = setTimeout(() => {
  void handle?.interrupt().catch(() => {});
}, 75000);
const kill = setTimeout(() => {
  void handle?.close().catch(() => {});
}, 85000);
try {
  handle = await a.open(
    {
      cwd,
      providerId,
      modelId,
      profileId: "general",
      permissionMode: "workspace_auto",
    },
    {
      onApproval: async (req) => {
        const item = req.detail?.toolCall ?? req.detail ?? {};
        const command = String(
          item.command ??
            item.rawInput?.command ??
            item.rawInput?.CommandLine ??
            "",
        );
        const type = String(item.kind ?? "");
        if (process.env.GLINT_TEST_APPROVAL_TRACE === "1")
          console.log(
            JSON.stringify({
              kind: type,
              title: item.title,
              rawKeys: Object.keys(item.rawInput || {}),
              rawInput: item.rawInput,
              options: req.detail?.options?.map((o: any) => o.kind),
            })
              .split(root)
              .join("<fixture>")
              .slice(0, 1400),
          );
        const path = String(
          item.rawInput?.file_path ??
            item.rawInput?.path ??
            item.locations?.[0]?.path ??
            "",
        );
        const safeCopy =
          /(^|(?:bash|zsh|sh) -lc ['"]?)(?:\/bin\/)?cp (?:-- )?source\.txt result\.txt['"]?$/.test(
            command,
          );
        const fileAllowed =
          ["read", "edit"].includes(type) &&
          [
            join(cwd, "source.txt"),
            join(cwd, "result.txt"),
            "source.txt",
            "result.txt",
          ].includes(path) &&
          (type === "read" || path.endsWith("result.txt"));
        if (safeCopy || fileAllowed) {
          approved++;
          return "allow_once";
        }
        denied++;
        return "deny";
      },
    },
  );
  const result = await handle.send(
    "This is a two-file test inside the current directory. Run exactly this terminal command: /bin/cp -- source.txt result.txt. Do not chain it with other commands or leave this directory. If only file tools are available, read source.txt and copy its exact content into result.txt. Reply DONE when the file exists.",
  );
  report.status = result.status;
  report.nativeSession = !!result.vendorSessionId;
  report.nativeTurn = !!result.vendorTurnId;
} catch (e: any) {
  report.status = "error";
  report.code = e.code;
  report.reason = e.message;
} finally {
  clearTimeout(timer);
  clearTimeout(kill);
  await handle?.close();
  report.approved = approved;
  report.denied = denied;
  report.fileMatched = await readFile(join(cwd, "result.txt"), "utf8")
    .then((s) => s === marker + "\n")
    .catch(() => false);
  report.elapsedMs = Date.now() - started;
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report));
  if (!report.fileMatched || report.status !== "completed")
    process.exitCode = 1;
}
