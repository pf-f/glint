// Merge completed comparison batches. Each pair must have both real input
// readings and both Host replies from the same two packaged builds.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const [output, ...folders] = process.argv.slice(2);
assert(output && folders.length, "Pass an output JSON path and completed batch directories");
const read = async (folder, name) => JSON.parse(await readFile(path.join(folder, name), "utf8"));
const rows = { cold: [], warm: [] };
let builds;
for (const folder of folders) {
  const [order, frozen, candidate] = await Promise.all(
    ["order.json", "frozen.json", "candidate.json"].map(name => read(folder, name)),
  );
  if (builds) assert.deepEqual(order.builds, builds, "Batches measured different binaries");
  else builds = order.builds;
  const count = order.coldPerBuild + order.warmPerBuild;
  assert.equal(order.entries.length, count * 2);
  assert.equal(frozen.samples.length, count);
  assert.equal(candidate.samples.length, count);
  for (let i = 0; i < count; i++) {
    const mode = i < order.coldPerBuild ? "cold" : "warm";
    const pair = order.entries.slice(i * 2, i * 2 + 2);
    assert.deepEqual(new Set(pair.map(e => e.build)), new Set(["frozen", "candidate"]));
    assert(pair.every(e => e.index === i && e.mode === mode && e.finishedAt));
    const samples = [frozen.samples[i], candidate.samples[i]];
    for (const s of samples) {
      assert.equal(s.mode, mode);
      assert(!s.hostError && [s.inputMs, s.firstPaintMs, s.hostMs, s.load1].every(Number.isFinite));
    }
    rows[mode].push(samples);
  }
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length / 2) - 1],
    p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) };
}
const report = {
  builds,
  sampleMethod: "Each sample launches a real packaged desktop, edits and reads back its draft and pings its private Host. Cold stops the preceding Host, warm retains it. Both retain OS caches. Nearest-rank percentiles in milliseconds.",
  batches: folders,
  modes: {},
};
for (const [mode, pairs] of Object.entries(rows)) {
  if (!pairs.length) continue;
  const summaries = {};
  for (const [index, name] of ["frozen", "candidate"].entries()) {
    const samples = pairs.map(pair => pair[index]);
    summaries[name] = Object.fromEntries(["inputMs", "firstPaintMs", "hostMs"].map(key =>
      [key, stats(samples.map(s => s[key]))],
    ));
  }
  const inputTargetMs = mode === "cold" ? 3000 : 1500;
  const load = pairs.flat().map(s => s.load1);
  report.modes[mode] = {
    pairs: pairs.length, load1Range: [Math.min(...load), Math.max(...load)],
    ...summaries, inputTargetMs, candidateWithinTarget: summaries.candidate.inputMs.p95 <= inputTargetMs,
    candidateFasterPairs: pairs.filter(([a, b]) => b.inputMs < a.inputMs).length,
    inputDeltaMs: stats(pairs.map(([a, b]) => b.inputMs - a.inputMs)),
  };
}
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
