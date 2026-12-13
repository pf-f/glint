import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";

export function seedDeferredCacheRestore(page) {
  return page.addInitScript(() => {
    localStorage.setItem("glint.inbox.v1", JSON.stringify({
      local: [{ id: "obsolete-local-row" }], offline: [{ id: "offline-retained" }],
    }));
    const idle = window.requestIdleCallback.bind(window);
    // Force fast Host data to arrive before the older offline snapshot.
    window.requestIdleCallback = (callback, options) => {
      if (options?.timeout === 150 && !window.releaseRestore) {
        window.releaseRestore = () => callback({ didTimeout: true, timeRemaining: () => 0 });
        return -1;
      }
      return idle(callback, options);
    };
  });
}

export function providerScanFixture() {
  let release, fail = false;
  const ids = ["codex", "antigravity", "opencode"];
  const rows = (host) => ids.map(id => ({
    id, displayName: id === "codex" ? "Codex CLI" : id,
    binaryPath: "/" + host + "/bin/" + id,
    installed: host === "local" || id !== "opencode", version: "1.2.3",
    binaryCheckedAt: "2026-12-01T06:01:02Z", authCheckedAt: "2026-12-01T02:01:02Z",
    authState: id === "codex" ? host === "remote" ? "needs_login" : "ready" : "unknown",
    billingRoute: id === "opencode" ? "official_free_only" : "native_chatgpt",
  }));
  return {
    release: () => release(),
    failNext: () => { fail = true; },
    async reply(host, method, args) {
      if (method === "host.list") return { hosts: [
        { id: "local", label: "Fixture host", status: "connected" },
        { id: "remote", label: "Remote fixture", status: "connected" },
      ] };
      if (method === "provider.list") {
        if (args.forceRefresh) {
          if (fail) {
            fail = false;
            throw Error("Error invoking remote method 'glint:rpc': Error: Host offline");
          }
          await new Promise(resolve => { release = resolve; });
        }
        return { providers: rows(host) };
      }
      if (method === "provider.loginEnvironment") return {
        binaryPath: "/" + host + "/bin/codex", args: ["login"],
        env: {},
      };
      return { checkedAt: "2026-12-01T06:01:02Z", models: [{
        id: "opencode/test-free", verifiedFree: true, priceCheckedAt: "2026-12-01T06:01:00Z",
      }] };
    },
  };
}

export async function verifyProviderIme({ page, editor, db, vendor, errors, scanFixture, evidence }) {
  const dispatchCount = () => db.prepare("SELECT count(*) n FROM deliveries").get().n;
  await page.evaluate(() => window.releaseRestore());
  await expect.poll(() => page.evaluate(() => {
    const read = host => JSON.parse(localStorage.getItem("glint.inbox.v2." + host) || "[]");
    return read("local").some(row => row.title === "Carbon review fixture") &&
      !read("local").some(row => row.id === "obsolete-local-row") &&
      read("offline").some(row => row.id === "offline-retained");
  })).toBe(true);
  const baseline = dispatchCount();
  const cdp = await page.context().newCDPSession(page);
  const sendEnter = () => cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13,
  });
  const releaseEnter = () => cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
  });
  await editor.fill("口");
  await cdp.send("Input.imeSetComposition", { text: "ling", selectionStart: 4, selectionEnd: 4 });
  await cdp.send("Input.insertText", { text: "令" });
  await sendEnter();
  await releaseEnter();
  await expect(editor).toHaveValue("口令");
  const candidateCommitDispatches = dispatchCount() - baseline;
  assert.equal(candidateCommitDispatches, 0);
  // A separate Enter may immediately follow keyup; it should send exactly once.
  await editor.press("Enter");
  await expect.poll(dispatchCount).toBe(baseline + 1);
  await expect.poll(() => vendor.filter(x => x.prompt === "口令").length).toBe(1);

  await editor.fill("second");
  await editor.dispatchEvent("compositionstart");
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: true });
  await editor.dispatchEvent("compositionend");
  await editor.dispatchEvent("keyup", { key: "Enter", code: "Enter" });
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229 });
  await editor.dispatchEvent("keyup", { key: "Enter", code: "Enter" });
  assert.equal(dispatchCount(), baseline + 1);
  await editor.press("Shift+Enter");
  await expect(editor).toHaveValue("second\n");
  await editor.fill("Keep this unsent draft");
  await page.locator(".sidebar-foot button").filter({ hasText: "Settings" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Agents & models" }).click();
  const rescan = dialog.getByRole("button", { name: "Rescan", exact: true });
  await rescan.click();
  await expect(rescan).toBeDisabled();
  await expect(dialog.getByRole("status")).toHaveText(/Checking CLI paths and versions on Fixture host/);
  await dialog.getByRole("combobox", { name: "Host" }).selectOption("remote");
  scanFixture.release();
  await expect(dialog.getByRole("status")).not.toHaveText(/Fixture host/);
  await rescan.click();
  await expect(dialog.getByRole("status")).toHaveText(/Checking CLI paths and versions on Remote fixture/);
  scanFixture.release();
  await expect(dialog.getByRole("status")).toHaveText(/Scanned 3 providers on Remote fixture.*found 2.*opencode/);
  const card = dialog.locator(".setting-card").filter({ has: page.getByText("Codex CLI", { exact: true }) });
  await card.getByRole("button", { name: "Sign in to Codex" }).click();
  await expect(card.locator("code").filter({hasText:"/remote/bin/codex"})).toBeVisible();
  await expect(card.getByText(/provider-state|CODEX_HOME/)).toHaveCount(0);
  await expect(card.getByText("Executable checked", { exact: false })).toBeVisible();
  await expect(card.getByText("Account checked", { exact: false }).last()).toBeVisible();
  scanFixture.failNext();
  await rescan.click();
  await expect(dialog.getByRole("alert")).toHaveText("Host offline");
  await rescan.click();
  await expect(dialog.getByRole("status")).toHaveText(/Checking CLI paths and versions on Remote fixture/);
  scanFixture.release();
  await expect(dialog.getByRole("status")).toHaveText(/Scanned 3 providers on Remote fixture/);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Host" }).selectOption("local");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  const free = dialog.locator(".setting-card").filter({ has: page.getByText("opencode", { exact: true }) });
  await free.getByRole("button", { name: "Refresh host model catalog" }).click();
  await expect(free.getByRole("status")).toHaveText(/Catalog checked · 1 models/);
  await expect(free.locator("pre")).toContainText("Zero price checked");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(editor).toHaveValue("Keep this unsent draft");
  assert.equal(dispatchCount(), baseline + 1);
  assert.deepEqual(errors, []);
  const result = {
    checks: ["Chromium IME commit before Enter", "ordinary Enter after keyup", "composing and legacy 229", "Shift+Enter",
      "host-specific scan progress, success, partial discovery, failure and retry", "host-specific Codex sign-in scope",
      "catalog price timestamp", "draft survives settings", "fresh Host index survives deferred legacy migration"],
    scope: "Chromium via CDP, production UI components, isolated SQLite ledger and fixture provider. OS input menu not exercised.",
    confirmedText: "口令", candidateCommitDispatches, deliberateEnterDispatches: dispatchCount() - baseline, errors,
  };
  if (evidence) await writeFile(join(evidence, "settings-ime.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
}
