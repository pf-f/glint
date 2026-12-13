// Exercise PDF.js in Electron, including closing a preview during range loading.
import { _electron, expect } from "@playwright/test";
import { build } from "vite";
import { createRequire } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { twoPagePdf } from "./pdf-fixture.mjs";

const dir = await mkdtemp(join(tmpdir(), "glint-pdf-race-"));
const bytes = Buffer.from(twoPagePdf());
const errors = [];
let app;
try {
  await build({
    configFile: resolve(import.meta.dirname, "../packages/web/vite.config.mjs"),
    build: {outDir:join(dir,"web")}, logLevel:"warn",
    plugins:[{
      name:"pdf-test", enforce:"pre",
      transform(_, id) {
        if (id.endsWith("/src/main.jsx")) return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import PdfPreview from "./PdfPreview";
          import "./style.css";
          const root = createRoot(document.getElementById("root"));
          window.showFile = (mtimeMs, size) => {
            window.glint = {rpc:window.chunk};
            root.render(!mtimeMs ? null :
              <PdfPreview host="local" taskId="fixture" zoom={100} setZoom={()=>{}}
                file={{path:"two-pages.pdf", size, mtimeMs}}/>);
          };`;
      }
    }]
  });
  await writeFile(join(dir,"main.cjs"), `
    const {app,BrowserWindow} = require("electron");
    app.whenReady().then(()=>{
      const w = new BrowserWindow({show:false});
      w.loadFile(__dirname + "/web/index.html");
    });`);
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)("electron"),
    args:["--user-data-dir="+dir, join(dir,"main.cjs")], env });
  const page = await app.firstWindow();
  page.on("pageerror", e=>errors.push(e.stack || e.message));
  await page.waitForFunction(() => typeof window.showFile === "function", null, {timeout:6000});
  const show = mtimeMs => page.evaluate(([m,n])=>window.showFile(m,n), [mtimeMs,bytes.length]);
  const reads = new Map();
  await page.exposeFunction("chunk", async (_host, method, {offset,length,mtimeMs})=>{
    assert.equal(method,"fs.readChunk");
    if (offset && reads.has(mtimeMs)) {
      const r = reads.get(mtimeMs);
      r.started = true;
      await r.stop.promise;
    }
    return {base64:bytes.subarray(offset, offset+length).toString("base64")};
  });
  for (let version = 1; version <= 6; version++) {
    const gate = {started:false, stop:Promise.withResolvers()};
    reads.set(version,gate);
    await show(version);
    await expect.poll(() => gate.started).toBe(true);
    if (version % 2) {
      await show(null);
      await expect(page.locator(".pdf-viewport")).toHaveCount(0);
    } else {
      await show(100+version);
      await expect(page.locator(".pdf-viewport canvas")).toHaveAttribute("data-page","1");
    }
    gate.stop.resolve();
  }
  await show(200);
  await expect(page.locator(".pdf-viewport canvas")).toHaveAttribute("data-page","1");
  await show(null);
  await expect(page.locator(".pdf-viewport")).toHaveCount(0);
  await page.waitForTimeout(250);
  assert.deepEqual(errors,[]);
  console.log("PASS: closed three previews and replaced three PDFs mid-range, final document rendered, zero page errors");
} finally {
  await app?.close();
  await rm(dir, {recursive:true,force:true,maxRetries:5});
}
