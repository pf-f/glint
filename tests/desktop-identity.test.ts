import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { setDesktopIdentity } from "../packages/desktop/src/identity.ts";

test("Windows notifications use the same application ID as the installed shortcuts", () => {
  const config = parse(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  const ids: string[] = [];
  const app = {
    setName(name: string) { assert.equal(name, "Glint"); },
    setAppUserModelId(id: string) { ids.push(id); },
  };
  setDesktopIdentity(app, "win32");
  assert.deepEqual(ids, [config.appId]);
  setDesktopIdentity(app, "darwin");
  setDesktopIdentity(app, "linux");
  assert.deepEqual(ids, [config.appId]);
});
