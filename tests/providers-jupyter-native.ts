// Called by the loopback Jupyter fixture. The server receives its token over the
// native MCP binding. The prompt, approvals and final report contain no token.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

const [state, cwd, providerId, modelId] = process.argv.slice(2);
if (
  !state ||
  !cwd ||
  !modelId ||
  !["antigravity", "opencode", "codex"].includes(providerId)
)
  throw Error(
    "Use tests/providers-jupyter-live.py to start the isolated fixture.",
  );
const proof = join(cwd, "kernel-proof.txt");
const nonce = randomInt(1000, 10000);
const code =
  "import os; from pathlib import Path; Path(" +
  JSON.stringify(proof) +
  ").write_text(str(" +
  nonce +
  " * 2) + '\\n' + os.environ['GLINT_JUPYTER_FIXTURE_NONCE'])";
const adapter = createAdapters({ dataDir: state });
const handle = await adapter.open(
  {
    cwd,
    providerId,
    modelId,
    profileId: "data-analysis",
    permissionMode: "workspace_auto",
  },
  {
    onApproval: async (r) => {
      const desc = JSON.stringify(r.detail ?? {}).toLowerCase();
      const isKernel =
        desc.includes("jupyter") || desc.includes("execute_code");
      return !r.detail?.command && isKernel ? "allow_once" : "deny";
    },
  },
);
const stop = setTimeout(() => {
  void handle.close().catch(() => {});
}, 90000);
try {
  const turn = await handle.send(
    "Run the exact Python statement below using the jupyter-kernel MCP execute_code tool. Use no shell and no file-editing tools. Stop after your MCP call.\n" +
      code,
  );
  assert.equal(turn.status, "completed");
  assert.equal(
    (await readFile(proof, "utf8")).split("\n")[0],
    String(nonce * 2),
  );
  console.log(
    JSON.stringify({ providerId, modelId, kernelWroteVerifiedValue: true }),
  );
} finally {
  clearTimeout(stop);
  await handle.close();
}
