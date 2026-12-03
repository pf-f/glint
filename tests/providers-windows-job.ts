// Run on the Windows host with node --import tsx tests/providers-windows-job.ts.
import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stdioRpc } from "../packages/daemon/src/providers/rpc.ts";
if (process.platform !== "win32")
  throw Error("This acceptance check needs Windows.");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-job-"))),
  script = join(root, "owned.cjs");
await writeFile(
  script,
  `const {spawn}=require('node:child_process');const {createInterface}=require('node:readline');const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{pid:process.pid,child:child.pid}}));});`,
);
const rpc = stdioRpc(
  process.execPath,
  [script],
  root,
  { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  async () => ({}),
  () => {},
);
try {
  const { pid, child } = await rpc.call("fixture", {}, 15000);
  assert(Number.isSafeInteger(pid) && Number.isSafeInteger(child));
  await rpc.close();
  for (let i = 0; i < 30; i++) {
    if (![pid, child].some(alive)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(!alive(pid) && !alive(child));
  console.log(
    JSON.stringify({
      platform: process.platform,
      rpcRoundtrip: true,
      vendorStopped: true,
      grandchildStopped: true,
    }),
  );
} finally {
  await rpc.close();
  await rm(root, { recursive: true, force: true });
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    if (e.code === "ESRCH") return false;
    throw e;
  }
}
