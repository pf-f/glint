import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  readdir,
  realpath,
  stat,
  open,
  readFile,
  writeFile,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "csv-parse";
import { DatabaseSync } from "node:sqlite";

const exec = promisify(execFile);
const KiB = 1024,
  MiB = 1024 * KiB;
const media: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};
const binary = new Set([
  ".bam",
  ".h5ad",
  ".rds",
  ".fastq",
  ".gz",
  ".h5",
  ".zip",
  ".dmg",
  ".exe",
  ".sqlite",
  ".bin",
  ".parquet",
]);
const compare = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });
export async function inside(root: string, input: string) {
  const base = await realpath(root),
    target = await realpath(path.resolve(base, input || "."));
  const rel = path.relative(base, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
    throw Error("ERR_PATH_OUTSIDE_WORKSPACE");
  return target;
}
async function bytes(file: string, at: number, length: number) {
  const h = await open(file, "r");
  try {
    const data = Buffer.alloc(length);
    const { bytesRead } = await h.read(data, 0, length, at);
    return data.subarray(0, bytesRead);
  } finally {
    await h.close();
  }
}
function tableSource(file: string) {
  const source = createReadStream(file);
  const parser = parse({
    bom: true,
    delimiter: path.extname(file).toLowerCase() === ".tsv" ? "\t" : ",",
    relax_column_count: true,
    skip_empty_lines: true,
    max_record_size: MiB,
  });
  source.on("error", (err) => parser.destroy(err));
  parser.on("close", () => source.destroy());
  return source.pipe(parser);
}
const ignore = new Set([".git", ".glint", "node_modules", ".venv"]);
async function snapshot(root: string) {
  const out: Record<string, string> = {};
  const stack = [root];
  let count = 0,
    partial = false;
  while (stack.length && !partial) {
    const dir = stack.pop()!;
    const rows = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const filePaths: string[] = [];
    for (const e of rows) {
      if (ignore.has(e.name) || e.isSymbolicLink()) continue;
      if (++count > 20000) {
        partial = true;
        break;
      }
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (e.isFile()) filePaths.push(abs);
    }
    for (let i = 0; i < filePaths.length; i += 32) {
      const batch = filePaths.slice(i, i + 32);
      const stats = await Promise.all(batch.map((abs) => stat(abs).catch(() => null)));
      for (let j = 0; j < batch.length; j++) {
        const s = stats[j];
        if (s) out[path.relative(root, batch[j])] = s.size + ":" + s.mtimeMs;
      }
    }
  }
  return { files: out, partial };
}
export function createFiles(
  dataDir: string,
  taskLocation: (id: string) => Promise<string | {cwd:string;projectCwd:string}>,
) {
  const indices = new Map<string, Promise<void>>(),
    baselineWrites = new Map<string, Promise<void>>();
  const cache = path.join(dataDir, "tables"),
    baselines = path.join(dataDir, "baselines");
  const safeKey = (key: string) =>
    createHash("sha256").update(key).digest("hex");
  async function location(id:string) {
    const value=await taskLocation(id);
    return typeof value==="string" ? {cwd:value,projectCwd:value} : value;
  }
  const baselineKey=(id:string,cwd:string)=>safeKey(JSON.stringify([id,cwd]));
  let indexQueue = Promise.resolve();
  async function pruneIndices(keep: string) {
    const candidates = await Promise.all(
      (await readdir(cache))
        .filter((n) => n.endsWith(".sqlite"))
        .map(async (n) => {
          const file = path.join(cache, n);
          const s = await stat(file).catch(() => null);
          return { file, bytes: s?.size || 0, mtime: s?.mtimeMs || 0 };
        }),
    );
    candidates.sort(
      (a, b) =>
        Number(b.file === keep) - Number(a.file === keep) || b.mtime - a.mtime,
    );
    let bytes = 0;
    for (const [i, c] of candidates.entries()) {
      bytes += c.bytes;
      if (c.file !== keep && (i >= 8 || bytes > 512 * MiB))
        await rm(c.file, { force: true });
    }
  }
  async function begin(taskId: string, cwd: string) {
    const key=baselineKey(taskId,cwd);
    const job = (async () => {
      await mkdir(baselines, { recursive: true, mode: 0o700 });
      const file = path.join(baselines, key + ".json");
      if ((await location(taskId)).projectCwd===cwd && await stat(path.join(baselines,safeKey(taskId)+".json")).catch(()=>null)) return;
      if (await stat(file).catch(() => null)) return;
      await writeFile(file, JSON.stringify(await snapshot(cwd)), {
        flag: "wx",
        mode: 0o600,
      }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
      });
    })();
    baselineWrites.set(key, job);
    try {
      await job;
    } finally {
      if (baselineWrites.get(key)===job) baselineWrites.delete(key);
    }
  }
  async function table(file: string, size: number, mtime: number, p: any) {
    const offset = Math.max(0, Math.trunc(Number(p.csvOffset) || 0)),
      limit = Math.max(1, Math.min(200, Math.trunc(Number(p.csvLimit) || 200)));
    const dbFile = path.join(
      cache,
      safeKey(JSON.stringify([file, size, mtime])) + ".sqlite",
    );
    const needsIndex =
      p.sortColumn !== undefined || p.requireTotal === true || offset > 100000;
    if (needsIndex && !indices.has(dbFile)) {
      const work = indexQueue.then(async () => {
        await mkdir(cache, { recursive: true, mode: 0o700 });
        if (await stat(dbFile).catch(() => null)) return;
        const tmp = dbFile + "." + randomUUID(),
          db = new DatabaseSync(tmp);
        try {
          db.exec(
            "PRAGMA journal_mode=OFF; PRAGMA max_page_count=262144; CREATE TABLE rows (i INTEGER PRIMARY KEY, cells TEXT NOT NULL); BEGIN",
          );
          const ins = db.prepare("INSERT INTO rows VALUES (?,?)");
          let i = 0;
          for await (const cells of tableSource(file)) {
            ins.run(i++, JSON.stringify(cells));
            if (i % 1000 === 0) await new Promise((r) => setImmediate(r));
          }
          db.exec("COMMIT");
          const s = await stat(file);
          if (s.size !== size || s.mtimeMs !== mtime)
            throw Error("ERR_FILE_CHANGED");
          db.close();
          await rename(tmp, dbFile);
          await pruneIndices(dbFile);
        } catch (e) {
          try {
            db.close();
          } catch {}
          await rm(tmp, { force: true });
          throw e;
        }
      });
      indices.set(dbFile, work);
      indexQueue = work.catch(() => {});
      void work.finally(() => indices.delete(dbFile)).catch(() => {});
    }
    if (needsIndex || (await stat(dbFile).catch(() => null))) {
      await indices.get(dbFile);
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const colRow = db.prepare("SELECT cells FROM rows WHERE i=0").get();
        const columns: string[] = colRow
          ? JSON.parse(String(colRow.cells))
          : [];
        let order = "i";
        if (p.sortColumn !== undefined) {
          const col = Number(p.sortColumn);
          if (!Number.isInteger(col) || col < 0 || col >= columns.length)
            throw Error("ERR_INVALID_COLUMN");
          const k = "json_extract(cells, '$[" + col + "]')",
            dir = p.sortDescending ? "DESC" : "ASC";
          db.function("cell_sort", { deterministic: true }, (value) => {
            const str = String(value ?? "");
            return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(
              str.trim(),
            ) && Number.isFinite(Number(str))
              ? Number(str)
              : str;
          });
          order = "cell_sort(" + k + ") COLLATE NOCASE " + dir + ", i";
        }
        const totalRows = Number(
          db.prepare("SELECT count(*) AS n FROM rows WHERE i>0").get()!.n,
        );
        const rows: string[][] = [];
        let budget = 0;
        for (const row of db
          .prepare(
            "SELECT cells FROM rows WHERE i>0 ORDER BY " +
              order +
              " LIMIT ? OFFSET ?",
          )
          .iterate(limit, offset)) {
          const cells = String(row.cells);
          if (budget + Buffer.byteLength(cells) > 5 * MiB) break;
          budget += Buffer.byteLength(cells);
          rows.push(JSON.parse(cells));
        }
        return {
          columns,
          rows,
          totalRows,
          hasMore: offset + rows.length < totalRows,
        };
      } finally {
        db.close();
      }
    }
    const rows: string[][] = [];
    let columns: string[] = [],
      i = -1,
      budget = 0,
      hasMore = false;
    for await (const record of tableSource(file)) {
      if (i < 0) columns = record;
      else if (i >= offset) {
        const len = Buffer.byteLength(JSON.stringify(record));
        if (rows.length >= limit || budget + len > 5 * MiB) {
          hasMore = true;
          break;
        }
        budget += len;
        rows.push(record);
      }
      i++;
    }
    return {
      columns,
      rows,
      hasMore,
      totalRows: hasMore ? null : Math.max(i, 0),
    };
  }
  async function call(method: string, p: any) {
    if (method === "fs.listDir") {
      const taskPath = p.taskId ? (await location(p.taskId)).cwd : null;
      const dir = taskPath
        ? await inside(taskPath, p.dirPath || ".")
        : await realpath(path.resolve(p.dirPath || os.homedir()));
      const root = taskPath
        ? await realpath(taskPath)
        : path.parse(dir).root;
      const rows = (await readdir(dir, { withFileTypes: true }))
        .filter(
          (e) =>
            (p.showHidden || !e.name.startsWith(".")) && !e.isSymbolicLink(),
        )
        .sort(
          (a, b) =>
            Number(b.isDirectory()) - Number(a.isDirectory()) ||
            compare(a.name, b.name),
        );
      const entries = await Promise.all(
        rows.slice(0, 1500).map(async (e) => {
          const abs = path.join(dir, e.name),
            s = await stat(abs).catch(() => null);
          return {
            name: e.name,
            path: abs,
            kind: e.isDirectory() ? "dir" : "file",
            size: s?.size || 0,
            mtimeMs: s?.mtimeMs || 0,
          };
        }),
      );
      return {
        currentPath: dir,
        parentPath: dir === root ? null : path.dirname(dir),
        entries,
        truncated: rows.length > entries.length,
        isGitRepo: !!(await stat(path.join(dir, ".git")).catch(() => null)),
      };
    }
    if (!p.taskId) throw Error("ERR_TASK_REQUIRED");
    const {cwd,projectCwd} = await location(p.taskId);
    if (method === "fs.search") {
      const query = String(p.query || "")
          .toLocaleLowerCase()
          .trim(),
        limit = Math.max(1, Math.min(120, Number(p.limit) || 80));
      const entries: Array<{ name: string; path: string; kind: string }> = [];
      const dirs = [cwd];
      let scanned = 0;
      if (!query) return { entries, truncated: false, scanned };
      while (dirs.length && entries.length < limit && scanned < 15000) {
        const dir = dirs.shift()!;
        for (const e of await readdir(dir, { withFileTypes: true }).catch(
          () => [],
        )) {
          if (
            e.isSymbolicLink() ||
            e.name.startsWith(".") ||
            ignore.has(e.name)
          )
            continue;
          const abs = path.join(dir, e.name);
          scanned++;
          if (e.isDirectory()) dirs.push(abs);
          if (path.relative(cwd, abs).toLocaleLowerCase().includes(query))
            entries.push({
              name: e.name,
              path: abs,
              kind: e.isDirectory() ? "dir" : "file",
            });
          if (entries.length >= limit || scanned >= 15000) break;
        }
      }
      return {
        entries,
        truncated: entries.length >= limit || scanned >= 15000,
        scanned,
      };
    }
    if (method === "fs.gitDiff" || method === "fs.changedFiles") {
      const git = async (...args: string[]) =>
        (
          await exec(
            "git",
            ["-C", cwd, "-c", "core.quotepath=false", ...args],
            {
              maxBuffer: 5 * MiB,
              timeout: 12000,
              env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
            },
          )
        ).stdout;
      let top = "";
      let isGitRepo = false;
      if (method === "fs.gitDiff") {
        try {
          top = (await git("rev-parse", "--show-toplevel")).trim();
          isGitRepo = !!top;
        } catch {
          isGitRepo = false;
        }
      }
      if (!isGitRepo || method === "fs.changedFiles") {
        const key=baselineKey(p.taskId,cwd);
        await baselineWrites.get(key);
        const original = await readFile(path.join(baselines,key+".json"),"utf8")
          .catch(e=>{
            if(e.code!=="ENOENT" || cwd!==projectCwd) throw e;
            return readFile(path.join(baselines,safeKey(p.taskId)+".json"),"utf8");
          })
          .then(JSON.parse)
          .catch(() => null);
        if (!original)
          return { isGitRepo: false, files: [], baselineAvailable: false };
        const current = await snapshot(cwd);
        return {
          isGitRepo: false,
          baselineAvailable: true,
          partial: original.partial || current.partial,
          files: [
            ...new Set([
              ...Object.keys(original.files),
              ...Object.keys(current.files),
            ]),
          ]
            .filter((k) => original.files[k] !== current.files[k])
            .map((k) => ({
              path: k,
              status: !original.files[k] ? "A" : !current.files[k] ? "D" : "M",
              patch: "",
              additions: 0,
              deletions: 0,
            })),
        };
      }
      const [raw, branchRaw, hasHead] = await Promise.all([
        git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", "."),
        git("branch", "--show-current").catch(() => ""),
        git("rev-parse", "--verify", "HEAD").then(() => true, () => false),
      ]);
      const branch = branchRaw.trim();
      const entries = raw.split("\0").filter(Boolean).slice(0, 150);
      const files: Array<{
        path: string;
        status: string;
        patch: string;
        additions: number;
        deletions: number;
      }> = new Array(entries.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < entries.length) {
          const idx = cursor++;
          const entry = entries[idx];
          const file = entry.slice(3);
          let patchText = "";
          try {
            const target = path.join(top, file);
            if (!entry.startsWith("??")) {
              patchText = hasHead
                ? await git("diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", target)
                : (await git("diff", "--cached", "--no-ext-diff", "--", target)) +
                  (await git("diff", "--no-ext-diff", "--", target));
            } else {
              const safe = await inside(cwd, target);
              const s = await stat(safe);
              if (s.isFile() && s.size < 512 * KiB) {
                const text = await readFile(safe, "utf8");
                if (!text.includes("\0"))
                  patchText = text
                    .split("\n")
                    .map((line) => "+" + line)
                    .join("\n");
              }
            }
          } catch {
            /* Listing remains useful for unreadable changes. */
          }
          files[idx] = {
            path: path.relative(cwd, path.join(top, file)),
            status: entry.slice(0, 2).trim().replace("??", "A"),
            patch: patchText.slice(0, 96 * KiB),
            additions: patchText
              .split("\n")
              .filter((l) => l.startsWith("+") && !l.startsWith("+++")).length,
            deletions: patchText
              .split("\n")
              .filter((l) => l.startsWith("-") && !l.startsWith("---")).length,
          };
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker));
      return { isGitRepo, branch, files };
    }
    const file = await inside(cwd, p.relOrAbsPath || p.path || "."),
      s = await stat(file);
    if (!s.isFile()) throw Error("ERR_NOT_FILE");
    const ext = path.extname(file).toLowerCase();
    const base = { path: file, size: s.size, mtimeMs: s.mtimeMs };
    if (method === "fs.readChunk") {
      const at = Number(p.offset),
        len = Number(p.length);
      if (
        !media[ext] ||
        s.size > 25 * MiB ||
        !Number.isSafeInteger(at) ||
        at < 0 ||
        !Number.isSafeInteger(len) ||
        len < 1 ||
        len > 256 * KiB ||
        s.mtimeMs !== p.mtimeMs
      )
        throw Error("ERR_MEDIA_RANGE");
      return {
        base64: (
          await bytes(file, at, Math.min(len, Math.max(0, s.size - at)))
        ).toString("base64"),
      };
    }
    if (method !== "fs.readFilePreview") throw Error("ERR_UNKNOWN_METHOD");
    if (ext === ".csv" || ext === ".tsv")
      return {
        ...base,
        kind: "csv",
        ...(await table(file, s.size, s.mtimeMs, p)),
      };
    if (media[ext] && s.size <= 25 * MiB)
      return {
        ...base,
        kind: ext === ".pdf" ? "pdf" : "image",
        mime: media[ext],
      };
    if (binary.has(ext) || media[ext]) return { ...base, kind: "metadata" };
    const truncated = s.size > 512 * KiB;
    const head = await bytes(
      file,
      0,
      Math.min(s.size, (truncated ? 256 : 512) * KiB),
    );
    if (head.includes(0)) return { ...base, kind: "metadata" };
    return {
      ...base,
      kind: ext === ".md" || ext === ".markdown" ? "markdown" : "text",
      truncated,
      text:
        head.toString("utf8") +
        (truncated
          ? "\n\n…\n\n" +
            (await bytes(file, s.size - 128 * KiB, 128 * KiB)).toString("utf8")
          : ""),
    };
  }
  return { call, begin };
}
