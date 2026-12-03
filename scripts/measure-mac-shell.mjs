// Bound the cost of Electron and AppKit on this machine with a signed one-field window.
import { _electron as electron } from "@playwright/test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir, loadavg } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const [bundlePath, out, count = "6"] = process.argv.slice(2);
if (process.platform !== "darwin" || !bundlePath || !out)
  throw Error("Pass the Mac release bundle and output JSON");
const require = createRequire(import.meta.url);
const deps = path.resolve("node_modules/.pnpm");
const asar = require(
  path.join(
    deps,
    (await readdir(deps)).find((d) => d.startsWith("@electron+asar@")),
    "node_modules/@electron/asar",
  ),
);
const root = await mkdtemp(path.join(tmpdir(), "glint-window-probe-"));
const app = path.join(root, "Window.app"),
  probe = path.join(root, "src");
const exec = promisify(execFile);
const result = {
  source: path.resolve(bundlePath),
  method:
    "Same Electron binary and resources cloned from Glint, new ad-hoc signature, app entry replaced with a sandboxed BrowserWindow and a single textarea. Each fresh UI process receives and reads real input. Diagnostic only.",
  samples: [],
};
try {
  await exec("/bin/cp", ["-cR", result.source, app]);
  await mkdir(probe);
  await writeFile(
    path.join(probe, "package.json"),
    JSON.stringify({
      name: "glint-window-probe",
      version: "1.0.0",
      main: "main.cjs",
    }),
  );
  await writeFile(
    path.join(probe, "main.cjs"),
    [
      'const mainLoaded=Date.now();const {app,BrowserWindow}=require("electron");',
      'app.setPath("userData",process.env.GLINT_SHELL_HOME);',
      "app.whenReady().then(async()=>{const ready=Date.now();const w=new BrowserWindow({width:960,height:620,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});",
      'global.glintProbe={mainLoaded,ready,windowConstructed:Date.now()};await w.loadFile("index.html");});',
      'app.on("window-all-closed",()=>app.quit());',
    ].join("\n"),
  );
  await writeFile(
    path.join(probe, "index.html"),
    '<!doctype html><html><head><meta charset="utf-8"><title>Glint window probe</title></head><body><textarea aria-label="Input"></textarea></body></html>',
  );
  const archive = path.join(app, "Contents/Resources/app.asar");
  await rm(archive);
  await asar.createPackage(probe, archive);
  const header = asar.getRawHeader(archive).headerString;
  const hash = createHash("sha256").update(header).digest("hex");
  await exec("/usr/libexec/PlistBuddy", [
    "-c",
    "Set :ElectronAsarIntegrity:Resources/app.asar:hash " + hash,
    path.join(app, "Contents/Info.plist"),
  ]);
  await exec("/usr/bin/codesign", [
    "--force",
    "--sign",
    "-",
    "--preserve-metadata=entitlements,flags",
    app,
  ]);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  result.sourceAsarSha256 = createHash("sha256")
    .update(
      await readFile(path.join(result.source, "Contents/Resources/app.asar")),
    )
    .digest("hex");
  await mkdir(path.dirname(out), { recursive: true });
  for (let i = 0; i < Number(count); i++) {
    const env = {
      ...process.env,
      GLINT_SHELL_HOME: path.join(root, "user-data"),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const load1 = loadavg()[0],
      start = Date.now();
    const instance = await electron.launch({
      executablePath: path.join(app, "Contents/MacOS/Glint"),
      env,
      timeout: 120000,
    });
    try {
      const window = await instance.firstWindow({ timeout: 120000 });
      const input = window.locator("textarea");
      await input.fill("probe");
      assert.equal(await input.inputValue(), "probe");
      const inputMs = Date.now() - start;
      const phase = await instance.evaluate(() => global.glintProbe);
      result.samples.push({
        at: new Date(start).toISOString(),
        load1,
        inputMs,
        ...Object.fromEntries(
          Object.entries(phase).map(([k, v]) => [k + "Ms", v - start]),
        ),
      });
      await writeFile(out, JSON.stringify(result, null, 2) + "\n");
    } finally {
      await instance.close();
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
