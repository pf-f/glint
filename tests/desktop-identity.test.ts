import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { ownsNotificationShortcut, setDesktopIdentity } from "../packages/desktop/src/identity.ts";

test("Windows notifications use the same application ID as the installed shortcuts", () => {
  const config = parse(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  const ids: string[] = [];
  const activators: string[] = [];
  const app = {
    setName(name: string) { assert.equal(name, "Glint"); },
    setAppUserModelId(id: string) { ids.push(id); },
    setToastActivatorCLSID(id: string) { activators.push(id); },
  };
  setDesktopIdentity(app, "win32");
  assert.deepEqual(ids, [config.appId]);
  setDesktopIdentity(app, "darwin");
  setDesktopIdentity(app, "linux");
  assert.deepEqual(ids, [config.appId]);
  assert.deepEqual(activators, ["{9D5BB861-5227-4391-8FEB-28BC51B9E4A5}"]);
});

test("a Windows toast must not take over another copy's shortcut", () => {
  const exe = "C:\\应用\\Glint.exe";
  const appData = "C:\\Roaming";
  const check = (target: string, args = "") =>
    ownsNotificationShortcut(appData, exe, link => {
      assert.equal(link, "C:\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Glint.lnk");
      return { target, args };
    });
  assert.equal(check("c:/应用/GLINT.exe"), true);
  assert.equal(check("D:\\测试\\Glint.exe"), false);
  assert.equal(check(exe, "--custom"), false);
  assert.equal(ownsNotificationShortcut(appData, exe, () => { throw Error("missing"); }), false);
});
