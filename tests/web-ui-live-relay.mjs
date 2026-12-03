import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  relayAcceptance,
  chooseModel,
} from "../scripts/relay-acceptance.mjs";

// Drive every task mutation through Electron controls. Read-only RPC identifies
// exact event/approval IDs and independently verifies what the buttons did.
export async function liveRelay({ page, desktop, rpc, work, checks }) {
  let id, folder;
  const clicks = [];
  const log = [];
  const button = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog");
  async function selectModel(scope, model) {
    const legacy = scope.getByRole("combobox", { name: "Model", exact: true });
    if (await legacy.count()) await legacy.selectOption(model);
    else await scope.getByRole("option", { name:model, exact:true }).click();
  }
  const snapshot = () => rpc("task.open", { taskId: id, limit: 500 });
  async function until(fn, what) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v;
      await delay(140);
    }
    throw Error("Waiting for " + what);
  }
  async function sendMessage(text) {
    await page.getByRole("textbox", { name: "Task message" }).fill(text);
    await button("Send message").click();
    clicks.push("send");
  }
  async function latestTurn(after = 0) {
    const state = await until(async () => {
      const d = await snapshot();
      return (
        d.events.some(
          (e) => e.seq > after && e.type === "delivery.dispatching",
        ) && d
      );
    }, "persisted dispatch");
    const segment = state.segments.at(-1);
    const dispatchId = state.events.findLast(
      (e) => e.seq > after && e.type === "delivery.dispatching",
    ).payload.dispatchId;
    return { task: state.task, segment, dispatchId };
  }
  const result = { diagnostics: {} };
  async function qualify(provider) {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await rpc("provider.listModels", {
          providerId: provider,
          forceRefresh: true,
        });
        const model = chooseModel(provider, r.models);
        assert.ok(
          model && (provider !== "opencode" || model.verifiedFree === true),
          provider + " eligible model",
        );
        return (result.diagnostics[provider] = {
          passed: true,
          modelId: model.id,
        });
      } catch (e) {
        last = e;
        if (
          provider !== "opencode" ||
          !/FREE_MODEL_UNCONFIRMED|无法验证.*免费|PROVIDER_TIMEOUT|原厂回执超时/.test(
            String(e),
          ) ||
          attempt === 2
        )
          throw e;
        await delay(1000 * (attempt + 1));
      }
    }
    throw last;
  }
  const liveProviders = ["codex", "opencode"];
  for (const provider of liveProviders) await qualify(provider);
  const mutations = async (method, p) => {
    if (method === "task.create") {
      await desktop.evaluate(({ dialog }, cwd) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [cwd],
        });
      }, folder);
      await page.locator(".folder-choice").click();
      await button("Choose a folder…").click();
      await page
        .getByRole("combobox", { name: "Profile", exact: true })
        .selectOption("general");
      await page
        .getByRole("combobox", { name: "Choose agent" })
        .selectOption(p.providerId);
      if (!(await page.getByRole("listbox", {name:"Available models"}).count()) &&
          !(await page.getByRole("combobox", {name:"Model",exact:true}).count()))
        await page.getByRole("button", {name:/^Model and (reasoning effort|permissions)$/}).click();
      await selectModel(page, p.modelId);
      await page.getByRole("textbox", {name:"Task message",exact:true}).click();
      await sendMessage(p.initialPrompt);
      id = await until(
        async () =>
          (await rpc("task.list")).tasks.find((t) => t.cwd === folder)?.id,
        "created task",
      );
      return latestTurn();
    }
    if (method === "task.sendPrompt") {
      const last = (await snapshot()).events.at(-1)?.seq || 0;
      await sendMessage(p.prompt);
      return latestTurn(last);
    }
    if (method === "approval.resolve") {
      const actual = page.locator(
        'article.approval[data-approval-id="' + p.approvalId + '"]',
      );
      const label = p.decision === "allow_once" ? "Allow once" : "Deny";
      await button(label, actual).click();
      clicks.push(label);
      return {};
    }
    if (method === "handoff.preparePreview") {
      await button("Handoff to another agent").click();
      const modal = dialog();
      await modal
        .getByRole("combobox", { name: "Agent", exact: true })
        .selectOption(p.toProviderId);
      await selectModel(modal, p.toModelId);
      await modal.locator("textarea").fill(p.userExtraNote);
      await button("Review handoff", modal).click();
      const frozen = await modal.locator("pre.frozen").innerText();
      const d = await snapshot();
      const h = d.handoffs.findLast((h) => h.state === "draft_preview");
      assert.ok(h, "frozen draft persisted");
      const { handoff } = await rpc("handoff.get", { handoffId: h.id });
      assert.equal(handoff.compiledPrompt, frozen);
      clicks.push("preview");
      return { handoffDraft: handoff };
    }
    if (method === "handoff.cancel") {
      await dialog().locator(".modal-foot button").first().click();
      await until(
        async () => (await rpc("handoff.get", p)).handoff.state === "cancelled",
        "cancel receipt",
      );
      clicks.push("cancel");
      return {};
    }
    if (method === "handoff.confirm") {
      await button("Confirm and start", dialog()).click();
      const handoff = await until(async () => {
        const h = (await rpc("handoff.get", { handoffId: p.handoffId }))
          .handoff;
        return h.toSegmentId && h.receipt?.id && h;
      }, "confirmed handoff");
      const newSegment = (await snapshot()).segments.find(
        (s) => s.id === handoff.toSegmentId,
      );
      clicks.push("confirm");
      return { handoff, newSegment };
    }
    if (method === "task.stop") {
      await button("Stop turn").click();
      return {};
    }
    if (!["task.open", "handoff.get"].includes(method))
      throw Error("Unexpected relay operation " + method);
    return rpc(method, p);
  };
  const relay = relayAcceptance({
    rpc: mutations,
    readFile,
    result,
    createDirectory: async (name, files) => {
      const base = join(work, name);
      await mkdir(base);
      folder = await realpath(base);
      for (const [path, contents] of Object.entries(files))
        await writeFile(join(folder, path), contents);
      return folder;
    },
    time: 180000,
    // Production rechecks official zero pricing when opening the target and sending.
    // Preview reads only the independently diagnosed catalog and starts no target process.
    ensureProvider: async (provider) => result.diagnostics[provider],
    reason: (error) => String(error?.message || error),
    onProgress: async (rec) => {
      const status = {
        stage: rec.stage,
        provider: rec.nextProvider,
        turns: rec.turns.length,
      };
      log.push(status);
      console.error(
        "Graphical relay",
        status.stage,
        status.provider || "",
        status.turns,
      );
    },
  });
  const record = await relay.chain(liveProviders);
  const evidence = {
    mode: "live-electron-controls",
    diagnostics: result.diagnostics,
    clicks,
    stages: log,
    record,
  };
  if (process.env.GLINT_GUI_EVIDENCE)
    await writeFile(
      process.env.GLINT_GUI_EVIDENCE,
      JSON.stringify(evidence, null, 2) + "\n",
    );
  assert.equal(record.passed, true, record.reason);
  assert.equal(clicks.filter((c) => c === "confirm").length, 2);
  assert.ok(clicks.includes("Allow once"));
  await button("Files").click();
  await button("counts.tsv").click();
  await page.getByRole("cell", { name: "S02", exact: true }).waitFor();
  checks.push(
    "actual desktop controls sent a Codex → verified-free OpenCode → Codex relay, cancelled before delivery, approved scoped commands, matched immutable receipts and recalled the review word",
  );
}
