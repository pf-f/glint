import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

export function inside(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep);
}

// Cache only for one admission or file operation. Directories can be replaced
// or remounted between requests.
export function workspacePathChecks() {
  const realPaths = new Map<string, string>();
  const ids = new Map<string, string | undefined>();
  const ancestry = new Map<string, Set<string>>();

  function canonical(path: string): string {
    const cached = realPaths.get(path);
    if (cached !== undefined) return cached;
    let real = path;
    try {
      real = realpathSync.native(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    realPaths.set(path, real);
    return real;
  }

  function directoryId(path: string) {
    if (ids.has(path)) return ids.get(path);
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    const id = stat?.isDirectory() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : undefined;
    ids.set(path, id);
    return id;
  }

  function ancestorIds(path: string) {
    const cached = ancestry.get(path);
    if (cached) return cached;
    const result = new Set<string>();
    for (let current = path; ; current = dirname(current)) {
      const id = directoryId(current);
      if (id) result.add(id);
      if (dirname(current) === current) break;
    }
    ancestry.set(path, result);
    return result;
  }

  function contains(root: string, path: string) {
    if (inside(root, path)) return true;
    const parent = canonical(root);
    const child = canonical(path);
    if (inside(parent, child)) return true;
    // A firmlink or bind mount can give one directory two distinct realpaths.
    // Only the root directory itself counts, not an ancestor common to siblings.
    const id = directoryId(parent);
    return id !== undefined && ancestorIds(child).has(id);
  }
  function overlaps(a: string, b: string) {
    return inside(a, b) || inside(b, a) || contains(a, b) || contains(b, a);
  }
  return { contains, overlaps };
}
