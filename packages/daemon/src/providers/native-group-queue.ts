import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { NativeGroup } from "./native-groups.ts";

export type GroupingTarget = {
  taskId: string;
  threadId: string;
  cwd: string;
  scope: string;
  group: NativeGroup;
};
type Job = GroupingTarget & { failures: number; nextAt: number | null };
const retries = [5_000, 30_000, 300_000];

function readJob(contents: string): Job {
  const job = JSON.parse(contents);
  if (!job || typeof job.taskId !== "string" || !job.taskId ||
      typeof job.threadId !== "string" || !job.threadId ||
      typeof job.scope !== "string" || !job.scope ||
      typeof job.cwd !== "string" || !isAbsolute(job.cwd) ||
      typeof job.group?.root !== "string" || !isAbsolute(job.group.root) ||
      !["project", "glint"].includes(job.group.mode) ||
      typeof job.group.name !== "string" || typeof job.group.title !== "string" ||
      !Number.isInteger(job.failures) || job.failures < 0 || job.failures > retries.length + 1 ||
      !(job.nextAt === null || Number.isSafeInteger(job.nextAt) && job.nextAt >= 0)) {
    throw Error("Invalid Codex sidebar job");
  }
  return job;
}

export class CodexGroupingQueue {
  private readonly jobs = new Map<string, Job>();
  // A new Codex thread may only be readable by a second client after its first turn.
  // The durable record already exists if the Host exits before that turn settles.
  private readonly firstTurns = new Set<string>();
  private started = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly groupThread: (target: GroupingTarget) => Promise<void>,
    private readonly changed: (taskId: string) => void = () => {},
  ) {}

  private file(threadId: string) {
    return join(this.directory, createHash("sha256").update(threadId).digest("hex") + ".json");
  }

  private save(job: Job) {
    const file = this.file(job.threadId);
    const temporary = file + "." + randomUUID() + ".tmp";
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temporary, JSON.stringify(job), { mode: 0o600, flag: "wx" });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  start() {
    if (this.started) return;
    let names: string[] = [];
    try { names = readdirSync(this.directory); }
    catch (error: any) {
      if (error.code !== "ENOENT") {
        console.warn("Glint could not read pending Codex sidebar jobs:", error.code);
        return;
      }
    }
    for (const name of names.filter(file => /^[a-f0-9]{64}\.json$/.test(file))) {
      try {
        const file = join(this.directory, name);
        const job = readJob(readFileSync(file, "utf8"));
        if (this.file(job.threadId) !== file) throw Error("Invalid Codex sidebar job identity");
        if (!this.jobs.has(job.threadId)) this.jobs.set(job.threadId, job);
      } catch {
        // Preserve an unreadable record; it cannot block unrelated chats or jobs.
        console.warn("Glint could not restore one pending Codex sidebar job.");
      }
    }
    this.started = true;
    this.schedule();
  }

  remember(target: GroupingTarget) {
    this.start();
    if (this.jobs.has(target.threadId)) return;
    const job: Job = { ...target, failures: 0, nextAt: Date.now() };
    this.jobs.set(job.threadId, job);
    this.firstTurns.add(job.threadId);
    try { this.save(job); }
    catch { this.storageFailed(job); }
  }

  ready(threadId: string) {
    if (this.firstTurns.delete(threadId)) this.schedule();
  }

  status(taskId: string) {
    return { failed: Array.from(this.jobs.values()).some(job => job.taskId === taskId && job.nextAt === null) };
  }

  threadStatus(threadId: string): "pending" | "failed" | null {
    const job = this.jobs.get(threadId);
    return job ? job.nextAt === null ? "failed" : "pending" : null;
  }

  retry(taskId: string) {
    this.start();
    for (const job of this.jobs.values()) {
      if (job.taskId !== taskId || job.nextAt !== null) continue;
      job.failures = 0;
      job.nextAt = Date.now();
      try { this.save(job); }
      catch { this.storageFailed(job); }
    }
    this.changed(taskId);
    this.schedule();
    return this.status(taskId);
  }

  private storageFailed(job: Job) {
    // Even if the disk is full, the chat can finish and the user can retry.
    job.nextAt = null;
    this.changed(job.taskId);
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.stopped || this.running) return;
    let next: Job | undefined;
    for (const job of this.jobs.values()) {
      if (job.nextAt === null || this.firstTurns.has(job.threadId)) continue;
      if (!next || job.nextAt < next.nextAt!) next = job;
    }
    if (!next) return;
    const job = next;
    this.timer = setTimeout(() => {
      this.running = this.attempt(job).finally(() => {
        this.running = undefined;
        this.schedule();
      });
    }, Math.max(0, job.nextAt! - Date.now()));
    this.timer.unref();
  }

  private async attempt(job: Job) {
    try {
      await this.groupThread(job);
      rmSync(this.file(job.threadId), { force: true });
      this.jobs.delete(job.threadId);
    } catch {
      const delay = retries[job.failures++];
      job.nextAt = delay === undefined ? null : Date.now() + delay;
      try { this.save(job); }
      catch { this.storageFailed(job); return; }
      if (job.nextAt === null) this.changed(job.taskId);
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
