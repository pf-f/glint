import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fail, type Dict } from "../providers/common.ts";

const ttl = 24 * 60 * 60 * 1000;
const fields = [
  "key",
  "label",
  "hasPython",
  "hasR",
  "prefix",
  "pythonExecutable",
  "rExecutable",
  "binDirs",
  "pythonVersion",
  "rVersion",
  "pythonPrefix",
  "rHome",
  "valid",
  "missingPackages",
] as const;

// Cached diagnostics can populate an offline inspector. Launch always runs the
// interpreter again. Activation hooks and their variables never enter this file.
export function environmentInspector(
  dataDir: string,
  probe: (p: Dict) => Promise<Dict>,
) {
  return async (p: Dict): Promise<Dict> => {
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          p.cwd,
          p.envKey,
          p.language,
          p.requiredPackages,
          p.permissionMode,
          p.protectedPaths,
        ]),
      )
      .digest("hex");
    const dir = join(dataDir, "env-cache"),
      file = join(dir, key + ".json");
    if (p.cachedOnly && !p.forceRefresh) {
      const saved = await readFile(file, "utf8")
        .then(JSON.parse)
        .catch(() => null);
      if (
        saved?.version === 1 &&
        saved.key === key &&
        saved.at <= Date.now() &&
        saved.at > Date.now() - ttl
      )
        return {
          ...Object.fromEntries(
            fields
              .filter((k) => Object.hasOwn(saved.result, k))
              .map((k) => [k, saved.result[k]]),
          ),
          cached: true,
          checkedAt: new Date(saved.at).toISOString(),
        };
      throw fail("环境诊断缓存已过期，请重新检查。", "ERR_ENV_UNAVAILABLE");
    }
    const value = await probe(p);
    const result = Object.fromEntries(
      fields.filter((k) => Object.hasOwn(value, k)).map((k) => [k, value[k]]),
    );
    const at = Date.now();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, randomUUID() + ".tmp");
    try {
      await writeFile(tmp, JSON.stringify({ version: 1, key, at, result }), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(tmp, file);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return { ...result, cached: false, checkedAt: new Date(at).toISOString() };
  };
}
