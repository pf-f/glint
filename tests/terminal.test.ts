import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createTerminals } from "../packages/daemon/src/terminal.ts";

test("interactive terminal keeps the selected venv and opens a separate PTY when a task changes environment", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "glint-pty-"));
  const prefix = path.join(work, ".venv");
  await mkdir(path.join(prefix, "bin"), { recursive: true });
  let current = "venv:" + prefix;
  const terms = createTerminals(
    async () => ({ task: { cwd: work }, segments: [{ envKey: current }] }),
    async () =>
      current.startsWith("venv:")
        ? {
            key: current,
            valid: true,
            prefix,
            pythonExecutable: path.join(prefix, "bin/python"),
          }
        : { key: current, valid: true, pythonExecutable: "/usr/bin/python3" },
    () => {},
  );
  try {
    const a = await terms.call("terminal.open", { taskId: "t" });
    await terms.call("terminal.write", {
      terminalId: a.terminalId,
      data: process.platform === "win32"
        ? "powershell.exe -NoProfile -Command \"[IO.File]::WriteAllText('selected-prefix.txt',$env:VIRTUAL_ENV)\"\r"
        : "printf '%s' \"$VIRTUAL_ENV\" > selected-prefix.txt\n",
    });
    let actual = "";
    for (let i = 0; i < 100; i++) {
      actual = await readFile(
        path.join(work, "selected-prefix.txt"),
        "utf8",
      ).catch(() => "");
      if (actual) break;
      await delay(50);
    }
    assert.equal(actual, prefix);
    assert.equal(
      (await terms.call("terminal.open", { taskId: "t" })).terminalId,
      a.terminalId,
    );
    current = "python:/usr/bin/python3";
    const b = await terms.call("terminal.open", { taskId: "t" });
    assert.notEqual(b.terminalId, a.terminalId);
    assert.equal(b.envKey, current);
  } finally {
    terms.close();
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("terminal opens for a selected folder before a task exists", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "glint-folder-pty-"));
  const terms = createTerminals(
    async () => { throw Error("A folder terminal must not look up a task"); },
    async () => { throw Error("No custom environment selected"); },
    () => {},
  );
  try {
    const first = await terms.call("terminal.open", { cwd: work });
    const second = await terms.call("terminal.open", { cwd: work });
    assert.equal(first.terminalId, second.terminalId);
    await terms.call("terminal.write", {
      terminalId: first.terminalId,
      data: process.platform === "win32"
        ? "'folder-ready' | Set-Content -NoNewline -Path terminal-ready.txt\r"
        : "printf folder-ready > terminal-ready.txt\n",
    });
    let answer = "";
    for (let attempts = 0; attempts < 100 && !answer; attempts++) {
      answer = await readFile(path.join(work, "terminal-ready.txt"), "utf8").catch(() => "");
      if (!answer) await delay(50);
    }
    assert.equal(answer, "folder-ready");
  } finally {
    terms.close();
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
});
