import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ActivationArguments, BrowserWindow } from "electron";

export type TaskTarget = { hostId: string; taskId: string; focusApproval: boolean };
type Entry = TaskTarget & { id: string };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const capacity = 128;

export function revealWindow(win: Pick<BrowserWindow, "isMinimized" | "restore" | "show" | "focus">) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// On a cold launch or reload, the click can arrive before the renderer
// subscribes. Only the most recent selection should steal focus at startup.
export class TaskNavigation {
  private pending?: TaskTarget;
  private ready = false;
  constructor(private readonly deliver: (target: TaskTarget) => void) {}

  reset() {
    this.ready = false;
  }

  subscribe() {
    this.ready = true;
    if (this.pending) {
      const target = this.pending;
      this.pending = undefined;
      this.deliver(target);
    }
  }

  select(target: TaskTarget) {
    if (this.ready) this.deliver(target);
    else this.pending = target;
  }
}

// Notification Center can outlive the banner, its JS instance and the app.
// Store only opaque identifiers in the current desktop profile. Never use a
// host, task, path or command supplied by a Windows activation.
export class WindowsTaskToasts {
  private readonly entries = new Map<string, Entry>();
  private readonly file: string;
  private saving = Promise.resolve();
  private revision = 0;

  constructor(data: string, private readonly open: (target: TaskTarget) => void) {
    this.file = path.join(data, "desktop-index", "toast-targets.json");
  }

  async restore() {
    try {
      const entries = JSON.parse(await readFile(this.file, "utf8"));
      if (!Array.isArray(entries)) return;
      for (const row of entries.slice(-capacity)) {
        if (typeof row?.id !== "string" || !uuid.test(row.id) ||
            typeof row.hostId !== "string" || !(row.hostId === "local" || uuid.test(row.hostId)) ||
            typeof row.taskId !== "string" || !/^[0-9A-Z]{26}$/.test(row.taskId) ||
            typeof row.focusApproval !== "boolean") continue;
        const { id, hostId, taskId, focusApproval } = row;
        this.entries.set(id, { id, hostId, taskId, focusApproval });
      }
    } catch { /* A missing or damaged cache must not prevent startup. */ }
  }

  private save() {
    const revision = ++this.revision;
    this.saving = this.saving.then(async () => {
      if (revision !== this.revision) return;
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(this.file + ".tmp", JSON.stringify([...this.entries.values()]), { mode: 0o600 });
      await rename(this.file + ".tmp", this.file);
    }).catch(() => {}); // Live clicks still work on a read-only profile.
    return this.saving;
  }

  remember(id: string, { hostId, taskId, focusApproval }: TaskTarget) {
    this.entries.set(id, { id, hostId, taskId, focusApproval });
    if (this.entries.size > capacity) this.entries.delete(this.entries.keys().next().value!);
    return this.save();
  }

  forget(id: string) {
    if (this.entries.delete(id)) return this.save();
  }

  activate(details: Pick<ActivationArguments, "type" | "arguments">) {
    if (details.type !== "click" || typeof details.arguments !== "string") return;
    const prefix = "type=click&tag=";
    if (!details.arguments.startsWith(prefix)) return;
    return this.click(details.arguments.slice(prefix.length));
  }

  click(id: string) {
    const target = this.entries.get(id);
    if (!target) return;
    // Both handleActivation and the instance's click may fire for one gesture.
    const saved = this.forget(id);
    const { hostId, taskId, focusApproval } = target;
    this.open({ hostId, taskId, focusApproval });
    return saved;
  }
}
