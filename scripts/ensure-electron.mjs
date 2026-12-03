import { createRequire } from "node:module";
import { existsSync, createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createHash } from "node:crypto";
const require = createRequire(import.meta.url),
  pkg = require.resolve("electron/package.json"),
  dir = path.dirname(pkg);
if (
  existsSync(path.join(dir, "path.txt")) &&
  existsSync(
    path.join(
      dir,
      "dist",
      (await readFile(path.join(dir, "path.txt"), "utf8")).trim(),
    ),
  )
)
  process.exit(0);
if (process.platform !== "darwin") {
  execFileSync(process.execPath, [path.join(dir, "install.js")], {
    stdio: "inherit",
  });
  process.exit(0);
}
const local = createRequire(pkg),
  version = local("./package.json").version,
  checksums = local("./checksums.json");
const { downloadArtifact } = await import(local.resolve("@electron/get"));
const zip = await downloadArtifact({
  version,
  artifactName: "electron",
  arch: process.arch,
  platform: "darwin",
  checksums,
});
const hash = createHash("sha256");
for await (const b of createReadStream(zip)) hash.update(b);
if (hash.digest("hex") !== checksums[path.basename(zip)])
  throw Error("Electron package checksum mismatch");
await mkdir(path.join(dir, "dist"), { recursive: true });
execFileSync("/usr/bin/ditto", ["-x", "-k", zip, path.join(dir, "dist")]);
await writeFile(
  path.join(dir, "path.txt"),
  "Electron.app/Contents/MacOS/Electron",
);
