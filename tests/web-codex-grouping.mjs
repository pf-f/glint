import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";

export function groupingFixture() {
  const settings = {
    local: {language:"en", nativeGrouping:"off"},
    remote: {nativeGrouping:"glint"},
  };
  let failedTask;
  const retries = [];
  return {
    async reply(host, method, params, service) {
      if (method === "host.list") return { hosts: Object.keys(settings).map(id => ({
        id, label:id, status:"connected",
      })) };
      if (host === "remote" && method === "task.list") return {tasks:[]};
      if (host === "remote" && method === "workspace.list") return {workspaces:[]};
      if (method === "settings.get") return {settings:settings[host]};
      if (method === "settings.update") {
        Object.assign(settings[host], params.values);
        return {settings:settings[host]};
      }
      if (method === "task.open") return {
        ...await service.call(method, params),
        groupingStatus:{failed:host === "local" && failedTask === params.taskId},
      };
      if (method === "task.retryGrouping") {
        assert.equal(params.taskId, failedTask);
        retries.push([host,params.taskId]);
        failedTask = undefined;
        return {failed:false};
      }
    },
    async verify({page, id, vendor, errors, evidence}) {
      const sent = vendor.length;
      const button = name => page.getByRole("button", {name, exact:true});
      const openSettings = () => page.locator(".sidebar-foot button").filter({hasText:"Settings"}).click();
      const dialog = page.getByRole("dialog");
      const picker = dialog.getByRole("combobox", {name:"New chat section"});
      const openAgents = () => dialog.getByRole("button", {name:"Agents & models"}).click();
      await openSettings();
      await openAgents();
      await expect(picker).toBeEnabled();
      await expect(picker).toHaveValue("project");
      assert.deepEqual(await picker.locator("option").allTextContents(), ["By project name","One Glint section"]);
      assert.equal(await picker.evaluate(el => el.closest(".setting-card").querySelector("strong").textContent), "Codex CLI");
      await expect(dialog.locator(".setting-card")).toHaveCount(3);
      await expect(picker).toHaveCount(1);
      const host = dialog.getByRole("combobox", {name:"Host"});
      await host.selectOption("remote");
      await expect(picker).toHaveValue("glint");
      await picker.selectOption("project");
      await expect.poll(() => settings.remote.nativeGrouping).toBe("project");
      assert.equal(settings.local.nativeGrouping,"off");
      await host.selectOption("local");
      await picker.selectOption("glint");
      await expect.poll(() => settings.local.nativeGrouping).toBe("glint");
      await page.reload();
      await openSettings();
      await openAgents();
      await expect(picker).toHaveValue("glint");
      await picker.selectOption("project");
      await expect.poll(() => settings.local.nativeGrouping).toBe("project");
      await dialog.getByRole("button",{name:"Appearance & chat"}).click();
      await dialog.locator('select').filter({has:page.locator('option[value="dark"]')}).selectOption("dark");
      await expect.poll(() => settings.local.theme).toBe("dark");
      assert.equal(settings.local.nativeGrouping, "project", "An old renderer preference overrode the host setting");
      await button("Close").click();

      const retry = button("Grouping incomplete · Retry");
      await expect(retry).toHaveCount(0);
      failedTask = id;
      const emit = () => page.evaluate(taskId => window.__event({
        hostId:"local", method:"task.groupingChanged", params:{taskId},
      }), id);
      await emit();
      await expect(retry).toBeVisible();
      await page.locator(".inbox-body .task-row").filter({hasText:"Overview check 9"}).last().click();
      await expect(retry).toHaveCount(0);
      await emit();
      await expect(retry).toHaveCount(0);
      await page.locator(".inbox-body .task-row").filter({hasText:"Carbon review fixture"}).last().click();
      await retry.click();
      await expect(retry).toHaveCount(0);
      assert.deepEqual(retries, [["local",id]]);
      assert.equal(vendor.length, sent);
      assert.deepEqual(errors, []);
      const result = {
        pass:true, date:new Date().toISOString(), scope:"Production renderer, isolated task service and fixture grouping status",
        onlyCodexHasSetting:true, options:["project","glint"], migratedOffDisplaysProject:true,
        independentHosts:true, selectionSurvivedReload:true, appearanceKeptGrouping:true,
        failureNoticeScopedToTask:true, retryRpcCalls:retries.length, newModelDispatches:0,
      };
      if (evidence) await writeFile(join(evidence,"grouping-renderer.json"), JSON.stringify(result,null,2)+"\n");
      console.log(result);
    },
  };
}
