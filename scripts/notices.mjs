import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

// Use the innermost node_modules segment for scoped packages and pnpm's
// virtual store. Never put module paths from the build machine in a notice.
export function packageDirectories(inputs) {
  const dirs = new Set();
  for (const id of inputs) {
    if (id.startsWith("\0")) continue;
    const file = "/" + id.replaceAll("\\", "/");
    const marker = "/node_modules/";
    const start = file.lastIndexOf(marker);
    if (start < 0) continue;
    const prefix = file.slice(1, start + marker.length);
    const parts = file.slice(start + marker.length).split("/");
    const name = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    dirs.add(path.normalize(prefix + name));
  }
  return dirs;
}

export async function notices(dirs, targetPlatform) {
  const entries = new Map();
  for (const dir of dirs) {
    const { name, version } = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    const label = name + "@" + version;
    if (entries.has(label)) continue;
    const files = (await readdir(dir))
      .filter((file) => /^(licen[sc]e|copying|notice|third.party.notices?)(?:$|[._-])/i.test(file))
      .sort()
      .map((file) => path.join(dir, file));
    if (!files.length) throw Error("Missing third-party license for " + label);
    // Mermaid browser bundles embed different dependency versions from the
    // npm lockfile. Review their source maps and notices on each upgrade.
    if (name === "mermaid") files.push("build/notices/mermaid-" + version + ".txt");
    if (name === "katex") files.push("build/notices/katex-fonts.txt");
    if (name === "node-pty" && targetPlatform === "win32")
      files.push(path.join(dir, "deps", "winpty", "LICENSE"));
    const texts = await Promise.all(files.map((file) => readFile(file, "utf8")));
    entries.set(label, texts.map((t) => t.trim()).join("\n\n"));
  }
  return [...entries.keys()].sort()
    .map((label) => "===== " + label + " =====\n\n" + entries.get(label))
    .join("\n\n") + "\n";
}
