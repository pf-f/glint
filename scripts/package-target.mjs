import { build, Platform, Arch } from "electron-builder";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const target = process.argv[2] || process.platform + "-" + process.arch;
if (!["darwin-arm64", "darwin-x64", "win32-x64"].includes(target))
  throw Error("Choose darwin-arm64, darwin-x64 or win32-x64");
const [platform, arch] = target.split("-");
const native = target === process.platform + "-" + process.arch;
const app = native ? "dist/app" : "dist/" + target;
execFileSync(process.execPath, ["scripts/build.mjs", ...(native ? [] : [target])], { stdio: "inherit" });
const config = parse(await readFile("electron-builder.yml", "utf8"));
const { version } = JSON.parse(await readFile("package.json", "utf8"));
config.directories.output = process.env.GLINT_PACKAGE_OUTPUT
  ? path.resolve(process.env.GLINT_PACKAGE_OUTPUT)
  : path.join(config.directories.output, version);
config.directories.app = app;
config.extraResources[0].from = app + "/runtime";
config.extraResources[1].from = app + "/runtime/node_modules/node-pty";
if (native) {
  execFileSync(process.execPath, ["scripts/ensure-electron.mjs"], { stdio: "inherit" });
} else {
  const require = createRequire(import.meta.url);
  const local = createRequire(require.resolve("electron/package.json"));
  const { downloadArtifact } = await import(pathToFileURL(local.resolve("@electron/get")).href);
  config.electronDist = await downloadArtifact({
    artifactName: "electron", version: local("./package.json").version,
    checksums: local("./checksums.json"), platform, arch,
  });
}
const targets = platform === "darwin"
  ? Platform.MAC.createTarget(["dmg", "zip"], Arch[arch])
  : Platform.WINDOWS.createTarget(["nsis"], Arch.x64);
// Passing the complete object merges it with the auto-discovered YAML and
// appends its extraResources twice. A config path selects one source only.
const temp = await mkdtemp(path.join(tmpdir(), "glint-package-"));
try {
  const file = path.join(temp, "builder.json");
  await writeFile(file, JSON.stringify(config));
  await build({ projectDir: root, config: file, targets });
} finally {
  await rm(temp, { recursive: true, force: true });
}
