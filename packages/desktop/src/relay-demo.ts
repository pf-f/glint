import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { digest, stable } from "../../core/src/handoff.ts";
import { openStore, workspaceId } from "../../daemon/src/tasks/store.ts";

const taskId = "glint-demo-orders-v1";
const goal = "检查 input.csv 里的订单编号，把每个编号的出现次数写入表格，再核对重复项。";
const turns = [
  { providerId: "codex", prompt: goal, reply: "表里有 4 笔订单。先按编号计数，再用原表核对重复项。" },
  { providerId: "antigravity", output: "counts.tsv", prompt: "按订单编号计数，保存为 counts.tsv。",
    reply: "计数表已保存到 [counts.tsv](counts.tsv)。**S02** 出现两次，S01 和 S03 各出现一次。" },
  { providerId: "opencode", output: "report.md", prompt: "核对计数表和原始订单，把重复项写入报告。",
    reply: "已核对两张表。第 2、3 笔订单的编号都是 **S02**，详见 [report.md](report.md)。" },
  { providerId: "codex", prompt: "请复核最后的结论，并给出表格和报告。",
    reply: "4 笔订单中有 **3 个不同编号**。建议核对 S02 对应的两笔订单。\n\n[计数表](counts.tsv) · [核对报告](report.md)" },
];
const files = {
  "input.csv": "订单编号\nS01\nS02\nS02\nS03\n",
  "counts.tsv": "订单编号\t出现次数\nS01\t1\nS02\t2\nS03\t1\n",
  "report.md": "# 订单核对\n\n4 笔订单中有 3 个不同编号。S02 出现两次，分别在第 2、3 笔订单。\n",
};

function createSample(staging: string, cwd: string) {
  const workspace = join(staging, "workspace");
  mkdirSync(workspace);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(workspace, name), content);

  const { db, transaction, run, append } = openStore(join(staging, "state"));
  const now = new Date().toISOString();
  const project = workspaceId(cwd);
  try {
    transaction(() => {
      run("INSERT INTO metadata VALUES ('replayTaskId',?)", taskId);
      run("INSERT INTO workspaces(id,cwd,displayName,createdAt,lastOpenedAt) VALUES(?,?,?,?,?)",
        project, cwd, "订单核对", now, now);
      run("INSERT INTO tasks(id,cwd,title,goal,workspaceId,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)",
        taskId, cwd, "查找重复订单", goal, project, now, now);
      let sourceSeq = 0;
      for (const [index, turn] of turns.entries()) {
        const segmentId = "segment-" + index;
        const dispatchId = "delivery-" + index;
        const launch = { providerId: turn.providerId, profileId: "general", permissionMode: turn.output ? "workspace_auto" : "read_only" };
        const previous = turns[index - 1];
        const handoffId = previous ? "handoff-" + index : null;
        const sourceSegmentId = previous ? "segment-" + (index - 1) : null;
        const compiledPrompt = previous ? [goal, previous.reply, turn.prompt].join("\n\n") : goal;
        const envelope = stable({
          launch, compiledPrompt, sourceSegmentId, sourceSeq,
          branch: { id: "demo-" + turn.providerId, mode: index === 3 ? "resume" : "new" },
          visibility: { workspace: "订单核对", history: "只读示例" },
        });
        run(`INSERT INTO segments(id,taskId,segmentIndex,providerId,config,status,active,startedAt,endedAt)
          VALUES(?,?,?,?,?,'completed',?,?,?)`,
          segmentId, taskId, index + 1, turn.providerId, stable(launch), Number(index === turns.length - 1), now, now);
        if (handoffId) {
          run(`INSERT INTO handoffs(id,taskId,fromSegmentId,toSegmentId,state,envelope,digest,sourceSeq,createdAt,decidedAt)
            VALUES(?,?,?,?,'delivered',?,?,?,?,?)`,
            handoffId, taskId, sourceSegmentId, segmentId, envelope, digest(envelope), sourceSeq, now, now);
          append(taskId, segmentId, "handoff.committed", { handoffId, fromProvider: previous.providerId, toProvider: turn.providerId });
        } else {
          append(taskId, segmentId, "segment.started", { providerId: turn.providerId });
        }
        run(`INSERT INTO deliveries(id,taskId,segmentId,handoffId,state,envelope,createdAt)
          VALUES(?,?,?,?,'delivered',?,?)`, dispatchId, taskId, segmentId, handoffId, envelope, now);
        append(taskId, segmentId, "user.message", { dispatchId, handoffId, text: compiledPrompt });
        sourceSeq = append(taskId, segmentId, "agent.message", {
          dispatchId, text: turn.reply, touchedFiles: turn.output ? [turn.output] : [],
        }).seq;
      }
      run("UPDATE tasks SET activeSegmentId=?,lastSeenSeq=lastEventSeq WHERE id=?", "segment-" + (turns.length - 1), taskId);
    });
  } finally {
    db.close();
  }
}

// Publish the workspace and its read-only marker together. Never seed an
// existing user profile, even when GLINT_DEMO_HOME points at one.
export function prepareDemo(destination: string) {
  const parent = dirname(resolve(destination));
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const home = join(realpathSync(parent), basename(resolve(destination)));
  const cwd = join(home, "workspace");
  if (!existsSync(home)) {
    const staging = mkdtempSync(join(dirname(home), ".glint-demo-"));
    try {
      createSample(staging, cwd);
      try {
        renameSync(staging, home);
      } catch (error) {
        if (!existsSync(home)) throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  const db = new DatabaseSync(join(home, "state", "host.sqlite"), { readOnly: true });
  try {
    const id = db.prepare("SELECT value FROM metadata WHERE key='replayTaskId'").get()?.value;
    if (id !== taskId || db.prepare("SELECT cwd FROM tasks WHERE id=?").get(taskId)?.cwd !== cwd)
      throw Error("请选择独立的示例目录。");
  } finally {
    db.close();
  }
}
