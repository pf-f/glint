import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { restrictOpenCodeCatalog } from "../packages/daemon/src/providers/opencode-history.ts";

const target = "opencode/free-model";
async function fixture(t: { after(fn: () => Promise<void>): void }, catalogues: string[][]) {
  const dir = await mkdtemp(join(tmpdir(), "glint-opencode-catalogue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    model: { providerID: "opencode", model: "free-model" },
    agents: Object.fromEntries(["title", "summary", "compaction"].map(key => [
      key, { model: { providerID: "opencode", model: "free-model" } },
    ])),
  };
  // Node executes the subcommand file from cwd, including on Windows without a shell shim.
  await writeFile(join(dir,"models"), `
const fs = require('node:fs');
const available = ${JSON.stringify(catalogues)};
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const index = fs.existsSync('count') ? Number(fs.readFileSync('count','utf8')) : 0;
fs.writeFileSync('count', String(index + 1));
const models = available[Math.min(index, available.length - 1)];
console.log(models.filter(m => !config.providers?.opencode.models[m.slice('opencode/'.length)]?.disabled).join('\\n'));
`);
  await writeFile(join(dir,"debug"), `console.log(JSON.stringify([{type:'document',info:${JSON.stringify(config)}}]));`);
  const env = { OPENCODE_CONFIG_CONTENT: "{}" };
  return { env, count: () => readFile(join(dir,"count"),"utf8"),
    run: () => restrictOpenCodeCatalog(process.execPath, dir, env, target) };
}

test("a changing cold OpenCode catalogue keeps all exclusions and requires two exact reads", async t => {
  const first = [target, "opencode/early"];
  const late = [...first, "opencode/late"];
  const cli = await fixture(t, [first, first, late, late, late]);
  await cli.run();
  assert.equal(await cli.count(), "5");
  assert.deepEqual(JSON.parse(cli.env.OPENCODE_CONFIG_CONTENT).providers.opencode.models,
    { early: { disabled: true }, late: { disabled: true } });
});

test("an unbounded OpenCode catalogue and an unexpected upstream both fail closed", async t => {
  const cli = await fixture(t, Array.from({ length: 6 }, (_, i) => [target, "opencode/model-"+i]));
  await assert.rejects(cli.run, { code:"ERR_FREE_MODEL_UNCONFIRMED" });
  assert.equal(await cli.count(), "5");
  const foreign = await fixture(t, [[target], [target, "external/paid"]]);
  await assert.rejects(foreign.run, { code:"ERR_FREE_MODEL_UNCONFIRMED" });
  assert.equal(await foreign.count(),"2");
});
