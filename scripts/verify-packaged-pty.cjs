const assert = require("node:assert/strict");
const { copyFile, readdir, readFile, stat } = require("node:fs/promises");
const { createRequire } = require("node:module");
const path = require("node:path");

// An installed Host has no access to the development checkout's node_modules.
module.exports = async function verifyPackagedPty(context) {
  const { appOutDir, packager, electronPlatformName } = context;
  // Validate the merged builder configuration as well as the files. Duplicate
  // rules can race even if both copies happen to succeed on this run.
  for (const target of ["runtime", "runtime/node_modules/node-pty"])
    assert.equal(packager.config.extraResources.filter(rule => rule.to === target).length, 1, target);
  const resources = electronPlatformName === "darwin"
    ? path.join(appOutDir, packager.appInfo.productFilename + ".app", "Contents", "Resources")
    : path.join(appOutDir, "resources");
  const runtime = path.join(resources, "runtime");
  for (const name of ["licenses/glint.txt", "licenses/third-party.txt", "desktop-notices.txt"]) {
    const original = path.join(packager.info.appDir, "runtime", name);
    assert.deepEqual(await readFile(path.join(runtime, name)), await readFile(original), name);
  }
  // An unpacked Electron.app copy omits the two sibling license files.
  // Keep them inside the final .app before signing, just as for ZIP builds.
  const mac = electronPlatformName === "darwin";
  const dist = packager.config.electronDist;
  const unpackedMac = mac && typeof dist === "string" && (await stat(dist)).isDirectory();
  for (const name of ["LICENSE.electron.txt", "LICENSES.chromium.html"]) {
    const dest = path.join(mac ? resources : appOutDir, name);
    if (unpackedMac) {
      const src = name === "LICENSE.electron.txt" ? "LICENSE" : name;
      await copyFile(path.join(dist, src), dest);
    }
    assert.ok((await stat(dest)).size > 0, "Missing license " + name);
  }
  const installed = path.join(runtime, "node_modules", "node-pty");
  const source = path.join(packager.info.appDir, "runtime", "node_modules", "node-pty");
  const lookup = createRequire(path.join(runtime, "glint-entry.cjs"));
  assert.equal(lookup.resolve("node-pty/package.json"), path.join(installed, "package.json"));
  const files = await readdir(source, { recursive: true, withFileTypes: true });
  let count = 0;
  for (const file of files) {
    if (!file.isFile()) continue;
    const original = path.join(file.parentPath, file.name);
    const relative = path.relative(source, original);
    assert.deepEqual(await readFile(path.join(installed, relative)), await readFile(original), relative);
    count++;
  }
  console.log("Verified " + count + " packaged node-pty files under " + installed);
};
