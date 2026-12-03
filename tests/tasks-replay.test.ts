import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareDemo } from "../packages/desktop/src/relay-demo.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { openStore } from "../packages/daemon/src/tasks/store.ts";

test("synthetic handoff example opens read-only and never seeds a personal store", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "glint-test-replay-"));
  const home = join(root, "订单示例");
  const userStore = openStore(join(root, "state"));
  userStore.db.close();
  assert.throws(() => prepareDemo(root), /独立/);
  prepareDemo(home);
  prepareDemo(home);
  const tasks = createTaskService({
    dataDir: join(home, "state"),
    adapter: {
      open: async () => {
        throw Error("replay must not create a native session");
      },
    },
  });
  t.after(async () => {
    await tasks.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { tasks: list } = await tasks.call("task.list");
  assert.equal(list.length, 1);
  assert.equal(list[0].readOnly, true);
  assert.equal(list[0].isReplay, true);
  const detail = await tasks.call("task.open", { taskId: list[0].id });
  assert.equal(detail.segments.length, 4);
  assert.ok(
    detail.segments.every((s: any) => !s.vendorSessionId && !s.vendorTurnId),
  );
  assert.equal(
    detail.handoffs.filter((h: any) => h.state === "delivered").length,
    3,
  );
  await assert.rejects(
    tasks.call("task.sendPrompt", { taskId: list[0].id, prompt: "new turn" }),
    /只读/,
  );
  const { handoff } = await tasks.call("handoff.get", {
    handoffId: detail.handoffs.find((h: any) => h.state === "delivered").id,
  });
  assert.match(handoff.digest, /^[a-f0-9]{64}$/);
  assert.equal(handoff.receipt.state, "delivered");
  assert.equal(
    readFileSync(join(list[0].cwd, "input.csv"), "utf8").trimEnd().split("\n")
      .length,
    5,
  );
  assert.match(
    readFileSync(join(list[0].cwd, "report.md"), "utf8"),
    /S02 出现两次/,
  );
});
