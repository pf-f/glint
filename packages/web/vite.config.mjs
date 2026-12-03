import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const virtual = "virtual:glint-mermaid";
function localDiagrams() {
  let build;
  return {
    name: "glint-local-diagrams",
    configResolved(config) {
      build = config.command === "build";
    },
    resolveId(id) {
      if (id === virtual) return "\0" + virtual;
    },
    async load(id) {
      if (id !== "\0" + virtual) return;
      if (!build) return 'export default () => import("mermaid");';
      // Ship Mermaid's official self-contained browser distribution. Each diagram
      // pulls only its renderer and layout engine, even when loading from file://.
      const dist = dirname(require.resolve("mermaid"));
      const entry = "mermaid.esm.min.mjs",
        chunks = "chunks/mermaid.esm.min/";
      const load = async (name) =>
        this.emitFile({
          type: "asset",
          fileName: "vendor/mermaid/" + name,
          source: await readFile(join(dist, name)),
        });
      await load(entry);
      await Promise.all(
        (await readdir(join(dist, chunks)))
          .filter((name) => name.endsWith(".mjs"))
          .map((name) => load(chunks + name)),
      );
      return 'export default () => import(/* @vite-ignore */ new URL("./vendor/mermaid/mermaid.esm.min.mjs", document.baseURI).href);';
    },
  };
}
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  plugins: [react(), localDiagrams()],
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
