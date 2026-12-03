import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import { parse } from "yaml";

test("packaged runtime files have one copy rule, including native PTY executables", () => {
  const config = parse(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  const rules: {from: string; to: string; filter?: string[]}[] = config.extraResources;
  // Overlapping resources are copied concurrently and can fail on Windows
  // when another copy is still using the same executable.
  for (const file of [
    "runtime/manifest.json",
    "runtime/daemon.cjs",
    "runtime/node_modules/node-pty/package.json",
    "runtime/node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
    "runtime/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  ]) {
    const sources = rules.flatMap(({ from, to, filter = ["**/*"] }) => {
      if (!file.startsWith(to + "/")) return [];
      const relative = file.slice(to.length + 1);
      const included = filter.some(p => !p.startsWith("!") && posix.matchesGlob(relative, p));
      const excluded = filter.some(p => p.startsWith("!") && posix.matchesGlob(relative, p.slice(1)));
      return included && !excluded ? [posix.join(from, relative)] : [];
    });
    assert.deepEqual(sources, ["dist/app/" + file], file);
  }
});
