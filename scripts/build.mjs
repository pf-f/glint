import { build } from "esbuild";
import { build as viteBuild } from "vite";
import { notices, packageDirectories } from "./notices.mjs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  chmod,
  stat,
  rm,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
process.chdir(root);
const { version, license } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const require = createRequire(import.meta.url);
const target = process.argv[2] || process.platform + "-" + process.arch;
if (!["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64", "linux-arm64"].includes(target))
  throw Error("Unsupported Glint build target " + target);
const [targetPlatform] = target.split("-");
const app = path.join(root, "dist", process.argv[2] ? target : "app"),
  runtime = path.join(app, "runtime");
// Check the prebuilt icons on every platform, without requiring Mac tooling.
const iconHashes = JSON.parse(await readFile("build/icon-hashes.json", "utf8"));
for (const [file, expected] of Object.entries(iconHashes)) {
  const data = await readFile(file);
  const content = /\.(svg|py)$/.test(file) ? data.toString().replace(/\r\n/g, "\n") : data;
  if (createHash("sha256").update(content).digest("hex") !== expected)
    throw Error("Stale icon asset: " + file + ". Regenerate with python3 scripts/icon.py on macOS.");
}
await rm(runtime, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });
const targets = [
  [
    "packages/daemon/src/main.ts",
    runtime + "/daemon.cjs",
    ["node-pty", "bufferutil", "utf-8-validate"],
  ],
  [
    "packages/desktop/src/main.ts",
    app + "/main.cjs",
    ["electron", "bufferutil", "utf-8-validate"],
  ],
  ["packages/desktop/src/preload.ts", app + "/preload.cjs", ["electron"]],
];
const hostPackages = new Set();
const desktopPackages = new Set(["node_modules/mermaid"]);
for (const [entry, outfile, external] of targets) {
  const { metafile } = await build({
    metafile: true,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external,
    logLevel: "warning",
    define: { "import.meta.url": "__glintModuleURL" },
    banner: entry.includes("preload")
      ? {}
      : {
          js: "const __glintModuleURL=require('node:url').pathToFileURL(__filename).href;",
        },
  });
  const packages = entry.startsWith("packages/daemon/") ? hostPackages : desktopPackages;
  for (const dir of packageDirectories(Object.keys(metafile.inputs))) packages.add(dir);
}
await cp("profiles", runtime + "/profiles", { recursive: true });
if (targetPlatform === "darwin") {
  for (const name of ["tray.png", "tray@2x.png"])
    await cp(path.join("build", name), path.join(runtime, name));
} else if (targetPlatform === "win32") {
  await cp("build/icon.ico", path.join(runtime, "icon.ico"));
} else {
  await cp("packages/web/src/assets/glint-mark.png", path.join(runtime, "tray.png"));
}
if (targetPlatform !== "linux") {
  const native = path.dirname(require.resolve("node-pty/package.json")),
    dst = runtime + "/node_modules/node-pty";
  desktopPackages.add(native);
  await mkdir(dst, { recursive: true });
  for (const name of ["package.json", "lib", "LICENSE"])
    if (existsSync(path.join(native, name)))
      await cp(path.join(native, name), path.join(dst, name), {
        recursive: true,
      });
  const prebuild = target;
  await mkdir(dst + "/prebuilds", { recursive: true });
  await cp(
    path.join(native, "prebuilds", prebuild),
    path.join(dst, "prebuilds", prebuild),
    { recursive: true, filter: (src) => !src.endsWith(".pdb") },
  );
  if (targetPlatform === "darwin")
    await chmod(path.join(dst, "prebuilds", prebuild, "spawn-helper"), 0o755);
}
const linuxSource = path.dirname(
  require.resolve("node-pty-linux-bundle/package.json"),
);
const linuxPty = path.join(runtime, "linux-pty");
await rm(linuxPty, { recursive: true, force: true });
await mkdir(path.join(linuxPty, "lib"), { recursive: true });
for (const name of ["package.json", "LICENSE"]) {
  await cp(path.join(linuxSource, name), path.join(linuxPty, name));
}
for (const name of [
  "index",
  "utils",
  "terminal",
  "unixTerminal",
  "types",
  "interfaces",
  "eventEmitter2",
]) {
  await cp(
    path.join(linuxSource, "lib", name + ".js"),
    path.join(linuxPty, "lib", name + ".js"),
  );
}
for (const [arch, machine] of [
  ["x64", 62],
  ["arm64", 183],
]) {
  const dir = path.join("prebuilds", "linux-" + arch);
  const binary = await readFile(path.join(linuxSource, dir, "pty.node"));
  if (
    binary.toString("hex", 0, 6) !== "7f454c460201" ||
    binary.readUInt16LE(18) !== machine ||
    !binary.includes("napi_register_module_v1")
  )
    throw Error("Invalid Linux N-API binary: " + arch);
  await mkdir(path.join(linuxPty, dir), { recursive: true });
  await writeFile(
    path.join(linuxPty, dir, "pty.node.gz"),
    gzipSync(binary, { level: 9 }),
  );
}
await cp("scripts/verify-linux-pty.cjs", path.join(linuxPty, "verify.cjs"));
const windowsLauncher = path.join(runtime, "windows-psec.cs");
await cp("packages/daemon/src/providers/windows-psec.cs", windowsLauncher);
await mkdir(path.join(runtime, "licenses"), { recursive: true });
await cp("LICENSE", path.join(runtime, "licenses", "glint.txt"));
await writeFile(path.join(runtime, "licenses", "third-party.txt"), await notices(hostPackages));
async function enumerate(d) {
  const entries = await readdir(d, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((e) =>
        e.isDirectory()
          ? enumerate(path.join(d, e.name))
          : [path.join(d, e.name)],
      ),
    )
  ).flat();
}
const files = {};
for (const f of [
  runtime + "/daemon.cjs",
  windowsLauncher,
  ...(await enumerate(path.join(runtime, "licenses"))),
  ...(await enumerate(runtime + "/profiles")),
  ...(await enumerate(linuxPty)),
])
  files[path.relative(runtime, f).split(path.sep).join("/")] = createHash(
    "sha256",
  )
    .update(await readFile(f))
    .digest("hex");
const buildId = createHash("sha256")
  .update(JSON.stringify(files))
  .digest("hex")
  .slice(0, 24);
await writeFile(
  runtime + "/manifest.json",
  JSON.stringify({ version, buildId, files }, null, 2),
);
if (process.platform === "linux" && targetPlatform === "linux")
  execFileSync(process.execPath, [path.join(linuxPty, "verify.cjs")], {
    stdio: "inherit",
  });
await writeFile(
  app + "/package.json",
  JSON.stringify({
    name: "glint",
    productName: "Glint",
    author: "Glint Project",
    license,
    description: "Personal multi-assistant desktop workspace",
    version,
    private: true,
    main: "main.cjs",
  }),
);
const web = await viteBuild({
  root: path.join(root, "packages/web"),
  configFile: path.join(root, "packages/web/vite.config.mjs"),
  base: "./",
  build: { outDir: app + "/web", emptyOutDir: true },
});
for (const chunk of web.output) {
  if (chunk.type !== "chunk") continue;
  for (const dir of packageDirectories(chunk.moduleIds)) desktopPackages.add(dir);
}
await writeFile(path.join(runtime, "desktop-notices.txt"), await notices(desktopPackages, targetPlatform));
console.log("Glint runtime " + buildId);
