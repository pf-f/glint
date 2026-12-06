import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { ownsNotificationShortcut, setDesktopIdentity, windowsTaskToast } from "../packages/desktop/src/identity.ts";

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

test("Windows can activate two identical task toasts independently", () => {
  const task = { title: "Glint · 任务更新", body: "点此查看任务", silent: false };
  const a = windowsTaskToast(task);
  const b = windowsTaskToast(task);
  assert.notEqual(a.id, b.id);
  for (const notice of [a, b]) {
    assert.match(notice.id, /^[\da-f-]{36}$/);
    assert.ok(notice.toastXml.includes(`launch="type=click&amp;tag=${notice.id}"`));
    assert.ok(notice.toastXml.includes("<text>Glint · 任务更新</text><text>点此查看任务</text>"));
    assert.doesNotMatch(notice.toastXml, /<audio/);
  }
});

test("custom Windows toasts preserve mute and display untrusted titles as text", () => {
  const notice = windowsTaskToast({
    title: "A & B", body: "</text><actions/>\0\ud800你好🙂", silent: true,
  });
  assert.ok(notice.toastXml.includes("<text>A &amp; B</text>"));
  assert.ok(notice.toastXml.includes("&lt;/text&gt;&lt;actions/&gt;"));
  assert.ok(notice.toastXml.includes("你好🙂</text>"));
  assert.doesNotMatch(notice.toastXml, /<actions|\0|\ud800/u);
  assert.match(notice.toastXml, /<audio silent="true"\s*\/>/);
});
