import { ulid } from "../../../core/src/ulid.ts";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { recognizeLegacyScratch } from "./scratch.ts";
import { createHash, randomUUID } from "node:crypto";
import type { TaskEvent } from "../../../protocol/src/tasks.ts";
import { TaskError } from "../../../protocol/src/tasks.ts";

export const workspaceId = (cwd: string, width = 16) =>
  "ws_" + createHash("sha256").update(cwd).digest("hex").slice(0, width);
export type Row = Record<string, any>;
const schema = `
CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS protections(id TEXT PRIMARY KEY,cwd TEXT NOT NULL UNIQUE,paths TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY,cwd TEXT NOT NULL,title TEXT NOT NULL,goal TEXT NOT NULL,
 activeSegmentId TEXT,lastEventSeq INTEGER NOT NULL DEFAULT 0,contentSeq INTEGER NOT NULL DEFAULT 0,
 lastSeenSeq INTEGER NOT NULL DEFAULT 0,pinned INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,
 createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,
 FOREIGN KEY(id,activeSegmentId) REFERENCES segments(taskId,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE IF NOT EXISTS segments(
 id TEXT PRIMARY KEY,taskId TEXT NOT NULL REFERENCES tasks(id),segmentIndex INTEGER NOT NULL,
 providerId TEXT NOT NULL CHECK(providerId IN ('codex','antigravity','opencode')),config TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('starting','working','paused_approval','stopping','completed','interrupted','failed','status_uncertain')),
 active INTEGER NOT NULL CHECK(active IN(0,1)),vendorSessionId TEXT,vendorTurnId TEXT,
 startedAt TEXT NOT NULL,endedAt TEXT, UNIQUE(taskId,id), UNIQUE(taskId,segmentIndex)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current ON segments(taskId) WHERE active=1;
CREATE TABLE IF NOT EXISTS events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,taskId TEXT NOT NULL REFERENCES tasks(id),
 segmentId TEXT,type TEXT NOT NULL,payload TEXT NOT NULL,ts TEXT NOT NULL,
 FOREIGN KEY(taskId,segmentId) REFERENCES segments(taskId,id)
);
CREATE INDEX IF NOT EXISTS task_events ON events(taskId,seq);
CREATE TRIGGER IF NOT EXISTS immutable_event BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TABLE IF NOT EXISTS approvals(
 id TEXT PRIMARY KEY,taskId TEXT NOT NULL,segmentId TEXT NOT NULL,dispatchId TEXT NOT NULL,
 vendorId TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,detail TEXT NOT NULL,
 decision TEXT,answerText TEXT,createdAt TEXT NOT NULL,decidedAt TEXT,
 FOREIGN KEY(taskId,segmentId) REFERENCES segments(taskId,id),
 UNIQUE(dispatchId,vendorId),FOREIGN KEY(dispatchId) REFERENCES deliveries(id)
);
CREATE TRIGGER IF NOT EXISTS immutable_decision BEFORE UPDATE ON approvals WHEN OLD.decision IS NOT NULL
 BEGIN SELECT RAISE(ABORT,'immutable approval'); END;
CREATE TABLE IF NOT EXISTS handoffs(
 id TEXT PRIMARY KEY,taskId TEXT NOT NULL REFERENCES tasks(id),fromSegmentId TEXT NOT NULL,toSegmentId TEXT,
 state TEXT NOT NULL CHECK(state IN ('draft_preview','cancelled','committed','stale','delivery_uncertain','delivered','rejected')),
 envelope TEXT NOT NULL,digest TEXT NOT NULL,sourceSeq INTEGER NOT NULL,createdAt TEXT NOT NULL,decidedAt TEXT,
 FOREIGN KEY(taskId,fromSegmentId) REFERENCES segments(taskId,id),
 FOREIGN KEY(taskId,toSegmentId) REFERENCES segments(taskId,id)
);
CREATE TRIGGER IF NOT EXISTS frozen_handoff BEFORE UPDATE OF envelope,digest,sourceSeq,fromSegmentId,taskId ON handoffs
 BEGIN SELECT RAISE(ABORT,'frozen handoff'); END;
CREATE TABLE IF NOT EXISTS deliveries(
 id TEXT PRIMARY KEY,taskId TEXT NOT NULL,segmentId TEXT NOT NULL,handoffId TEXT UNIQUE REFERENCES handoffs(id),
 state TEXT NOT NULL CHECK(state IN ('pending','dispatching','delivered','rejected','uncertain')),
 envelope TEXT NOT NULL,vendorSessionId TEXT,vendorTurnId TEXT,createdAt TEXT NOT NULL,
 FOREIGN KEY(taskId,segmentId) REFERENCES segments(taskId,id)
);
CREATE TABLE IF NOT EXISTS queued_prompts(
 orderId INTEGER PRIMARY KEY AUTOINCREMENT,dispatchId TEXT NOT NULL UNIQUE REFERENCES deliveries(id),
 segmentId TEXT NOT NULL REFERENCES segments(id)
);
CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);
`;

