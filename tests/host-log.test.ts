import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, truncateSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { hostLog } from "../packages/daemon/src/host-log.ts";

test("Host logs roll on the next write, keep three generations and omit error details", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "glint-logs-"));
  try {
    const logs = path.join(home, "logs");
    const file = path.join(logs, "daemon.log");
    hostLog(home, "started");
    for (let i = 0; i < 3; i++) {
      truncateSync(file, 10 * 1024 * 1024);
      hostLog(home, "failed", Object.assign(Error("private input"), {code:"ENOENT"}));
    }
    assert.deepEqual(readdirSync(logs).sort(), ["daemon.log","daemon.log.1","daemon.log.2"]);
    const record=JSON.parse(readFileSync(file,"utf8"));
    assert.equal(record.code, "ENOENT");
    assert.equal(record.action, "failed");
    assert.ok(!JSON.stringify(record).includes("private input"));
  } finally { rmSync(home, {recursive:true, force:true}); }
});
