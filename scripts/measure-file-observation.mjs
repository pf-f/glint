// Compare Host preview with and without the observation hook. Uses the actual
// SQLite and filesystem paths. The adapter seeds a task without vendor calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir, loadavg, availableParallelism } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createTurnReview } from "../packages/daemon/src/tasks/review-diff.ts";

const root = await mkdtemp(join(tmpdir(), "glint-preview-perf-"));
const cwd = join(root, "project"), selected = "09999.txt", count = 10000, samples = 20;
const startLoad = loadavg(), services = [];
const adapter = {
  async open({ branchId }) {
    return {
      vendorSessionId: branchId, loadSession: true, async close() {}, async interrupt() {},
      async send() { return { status: "completed", text: "OK", vendorSessionId: branchId }; },
    };
  },
};
try {
  await mkdir(cwd);
  for (let i = 0; i < count; i += 64) {
    await Promise.all(Array.from({ length: Math.min(64, count - i) }, (_, j) => {
      const name = String(i + j).padStart(5, "0") + ".txt";
      return writeFile(join(cwd, name), "fixture" + (i + j));
    }));
  }
  for (const label of ["control", "candidate"]) {
    const state = join(root, label), review = createTurnReview(state);
    const svc = createTaskService({
      dataDir: state, adapter, changedFiles: () => [selected],
      ...(label === "candidate" ? { captureReview: review.capture } : {}),
    });
    const { task } = await svc.call("task.create", { cwd, providerId: "codex", modelId: "A", initialPrompt: "seed" });
    await svc.waitForIdle();
    services.push({ svc, task, label, durations: [] });
  }
  let coverage, selectedCoverage;
  for (let i = -1; i < samples; i++) {
    for (const row of i % 2 === 0 ? services : [...services].reverse()) {
      const start = performance.now();
      const { handoffDraft } = await row.svc.call("handoff.preparePreview", {
        taskId: row.task.id, toProviderId: "codex", toModelId: "B", references: [selected],
      });
      if (i >= 0) row.durations.push(Math.round((performance.now() - start) * 100) / 100);
      if (row.label === "candidate") {
        coverage = handoffDraft.fileObservation.coverage;
        selectedCoverage = handoffDraft.fileObservation.selected;
        assert.deepEqual(selectedCoverage, [{ path: selected, status: "内容已核对" }]);
      }
      await row.svc.call("handoff.cancel", { handoffId: handoffDraft.id });
    }
  }
  const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  const times = Object.fromEntries(services.map(({ label, durations }) => [label, {
    p50: percentile(durations, 0.5), p95: percentile(durations, 0.95), samples: durations,
  }]));
  console.log(JSON.stringify({
    platform: process.platform, version: process.version, cores: availableParallelism(),
    load: [startLoad, loadavg()], count, samplesPerGroup: samples,
    description: "Alternated local Host preparePreview with and without content observation hook, identical fixture. One warmup each.",
    times, addedP95: times.candidate.p95 - times.control.p95, coverage, selected, selectedCoverage,
  }, null, 2));
} finally {
  for (const { svc } of services) svc.close();
  await rm(root, { recursive: true, force: true });
}
