// Explicit real native turn, stopped at a receipt/approval in a new disposable folder.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
const [providerId, modelId] = process.argv.slice(2);
if (!["codex", "antigravity", "opencode"].includes(providerId) || !modelId)
  throw Error("Specify an eligible native model.");
const root = await realpath(
  await mkdtemp(join(tmpdir(), "glint-native-stop-")),
);
await writeFile(join(root, "input.txt"), "temporary input");
const a = createAdapters({ dataDir: join(root, "host") });
let h: Awaited<ReturnType<typeof a.open>> | undefined,
  trigger = "",
  fallback = false;
const stop = (reason: string) => {
  if (trigger || !h) return;
  trigger = reason;
  setTimeout(() => void h?.interrupt().catch(() => {}), 0);
};
const timer = setTimeout(() => {
  fallback = true;
  void h?.close().catch(() => {});
}, 90000);
try {
  h = await a.open(
    {
      cwd: root,
      providerId,
      modelId,
      permissionMode: "workspace_auto",
      profileId: "general",
    },
    {
      onEvent(e) {
        if (e.type === "provider.turn" || e.type === "tool.started")
          stop(e.type);
      },
      onApproval() {
        stop("approval");
        return new Promise(() => {});
      },
    },
  );
  const res = await h.send(
    "Use your terminal to run /bin/cp -- input.txt output.txt in this disposable folder. Do not change your working directory or use another tool.",
  );
  const unchanged =
    (await readFile(join(root, "input.txt"), "utf8")) === "temporary input";
  const outputAbsent = await readFile(join(root, "output.txt"))
    .then(() => false)
    .catch(() => true);
  console.log(
    JSON.stringify({
      providerId,
      modelId,
      nativeStatus: res.status,
      trigger,
      forcedProcessClose: fallback,
      inputIntact: unchanged,
      outputAbsent,
    }),
  );
  assert(
    trigger &&
      !fallback &&
      res.status === "interrupted" &&
      unchanged &&
      outputAbsent,
  );
} finally {
  clearTimeout(timer);
  await h?.close();
  await rm(root, { recursive: true, force: true });
}
