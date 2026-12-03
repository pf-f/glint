// Run two real, publicly priced OpenCode models against an isolated personal
// database. Leave the user's own OpenCode settings and conversations untouched.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { session } from "../packages/daemon/src/providers/session.ts";
import { officialFreeModels } from "../packages/daemon/src/providers/free.ts";

const [output, live] = process.argv.slice(2);
assert(live === "--live" && output && process.platform === "darwin", "Pass a new JSON receipt and --live on macOS");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-free-history-")));
const cwd = join(root, "project");
await mkdir(cwd);
const paidSetting = "openai/paid-fixture";
const paidDefaults = JSON.stringify({
  model: paidSetting, small_model: paidSetting,
  agents: Object.fromEntries(["title", "summary", "compaction"].map(name => [name, {model: paidSetting}])),
});
process.env.XDG_CONFIG_HOME = join(root, "personal-config");
const settings = join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json");
await mkdir(dirname(settings), {recursive:true});
await writeFile(settings, paidDefaults);
await writeFile(join(cwd, "opencode.json"), paidDefaults);
process.env.OPENCODE_DB = join(root, "personal.db");
const free = await officialFreeModels();
const choices = ["opencode/big-pickle","opencode/deepseek-v4.1-flash-free"].filter(id => free.has(id));
assert.equal(choices.length, 2, "Two confirmed official free models required");
const marker = randomBytes(8).toString("hex");
const turns = [];
let id;
for (const modelId of choices) {
  const handle = await session(root, {providerId:"opencode", binaryPath:join(homedir(), ".opencode/bin/opencode"),
    cwd, modelId, openCodeHistory:"personal", permissionMode:"workspace_auto", vendorSessionId:id}, {onApproval:async () => "deny"});
  try {
    const result = await handle.send(id ? "Repeat the previous hexadecimal word. No tools." : "Reply with just this word: " + marker + ". No tools.");
    turns.push({model:modelId, sameSession:!id || id === handle.vendorSessionId, answerMatched:result.text.includes(marker),
      availableModels:handle.offeredModels.map(m => m.id), status:result.status});
    id = handle.vendorSessionId;
  } finally { await handle.close(); }
}
const db = new DatabaseSync(process.env.OPENCODE_DB, {readOnly:true});
const rows = db.prepare("SELECT type, data FROM session_message WHERE session_id=? AND type='assistant' ORDER BY seq").all(id);
const usage = rows.map(row => {
  const m = JSON.parse(row.data);
  return {model:m.model.providerID + "/" + m.model.id, cost:m.cost};
});
const nativeRows = db.prepare("SELECT count(*) AS n FROM session_v2 WHERE id=? AND directory=?").get(id,cwd).n;
db.close();
const settingsPreserved = await readFile(settings,"utf8") === paidDefaults && await readFile(join(cwd,"opencode.json"),"utf8") === paidDefaults;
const pass = settingsPreserved && nativeRows === 1 && usage.length === 2 && usage.every((m,i) => m.model===choices[i] && m.cost===0) &&
  turns.every(t => t.sameSession && t.answerMatched && t.status==="completed" && t.availableModels.length===1 && t.availableModels[0]===t.model);
await mkdir(dirname(resolve(output)), {recursive:true});
await writeFile(output, JSON.stringify({pass, personalAndProjectSettingsPreserved:settingsPreserved, paidDefaults:["main","small","title","summary","compaction"],
  nonDefaultOfficialDatabase:true, nativeRows, usage, turns}, null, 2)+"\n");
assert(pass, "OpenCode shared history or free-route check failed");
