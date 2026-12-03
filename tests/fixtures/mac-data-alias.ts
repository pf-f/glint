import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export function macDataAlias(path: string) {
  if (process.platform !== "darwin") return;
  const original = realpathSync.native(path);
  const alias = join("/System/Volumes/Data", original);
  const alternate = statSync(alias, { bigint: true, throwIfNoEntry: false });
  if (!alternate || realpathSync.native(alias) === original) return;
  const source = statSync(original, { bigint: true });
  if (source.dev === alternate.dev && source.ino === alternate.ino) return alias;
}
