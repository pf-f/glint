import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

export function hostLog(home: string, action: "started" | "stopping" | "failed", error?: unknown) {
  const dir = path.join(home, "logs");
  const file = path.join(dir, "daemon.log");
  // Persist operational codes only. Filesystem paths, provider messages and environments stay out.
  const raw = (error as NodeJS.ErrnoException | undefined)?.code;
  const code = typeof raw === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(raw) ? raw : undefined;
  const line = JSON.stringify({ at: new Date().toISOString(), action, pid: process.pid, code }) + "\n";
  mkdirSync(dir, { mode: 0o700, recursive: true });
  if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > 10 * 1024 * 1024) {
    if (existsSync(file + ".1")) renameSync(file + ".1", file + ".2");
    renameSync(file, file + ".1");
  }
  appendFileSync(file, line, { mode: 0o600 });
}
