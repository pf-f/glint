// Prepare a private, signed clone for measuring Glint's packaged main-process milestones.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const [original, output, logs, candidate] = process.argv
  .slice(2)
  .map((v) => path.resolve(v));
if (!original || !output || !logs)
  throw Error(
    "Pass original Glint.app, new probe directory and new milestone log directory, plus optional candidate main.cjs",
  );
assert.equal(process.platform, "darwin");
assert(!existsSync(output), "Refuse to replace an existing bundle");
assert(!output.startsWith(original + path.sep));
mkdirSync(path.dirname(output), { recursive: true });
mkdirSync(logs, { recursive: true });
const tmp = mkdtempSync(path.join(os.tmpdir(), "glint-build-startup-probe-"));
const store = path.resolve("node_modules/.pnpm");
const asarPkg = readdirSync(store).find((x) => x.startsWith("@electron+asar@"));
const asar = createRequire(import.meta.url)(
  path.join(store, asarPkg, "node_modules/@electron/asar"),
);
const exec = (exe, args) => execFileSync(exe, args, { stdio: "pipe" });
try {
  const archive = path.join(output, "Contents/Resources/app.asar");
  exec("/bin/cp", ["-cR", original, output]);
  asar.extractAll(archive, tmp);
  if (process.env.GLINT_PROBE_WEB) {
    const web = path.resolve(process.env.GLINT_PROBE_WEB);
    assert(existsSync(path.join(web, "index.html")));
    rmSync(path.join(tmp, "web"), { recursive: true, force: true });
    cpSync(web, path.join(tmp, "web"), { recursive: true });
  }
  const page = readFileSync(path.join(tmp, "web/index.html"), "utf8");
  const modulePath = page.match(
    /<script[^>]+type="module"[^>]+src="([^"]+)"/,
  )?.[1];
  assert(modulePath);
  const script = path.resolve(tmp, "web", modulePath);
  const timeline = `
performance.mark("glint:module-start");
const __glintFirstField = new MutationObserver(() => {
  if (document.querySelector("#root textarea")) {
    performance.mark("glint:first-composer-commit");
    __glintFirstField.disconnect();
  }
});
__glintFirstField.observe(document, {childList: true, subtree: true});
`;
  writeFileSync(
    script,
    timeline +
      readFileSync(script, "utf8") +
      '\nperformance.mark("glint:module-end");\n',
  );
  const preload = path.join(tmp, "preload.cjs");
  writeFileSync(
    preload,
    'performance.mark("glint:preload-start");\n' +
      readFileSync(preload, "utf8") +
      '\nperformance.mark("glint:preload-end");\n',
  );
  const entry = path.join(tmp, "main.cjs");
  let source = readFileSync(candidate || entry, "utf8");
  if (process.env.GLINT_PROBE_DOCUMENT === "1") {
    const index = path.join(tmp, "web/index.html");
    const before = readFileSync(index, "utf8");
    const stylesheet = before.match(
      /<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/,
    );
    assert(stylesheet);
    const css = readFileSync(
      path.resolve(path.dirname(index), stylesheet[1]),
      "utf8",
    );
    assert(
      !/url\(|<\/style/i.test(css),
      "Inlining this stylesheet requires URL rewriting",
    );
    const handlerStart = source.indexOf(
      "    import_electron.session.defaultSession.webRequest.onHeadersReceived(",
    );
    const handlerEnd = source.indexOf(
      '    import_electron.protocol.handle("glint-media"',
    );
    assert(handlerEnd > handlerStart && handlerStart > 0);
    const handler = source.slice(handlerStart, handlerEnd);
    const policy = handler.match(/"(default-src 'self';[^"]+)"/)?.[1];
    assert(policy && !policy.includes("<"));
    writeFileSync(
      index,
      before
        .replace(
          '<meta charset="UTF-8" />',
          '<meta charset="UTF-8" /><meta http-equiv="Content-Security-Policy" content="' +
            policy +
            '">',
        )
        .replace(stylesheet[0], "<style>" + css + "</style>"),
    );
    source = source.slice(0, handlerStart) + source.slice(handlerEnd);
  }
  if (process.env.GLINT_PROBE_MENU === "1") {
    const load = "await win.loadFile(web());";
    assert.equal(source.split(load).length, 2);
    source = source.replace(
      load,
      `const painted = new Promise(resolve => win.once("ready-to-show", resolve));\n${load}\nif(process.platform === "darwin") await Promise.race([painted, sleep(600)]);`,
    );
  }
  if (process.env.GLINT_PROBE_NO_DEFAULT_MENU === "1") {
    const entry = 'import_electron.app.setName("Glint");';
    assert.equal(source.split(entry).length, 2);
    source = source.replace(
      entry,
      entry +
        '\nif (process.platform === "darwin") import_electron.Menu["setApplicationMenu"](null);',
    );
  }
  const backgroundOnly = process.env.GLINT_PROBE_BACKGROUND === "1";
  if (backgroundOnly) {
    source = source.replace(
      'import_electron.app.setName("Glint");',
      'import_electron.app.setActivationPolicy("prohibited");\nimport_electron.app.setName("Glint");',
    );
    source = source.replace(
      "win = new import_electron.BrowserWindow({",
      "win = new import_electron.BrowserWindow({show:false,",
    );
    source = source.replace(
      "if ((0, import_node_fs.existsSync)(imgPath)) {",
      "if (false) {",
    );
    exec("/usr/libexec/PlistBuddy", [
      "-c",
      "Add :LSBackgroundOnly bool true",
      path.join(output, "Contents/Info.plist"),
    ]);
  }
  const mark = (label) =>
    "globalThis._glintStartupMarks.push([" +
    JSON.stringify(label) +
    ", Date.now()]);\n";
  const write =
    "require('node:fs').writeFileSync(require('node:path').join(" +
    JSON.stringify(logs) +
    ",process.pid+'.json'), JSON.stringify(globalThis._glintStartupMarks));\n";
  source =
    "globalThis._glintStartupMarks=[['mainEntered',Date.now()]];\n" + source;
  function add(needle, prefix, suffix = "") {
    const parts = source.split(needle);
    assert.equal(parts.length, 2, "Match one milestone: " + needle);
    source = parts[0] + prefix + needle + suffix + parts[1];
  }
  for (const [needle, label] of [
    ['import_electron.app.setName("Glint");', "dependenciesReady"],
    [
      "if (!import_electron.app.requestSingleInstanceLock())",
      "requestedSingleInstance",
    ],
    [
      'import_electron.app.on("second-instance", show);',
      "singleInstanceAcquired",
    ],
    ["prefs = await startupPreferences;", "appReady"],
    [
      "import_electron.session.defaultSession.setPermissionRequestHandler(",
      "preferencesRead",
    ],
    [
      'import_electron.protocol.handle("glint-media", mediaResponse);',
      "sessionConfigured",
    ],
    ["win = new import_electron.BrowserWindow({", "createWindow"],
    ["win.webContents.setWindowOpenHandler(", "windowCreated"],
    ["await win.loadFile(web());", "loadRequested"],
  ])
    add(needle, mark(label));
  add("await win.loadFile(web());", "", mark("fileLoaded") + write);
  add(
    'const imgPath = import_node_path.default.join(runtime(), process.platform === "win32" ? "icon.ico" : "tray.png");',
    mark("trayStart"),
  );
  add("import_electron.Menu.setApplicationMenu(", mark("menuStart"));
  add(
    'if (process.platform !== "darwin") await makeWindow();',
    mark("nativeMenuReady") + write,
  );
  writeFileSync(entry, source);
  rmSync(archive);
  await asar.createPackage(tmp, archive);
  const hash = createHash("sha256")
    .update(asar.getRawHeader(archive).headerString)
    .digest("hex");
  exec("/usr/libexec/PlistBuddy", [
    "-c",
    "Set :ElectronAsarIntegrity:Resources/app.asar:hash " + hash,
    path.join(output, "Contents/Info.plist"),
  ]);
  exec("/usr/bin/codesign", [
    "--force",
    "--sign",
    "-",
    "--preserve-metadata=entitlements,flags",
    output,
  ]);
  exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", output]);
  console.log(output);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
