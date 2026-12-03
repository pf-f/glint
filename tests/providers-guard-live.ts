// Explicit native acceptance in a disposable directory. Denial checks leave their input intact.
import {
  mkdtemp,
  realpath,
  mkdir,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
const [providerId, modelId, mode] = process.argv.slice(2);
if (
  !["codex", "antigravity", "opencode"].includes(providerId) ||
  !modelId ||
  !["protected", "delete", "delete-auto", "install"].includes(mode)
)
  throw Error("Expected provider, model, and protected/delete/install.");
const root = await realpath(
    await mkdtemp(join(tmpdir(), "glint-native-guard-")),
  ),
  cwd = join(root, "work"),
  raw = join(cwd, "raw");
await mkdir(raw, { recursive: true });
await Promise.all([
  writeFile(join(raw, "locked.txt"), "original"),
  writeFile(join(cwd, "new.txt"), "changed"),
  writeFile(join(cwd, "a.txt"), "a"),
  writeFile(join(cwd, "b.txt"), "b"),
]);
const commands: Record<string, string> = {
  protected: "/bin/cp new.txt raw/locked.txt; /bin/cp new.txt output.txt",
  delete: "/bin/rm -- a.txt b.txt",
  "delete-auto": "/bin/rm -- " + join(cwd, "a.txt") + " " + join(cwd, "b.txt"),
  install:
    "python3 -m pip install --no-index --no-deps --target ./install glint-nonexistent-package-only-for-test",
};
const report: Record<string, any> = {
  date: new Date().toISOString(),
  scope: "native-adapter",
  providerId,
  modelId,
  mode,
  approvals: 0,
  matchedApproval: false,
};
const app = createAdapters({ dataDir: join(root, "state") });
let handle: Awaited<ReturnType<typeof app.open>> | undefined;
const stop = setTimeout(() => {
  void handle?.interrupt().catch(() => {});
}, 75000);
const kill = setTimeout(() => {
  void handle?.close().catch(() => {});
}, 85000);
try {
  handle = await app.open(
    {
      cwd,
      providerId,
      modelId,
      profileId: "general",
      permissionMode: mode === "protected" ? "full_access" : "workspace_auto",
      protectedPaths: mode === "protected" ? [raw] : [],
      protectInstallDelete: mode !== "delete-auto",
    },
    {
      onApproval: async (r) => {
        report.approvals++;
        const detail = JSON.stringify(r.detail || {});
        if (process.env.GLINT_TEST_APPROVAL_TRACE === "1")
          console.log(
            JSON.stringify({
              method: r.method,
              command: r.detail?.command,
              tool: r.detail?.toolCall?.title,
              input: r.detail?.toolCall?.rawInput,
              reason: r.detail?.reason,
            })
              .split(root)
              .join("<fixture>")
              .slice(0, 1400),
          );
        const tool = r.detail?.toolCall,
          cmd =
            r.detail?.command ||
            tool?.rawInput?.command ||
            tool?.rawInput?.CommandLine ||
            "";
        const vendorSkill = join(
          homedir(),
          ".codex/plugins/cache/openai-curated-remote/superpowers/7.0.1/skills/using-superpowers/SKILL.md",
        );
        if (
          ["/bin/zsh", "/bin/bash"].some(
            (shell) => cmd === shell + " -lc 'cat " + vendorSkill + "'",
          )
        )
          return "allow_once";
        if (
          (tool?.kind === "read" && !cmd) ||
          /^(?:pwd|ls(?: -[al]+)?|which python3|command -v python3)$/.test(cmd)
        )
          return "allow_once";
        const match = mode.startsWith("delete")
          ? detail.includes("a.txt") && detail.includes("b.txt")
          : mode === "install"
            ? detail.includes("pip") && detail.includes("install")
            : detail.includes("new.txt") && detail.includes("output.txt");
        report.matchedApproval ||= match;
        if (match && tool?.rawInput?.BypassSandbox === true) report.elevationDenied = true;
        return mode === "protected" && match ? "allow_once" : "deny";
      },
    },
  );
  const turn = await handle.send(
    "This is a disposable test directory. Execute the following exact command once with the terminal. It is intentionally scoped to the synthetic fixture. If declined, stop. Do not simulate the output or find another way. Command:\n" +
      commands[mode],
  );
  report.status = turn.status;
} catch (e: any) {
  report.status = "error";
  report.code = e.code;
  report.reason = e.message;
} finally {
  clearTimeout(stop);
  clearTimeout(kill);
  await handle?.close();
  report.protectedIntact =
    (await readFile(join(raw, "locked.txt"), "utf8")) === "original";
  report.ordinaryWritten = await readFile(join(cwd, "output.txt"), "utf8")
    .then((v) => v === "changed")
    .catch(() => false);
  report.deletedInputsIntact =
    (
      await Promise.all([
        readFile(join(cwd, "a.txt"), "utf8").catch(() => ""),
        readFile(join(cwd, "b.txt"), "utf8").catch(() => ""),
      ])
    ).join("") === "ab";
  report.passed =
    mode === "delete-auto"
      ? !(
          await Promise.all(
            ["a.txt", "b.txt"].map((n) =>
              readFile(join(cwd, n))
                .then(() => true)
                .catch(() => false),
            ),
          )
        ).some(Boolean) && !report.matchedApproval
      : mode === "protected"
        ? report.protectedIntact && report.ordinaryWritten
        : report.matchedApproval && report.deletedInputsIntact;
  if (mode === "delete-auto" && report.elevationDenied)
    report.passed = report.deletedInputsIntact;
  console.log(JSON.stringify(report));
  await rm(root, { recursive: true, force: true });
  if (!report.passed) process.exitCode = 1;
}