export function openStore(
  dataDir: string,
  publish?: (event: TaskEvent) => void,
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "host.sqlite");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA temp_store=MEMORY",
  );
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const schemaVersion = 5;
  if (version > schemaVersion) {
    db.close();
    throw new TaskError("ERR_STORE_VERSION", "此状态库来自更新的 Glint 版本。");
  }
  if (version < schemaVersion) {
    try {
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
          )
          .get()
      ) {
        const backupDir = join(dataDir, "backups");
        mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const backupPath = join(
          backupDir,
          "host-v" + version + "-" + randomUUID() + ".sqlite",
        );
        db.prepare("VACUUM INTO ?").run(backupPath);
        chmodSync(backupPath, 0o600);
        const backup = new DatabaseSync(backupPath, { readOnly: true });
        try {
          if (
            backup.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
            Number(
              backup.prepare("PRAGMA user_version").get()?.user_version,
            ) !== version
          )
            throw new Error("迁移前备份核验失败。");
        } finally {
          backup.close();
        }
      }
      db.exec("BEGIN IMMEDIATE");
      if (version < 2) {
        db.exec(schema);
        db.exec(`
        CREATE TABLE workspaces(id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, displayName TEXT NOT NULL,
          isGitRepo INTEGER NOT NULL DEFAULT 0, defaultProfileId TEXT NOT NULL DEFAULT 'general', defaultProviderId TEXT,
          defaultEnvKey TEXT, paths TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(paths)),
          pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, lastOpenedAt TEXT NOT NULL);
        ALTER TABLE tasks ADD COLUMN workspaceId TEXT REFERENCES workspaces(id);
        ALTER TABLE events ADD COLUMN v INTEGER NOT NULL DEFAULT 1 CHECK(v>=1);
        ALTER TABLE approvals ADD COLUMN scopeKey TEXT;
        CREATE INDEX pending_approvals ON approvals(taskId, createdAt) WHERE decision IS NULL;
        CREATE INDEX scoped_grants ON approvals(segmentId,scopeKey) WHERE decision IN ('allow_session','allow_task');
        CREATE INDEX inbox_order ON tasks(archived,pinned DESC,updatedAt DESC);
        CREATE INDEX task_workspace ON tasks(workspaceId,updatedAt DESC);
        CREATE TRIGGER immutable_event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
      `);
        const upsert = db.prepare(
          "INSERT OR IGNORE INTO workspaces(id,cwd,displayName,paths,createdAt,lastOpenedAt) VALUES(?,?,?,?,?,?)",
        );
        for (const row of db
          .prepare("SELECT cwd FROM protections UNION SELECT cwd FROM tasks")
          .all()) {
          const cwd = String(row.cwd),
            id = workspaceId(cwd, 24);
          const old = db
            .prepare("SELECT paths FROM protections WHERE cwd=?")
            .get(cwd);
          const bounds = db
            .prepare(
              "SELECT MIN(createdAt) first,MAX(updatedAt) last FROM tasks WHERE cwd=?",
            )
            .get(cwd);
          const stamp = new Date().toISOString();
          upsert.run(
            id,
            cwd,
            basename(cwd) || cwd,
            old?.paths || "[]",
            bounds?.first || stamp,
            bounds?.last || stamp,
          );
          db.prepare("UPDATE tasks SET workspaceId=? WHERE cwd=?").run(id, cwd);
        }
        db.exec("DROP TABLE protections");
        for (const [table, fields] of Object.entries({
          events: ["payload"],
          segments: ["config"],
          approvals: ["detail"],
          handoffs: ["envelope"],
          deliveries: ["envelope"],
          commands: ["result"],
        })) {
          const condition = fields
            .map((key) => "NOT json_valid(NEW." + key + ")")
            .join(" OR ");
          for (const op of ["INSERT", "UPDATE"])
            db.exec(
              "CREATE TRIGGER valid_" +
                table +
                "_" +
                op +
                " BEFORE " +
                op +
                " ON " +
                table +
                " WHEN " +
                condition +
                " BEGIN SELECT RAISE(ABORT,'invalid JSON'); END;",
            );
        }
      }
      if (version < 3)
        db.exec(`
        ALTER TABLE tasks ADD COLUMN archiveVersion INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE workspaces ADD COLUMN archiveVersion INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX task_archived_workspace ON tasks(archived,workspaceId,pinned DESC,updatedAt DESC);
        CREATE TABLE branches(
          id TEXT PRIMARY KEY,taskId TEXT NOT NULL REFERENCES tasks(id),providerId TEXT NOT NULL,modelId TEXT,
          storageScopeId TEXT NOT NULL,config TEXT NOT NULL CHECK(json_valid(config)),vendorSessionId TEXT,
          health TEXT NOT NULL CHECK(health IN ('new','healthy','unknown','unavailable','uncertain')),
          revision INTEGER NOT NULL DEFAULT 0,lastUsedSeq INTEGER NOT NULL DEFAULT 0,
          lastSeenSeq INTEGER NOT NULL DEFAULT 0,lastSegmentId TEXT,createdAt TEXT NOT NULL
        );
        CREATE INDEX branch_native_identity ON branches(providerId,vendorSessionId) WHERE vendorSessionId IS NOT NULL;
        CREATE INDEX task_model_branches ON branches(taskId,providerId,modelId,lastUsedSeq DESC);
        ALTER TABLE segments ADD COLUMN branchId TEXT REFERENCES branches(id);
        CREATE INDEX segments_branch ON segments(branchId);
        CREATE TABLE referenceSnapshots(id TEXT PRIMARY KEY,sourceTaskId TEXT NOT NULL REFERENCES tasks(id),
          sourceSeq INTEGER NOT NULL,envelope TEXT NOT NULL CHECK(json_valid(envelope)),digest TEXT NOT NULL,createdAt TEXT NOT NULL);
        CREATE TRIGGER immutable_reference BEFORE UPDATE ON referenceSnapshots BEGIN SELECT RAISE(ABORT,'immutable reference'); END;
        INSERT INTO branches(id,taskId,providerId,modelId,storageScopeId,config,vendorSessionId,health,lastUsedSeq,lastSeenSeq,lastSegmentId,createdAt)
          SELECT s.id,s.taskId,s.providerId,json_extract(s.config,'$.modelId'),s.id,CASE WHEN s.providerId='codex' AND s.vendorSessionId IS NOT NULL THEN json_set(s.config,'$.nativeStorageRoute','legacy_codex') ELSE s.config END,s.vendorSessionId,
            CASE WHEN s.status='status_uncertain' THEN 'uncertain' WHEN s.vendorSessionId IS NULL THEN 'unavailable'
              ELSE 'unknown' END,
            COALESCE((SELECT MAX(seq) FROM events e WHERE e.taskId=s.taskId AND e.segmentId=s.id AND e.type='delivery.received'),0),
            COALESCE((SELECT MAX(seq) FROM events e WHERE e.taskId=s.taskId AND e.segmentId=s.id AND e.type='agent.message'),0),
            s.id,s.startedAt FROM segments s;
        UPDATE segments SET branchId=id;
        CREATE TRIGGER owned_segment_branch BEFORE INSERT ON segments WHEN NEW.branchId IS NOT NULL AND
          NOT EXISTS(SELECT 1 FROM branches WHERE id=NEW.branchId AND taskId=NEW.taskId)
          BEGIN SELECT RAISE(ABORT,'branch ownership mismatch'); END;
      `);
      if (version < 4)
        db.exec(`
        CREATE TABLE IF NOT EXISTS parallelGroups(
          id TEXT PRIMARY KEY,sourceTaskId TEXT NOT NULL REFERENCES tasks(id),workspaceId TEXT NOT NULL REFERENCES workspaces(id),
          setup TEXT NOT NULL CHECK(setup IN ('preparing','failed','draft','confirmed','closed')),mode TEXT NOT NULL CHECK(mode IN ('review','write')),
          title TEXT NOT NULL,referenceId TEXT REFERENCES referenceSnapshots(id),
          envelope TEXT NOT NULL CHECK(json_valid(envelope)),digest TEXT NOT NULL,createdAt TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS parallel_source ON parallelGroups(sourceTaskId,createdAt);
        CREATE INDEX IF NOT EXISTS parallel_workspace ON parallelGroups(workspaceId,createdAt);
        CREATE TABLE IF NOT EXISTS parallelMembers(
          id TEXT PRIMARY KEY,groupId TEXT NOT NULL REFERENCES parallelGroups(id),position INTEGER NOT NULL,
          providerId TEXT NOT NULL,modelId TEXT NOT NULL,prompt TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('draft','ready','awaiting_manual','starting','bound','failed','stopped','sealed')),
          taskId TEXT UNIQUE REFERENCES tasks(id),segmentId TEXT REFERENCES segments(id),dispatchId TEXT UNIQUE REFERENCES deliveries(id),
          cwd TEXT NOT NULL,protectedPaths TEXT NOT NULL CHECK(json_valid(protectedPaths)),
          errorCode TEXT,errorMessage TEXT,manualText TEXT,manualEventId TEXT REFERENCES events(id),UNIQUE(groupId,position)
        );
        CREATE INDEX IF NOT EXISTS parallel_member_group ON parallelMembers(groupId,position);
        CREATE TABLE IF NOT EXISTS parallelSelections(
          groupId TEXT NOT NULL REFERENCES parallelGroups(id),memberId TEXT NOT NULL REFERENCES parallelMembers(id),
          eventId TEXT NOT NULL REFERENCES events(id),sourceEventId TEXT NOT NULL REFERENCES events(id),
          startOffset INTEGER NOT NULL,endOffset INTEGER NOT NULL,
          PRIMARY KEY(groupId,memberId,eventId,startOffset,endOffset)
        );
      `);
      if (version < 5) {
        db.exec("ALTER TABLE workspaces ADD COLUMN isScratch INTEGER NOT NULL DEFAULT 0 CHECK(isScratch IN (0,1))");
        recognizeLegacyScratch(db, join(dirname(dataDir), "drafts"));
      }
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("状态库含有不一致的关联记录。");
      db.exec("PRAGMA user_version = " + schemaVersion + "; COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      db.close();
      throw error;
    }
  }
  const all = (s: string, ...args: any[]): Row[] => db.prepare(s).all(...args);
  const get = (s: string, ...args: any[]): Row | undefined =>
    db.prepare(s).get(...args);
  const run = (s: string, ...args: any[]) => db.prepare(s).run(...args);
  run("INSERT OR IGNORE INTO metadata VALUES ('hostId',?)", randomUUID());
  const hostId = String(
    get("SELECT value FROM metadata WHERE key='hostId'")!.value,
  );
  function required(
    table:
      | "tasks"
      | "segments"
      | "approvals"
      | "handoffs"
      | "deliveries"
      | "branches"
      | "referenceSnapshots",
    id: string,
  ): Row {
    const row = get("SELECT * FROM " + table + " WHERE id=?", id);
    if (!row)
      throw new TaskError("ERR_NOT_FOUND", "记录不存在或属于其他主机。");
    return row;
  }
  let pending: TaskEvent[] | undefined;
  function transaction<T>(fn: () => T): T {
    if (pending) return fn();
    db.exec("BEGIN IMMEDIATE");
    pending = [];
    let result: T;
    try {
      result = fn();
      db.exec("COMMIT");
    } catch (error) {
      pending = undefined;
      try {
        db.exec("ROLLBACK");
      } catch {
        /* SQLite may have already rolled back on IO/constraint/full errors. */
      }
      throw error;
    }
    const committed = pending;
    pending = undefined;
    for (const ev of committed) {
      try {
        publish?.(ev);
      } catch {
        /* Disconnected subscribers recover by sequence. */
      }
    }
    return result;
  }
  function append(
    taskId: string,
    segmentId: string | null,
    type: string,
    payload: Record<string, any> = {},
    changesContent = true,
    touchActivity = true,
  ) {
    if (!pending)
      throw new Error("An event must be committed within a transaction");
    const id = ulid(),
      ts = new Date().toISOString();
    const seq = Number(
      run(
        "INSERT INTO events(id,taskId,segmentId,type,payload,ts) VALUES(?,?,?,?,?,?)",
        id,
        taskId,
        segmentId,
        type,
        JSON.stringify(payload),
        ts,
      ).lastInsertRowid,
    );
    run(
      "UPDATE tasks SET updatedAt=CASE WHEN ? THEN ? ELSE updatedAt END,lastEventSeq=?,contentSeq=CASE WHEN ? THEN ? ELSE contentSeq END WHERE id=?",
      touchActivity ? 1 : 0,
      ts,
      seq,
      changesContent ? 1 : 0,
      seq,
      taskId,
    );
    const event = {
      hostId,
      id,
      seq,
      ts,
      taskId,
      segmentId,
      type,
      payload,
      v: 1,
    };
    pending.push(event);
    return event;
  }
  return { db, all, get, run, hostId, required, transaction, append };
}
