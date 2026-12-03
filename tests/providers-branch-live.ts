// Opt-in real native protocol acceptance. Each turn runs in a different Host
// process. Only the first private prompt contains its random recall value.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

const self = fileURLToPath(import.meta.url);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const start = promisify(execFile);
type Step = {
  home: string;
  cwd: string;
  provider: string;
  model?: string;
  scope: string;
  vendor?: string;
  prompt?: string;
};

async function child(p: Step) {
  const adapters = createAdapters({ dataDir: p.home });
  if (!p.prompt) {
    const listings = (await adapters.call("provider.listModels", {
      providerId: p.provider,
      forceRefresh: true,
    })) as any;
    const model =
      p.provider === "opencode"
        ? listings.models.find(
            (m: any) =>
              m.id === "opencode/beam-free" && m.verifiedFree === true,
          ) || listings.models.find((m: any) => m.verifiedFree === true)
        : listings.models.find(
            (m: any) =>
              m.id ===
              (p.provider === "codex" ? "gpt-6.2-sol" : "gemini-4-neon-high"),
          ) || listings.models.find((m: any) => m.isDefault);
    assert.ok(model?.id, "No suitable native model");
    return { model: model.id, verifiedFree: model.verifiedFree === true };
  }
  const events: string[] = [];
  const slot = await adapters.open(
    {
      providerId: p.provider,
      modelId: p.model,
      cwd: p.cwd,
      profileId: "general",
      permissionMode: "workspace_auto",
      taskId: "branch-acceptance",
      segmentId: randomUUID(),
      branchId: p.scope,
      storageScopeId: p.scope,
      vendorSessionId: p.vendor,
    },
    {
      onEvent: (event) => {
        events.push(event.type);
      },
      onApproval: async () => "deny",
    },
  );
  try {
    const before = [...events];
    const response = await slot.send(p.prompt);
    assert.equal(response.status, "completed");
    return {
      pid: process.pid,
      model: slot.modelId,
      vendorSessionId: slot.vendorSessionId,
      loadSession: slot.loadSession,
      openEvents: before,
      status: response.status,
      reply: response.text?.trim(),
      toolCount: events.filter((t) => t === "tool.started").length,
    };
  } finally {
    await slot.close();
  }
}

async function invoke(p: Step) {
  const { stdout } = await start(
    process.execPath,
    ["--import", "tsx", self, "--child"],
    {
      env: { ...process.env, GLINT_ACCEPT_PRIVATE_STEP: JSON.stringify(p) },
      timeout: 180000,
      maxBuffer: 128 * 1024,
    },
  );
  return JSON.parse(stdout.trim());
}

async function main() {
  const output = process.argv[2];
  assert.ok(output);
  const priorPath = process.env.GLINT_ACCEPT_PREVIOUS;
  const prior = priorPath && JSON.parse(await readFile(priorPath, "utf8"));
  const cwd = prior
    ? await realpath(prior.cwd)
    : await realpath(await mkdtemp(join(tmpdir(), "glint-native-branch-")));
  const home = process.env.GLINT_ACCEPT_STATE || join(cwd, "host");
  const ids = process.argv.slice(3);
  assert.ok(ids.length);
  const reports: any[] = prior
    ? prior.steps.filter((s: any) => s.responseSha256 === s.expectedSha256)
    : [];
  const providerReport: Record<string, any> = prior?.providers ?? {};
  const evidence = {
    priorAttempt: priorPath,
    startedAt: new Date().toISOString(),
    cwd,
    providers: providerReport,
    steps: reports,
    passed: false,
    error: "",
  };
  async function save() {
    await mkdir(dirname(resolve(output)), { recursive: true });
    await writeFile(output, JSON.stringify(evidence, null, 2) + "\n");
  }
  const states = ids.map((provider) => ({
    provider,
    scope: randomUUID(),
    freshScope: randomUUID(),
    secret: randomBytes(12).toString("hex"),
    model: "",
    vendor: "",
  }));
  try {
    for (const p of states) {
      if (prior) {
        const first = reports.find(
          (x) => x.provider === p.provider && x.action === "new",
        );
        assert.ok(first);
        p.model = providerReport[p.provider].model;
        p.vendor = first.vendorSessionId;
        p.scope = first.branchScope;
        continue;
      }
      const catalog = await invoke({
        home,
        cwd,
        provider: p.provider,
        scope: p.scope,
      });
      p.model = catalog.model;
      providerReport[p.provider] = { ...catalog, recallDigest: hash(p.secret) };
    }
    for (const action of ["new", "resume", "fresh"] as const)
      for (const p of states) {
        if (
          reports.some((s) => s.provider === p.provider && s.action === action)
        )
          continue;
        const scope = action === "fresh" ? p.freshScope : p.scope;
        const prompt =
          action === "new"
            ? "Memorize the private turn marker " +
              p.secret +
              " in this conversation. Respond with only ACK. Use no tools or files."
            : "In the FIRST USER message of this native conversation, was there a 24-character hexadecimal private turn marker? If yes return that exact value from the user's message. If this is the first message and no earlier USER message exists, return only NONE. Do not use tools or files.";
        const response = await invoke({
          home,
          cwd,
          provider: p.provider,
          scope,
          model: p.model,
          vendor: action === "resume" ? p.vendor : undefined,
          prompt,
        });
        const expectedHash =
          action === "resume"
            ? providerReport[p.provider].recallDigest
            : hash(action === "new" ? "ACK" : "NONE");
        const { reply, ...rest } = response;
        const row = {
          provider: p.provider,
          action,
          branchScope: scope,
          ...rest,
          responseSha256: hash(reply ?? ""),
          expectedSha256: expectedHash,
          promptSha256: hash(prompt),
        };
        reports.push(row);
        await save();
        assert.equal(
          row.responseSha256,
          expectedHash,
          p.provider + " " + action + " recall mismatch",
        );
        assert.equal(response.toolCount, 0);
        assert.deepEqual(response.openEvents, ["provider.session"]);
        if (action === "resume")
          assert.equal(response.vendorSessionId, p.vendor);
        if (action === "fresh")
          assert.notEqual(response.vendorSessionId, p.vendor);
        if (action === "new") p.vendor = response.vendorSessionId;
      }
    assert.equal(new Set(reports.map((x) => x.pid)).size, reports.length);
    evidence.passed = true;
  } catch (error: any) {
    evidence.error = String(error.message || error)
      .replace(/\b[0-9a-f]{24}\b/g, "[marker]")
      .slice(0, 450);
    process.exitCode = 1;
  } finally {
    await save();
  }
}
if (process.argv[2] === "--child") {
  const p = JSON.parse(process.env.GLINT_ACCEPT_PRIVATE_STEP!);
  delete process.env.GLINT_ACCEPT_PRIVATE_STEP;
  try {
    console.log(JSON.stringify(await child(p)));
  } catch (error: any) {
    console.error(error.code || "ERR_VALIDATION", error.message);
    process.exitCode = 2;
  }
} else await main();
