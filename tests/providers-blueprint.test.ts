import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { exec } from "../packages/daemon/src/providers/common.ts";
import { createProfiles } from "../packages/daemon/src/profiles/index.ts";
import { environmentInspector } from "../packages/daemon/src/profiles/cache.ts";
import { workspaceReadScope } from "../packages/daemon/src/providers/permissions.ts";
import { protectedEdit } from "../packages/daemon/src/providers/guard.ts";
import { quoteWindowsArg } from "../packages/daemon/src/providers/windows.ts";
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-scenes-"))),
    cwd = join(root, "work"),
    dataDir = join(root, "host");
  await mkdir(cwd);
  return {
    root,
    cwd,
    dataDir,
    profiles: createProfiles(dataDir),
    finish: () => rm(root, { recursive: true, force: true }),
  };
}
test("inherited profile fields and local skills survive text-only changes; cycles and inline credentials rejected", async () => {
  const x = await fixture();
  try {
    const spec = {
      id: "custom-child",
      name: "Child",
      extends: ["data-analysis"],
      mcpServers: [
        {
          name: "http-local",
          transport: "http",
          url: "http://127.0.0.1:8181/mcp",
          enabledByDefault: false,
        },
      ],
    };
    await x.profiles.call("profile.saveCustom", {
      manifest: spec,
      instructionsMarkdown: "Custom instructions",
      skills: [{ id: "example", content: "Supplement." }],
    });
    await x.profiles.call("profile.saveCustom", {
      manifest: spec,
      instructionsMarkdown: "Revised instructions",
    });
    const d = await x.profiles.detail(spec.id);
    assert.equal(d.manifest.environment.showPicker, true);
    assert.match(d.instructionsMarkdown, /Revised instructions/);
    assert(
      d.skillFiles.some((e) => e.id === "bio-matrix-check") &&
        d.skillFiles.some((e) => e.id === "example"),
    );
    assert(
      d.manifest.mcpServers.some(
        (m: Record<string, any>) =>
          m.name === "http-local" && m.transport === "http",
      ),
    );
    for (const bad of [
      { ...spec, extends: [spec.id] },
      {
        ...spec,
        mcpServers: [
          {
            name: "bad",
            command: "ruby",
            env: { API_TOKEN: "synthetic-not-a-credential" },
          },
        ],
      },
      {
        ...spec,
        mcpServers: [
          {
            name: "bad",
            transport: "http",
            url: "https://example.invalid/?token=synthetic",
          },
        ],
      },
    ])
      await assert.rejects(
        x.profiles.call("profile.saveCustom", {
          manifest: bad,
          instructionsMarkdown: "bad",
        }),
        { code: "ERR_PROFILE_INVALID" },
      );
    assert.match(
      (await x.profiles.detail(spec.id)).instructionsMarkdown,
      /Revised instructions/,
    );
  } finally {
    await x.finish();
  }
});
test("export preview is read-only; digest binds content; repeated apply and conflict-aware revert preserve bytes", async () => {
  const x = await fixture();
  const { cwd, profiles } = x;
  try {
    await exec("git", ["-C", cwd, "init", "--quiet"]);
    const rule = "\ufeffBy user.\r\n";
    await writeFile(join(cwd, "AGENTS.md"), rule);
    await exec("git", ["-C", cwd, "add", "AGENTS.md"]);
    await exec("git", [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    ]);
    const status = async () =>
        (
          await exec("git", ["-C", cwd, "status", "--porcelain=v1"])
        ).stdout.trim(),
      oldExclude = await readFile(join(cwd, ".git/info/exclude"), "utf8");
    const p = { cwd, profileId: "data-analysis" };
    const preview = async () =>
      (await profiles.call("profile.previewWorkspaceExport", p)) as any;
    const apply = (digest: string) =>
      profiles.call("profile.applyWorkspaceExport", {
        ...p,
        expectedDigest: digest,
      });
    let v = await preview();
    assert.equal(await status(), "");
    assert(
      v.trackedRuleFile &&
        v.files.some(
          (x: any) => x.path === ".agents/skills/bio-matrix-check/SKILL.md",
        ),
    );
    await writeFile(join(cwd, "AGENTS.md"), "user changed before click\n");
    await assert.rejects(apply(v.digest), {
      code: "ERR_PROFILE_EXPORT_CONFLICT",
    });
    await writeFile(join(cwd, "AGENTS.md"), rule);
    v = await preview();
    await apply(v.digest);
    await apply(v.digest);
    const applied = await readFile(join(cwd, "AGENTS.md"), "utf8");
    assert(applied.startsWith(rule));
    assert.equal((applied.match(/GLINT:PROFILE:BEGIN/g) || []).length, 1);
    assert.equal(await status(), "M AGENTS.md");
    assert.equal((await preview()).conflicts.length, 0);
    await writeFile(join(cwd, "AGENTS.md"), applied + "post-export user edit");
    assert((await preview()).conflicts.includes("AGENTS.md"));
    await assert.rejects(
      profiles.call("profile.revertWorkspaceExport", { cwd }),
      { code: "ERR_PROFILE_EXPORT_CONFLICT" },
    );
    assert.match(await readFile(join(cwd, "AGENTS.md"), "utf8"), /user edit$/);
    await writeFile(join(cwd, "AGENTS.md"), applied);
    await profiles.call("profile.revertWorkspaceExport", { cwd });
    assert.equal(await readFile(join(cwd, "AGENTS.md"), "utf8"), rule);
    assert.equal(await status(), "");
    assert.equal(
      await readFile(join(cwd, ".git/info/exclude"), "utf8"),
      oldExclude,
    );
    assert.deepEqual((await readdir(cwd)).sort(), [".git", "AGENTS.md"]);
  } finally {
    await x.finish();
  }
});
test("export rejects conflicting scenes and target file aliases", async () => {
  const x = await fixture();
  try {
    const def = { id: "brief", name: "Brief" },
      p = { cwd: x.cwd, profileId: "brief" };
    await x.profiles.call("profile.saveCustom", {
      manifest: def,
      instructionsMarkdown: "V1",
    });
    const preview = (await x.profiles.call(
      "profile.previewWorkspaceExport",
      p,
    )) as any;
    await x.profiles.call("profile.applyWorkspaceExport", {
      ...p,
      expectedDigest: preview.digest,
    });
    await x.profiles.call("profile.saveCustom", {
      manifest: def,
      instructionsMarkdown: "V2",
    });
    assert(
      ((await x.profiles.call("profile.previewWorkspaceExport", p)) as any)
        .conflicts.length,
    );
    await assert.rejects(
      x.profiles.call("profile.applyWorkspaceExport", {
        ...p,
        expectedDigest: preview.digest,
      }),
      { code: "ERR_PROFILE_EXPORT_CONFLICT" },
    );
    await x.profiles.call("profile.revertWorkspaceExport", p);
    if (process.platform !== "win32") {
      await writeFile(join(x.root, "target"), "user");
      await symlink(join(x.root, "target"), join(x.cwd, "AGENTS.md"));
      await assert.rejects(
        x.profiles.call("profile.previewWorkspaceExport", p),
        { code: "ERR_PROFILE_EXPORT_CONFLICT" },
      );
      assert.equal(await readFile(join(x.root, "target"), "utf8"), "user");
    }
  } finally {
    await x.finish();
  }
});
test("interpreter report disk cache retains only public metadata and expires independently of actual launch probes", async () => {
  const x = await fixture();
  let n = 0;
  try {
    const p = { cwd: x.cwd, envKey: "python:/fixture" },
      get = environmentInspector(x.dataDir, async () => ({
        key: p.envKey,
        valid: true,
        pythonVersion: String(++n),
        GLINT_SYNTHETIC_TEST: "synthetic-private-value",
      }));
    assert.equal((await get(p)).pythonVersion, "1");
    assert.equal((await get({ ...p, cachedOnly: true })).cached, true);
    const dir = join(x.dataDir, "env-cache"),
      f = join(dir, (await readdir(dir))[0]!),
      body = await readFile(f, "utf8");
    assert(!body.includes("synthetic-private"));
    const stale = JSON.parse(body);
    stale.at = Date.now() - 25 * 3600000;
    await writeFile(f, JSON.stringify(stale));
    await assert.rejects(get({ ...p, cachedOnly: true }), {
      code: "ERR_ENV_UNAVAILABLE",
    });
    assert.equal((await get({ ...p, forceRefresh: true })).pythonVersion, "2");
  } finally {
    await x.finish();
  }
});
test("remembered read matches one real file and typed edits identify exact protected ancestors", async () => {
  const x = await fixture();
  try {
    await mkdir(join(x.cwd, "raw"));
    await writeFile(join(x.cwd, "raw", "table"), "ok");
    const method = "session/request_permission",
      request = {
        options: [{ kind: "allow_once" }],
        toolCall: {
          kind: "read",
          name: "read_file",
          rawInput: { filePath: "raw/table" },
        },
      };
    assert(workspaceReadScope(x.cwd, method, request));
    assert.equal(
      workspaceReadScope(x.cwd, method, {
        ...request,
        toolCall: {
          ...request.toolCall,
          rawInput: { filePath: "raw/table", command: "noop" },
        },
      }),
      null,
    );
    assert(
      await protectedEdit(x.cwd, ["raw"], method, {
        toolCall: { kind: "edit", rawInput: { path: "raw/new" } },
      }),
    );
    assert.equal(
      await protectedEdit(x.cwd, ["raw"], method, {
        toolCall: { kind: "edit", rawInput: { path: "report.tsv" } },
      }),
      false,
    );
    assert.equal(
      quoteWindowsArg("C:\\Program Files\\Glint\\"),
      '"C:\\Program Files\\Glint\\\\"',
    );
    assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
  } finally {
    await x.finish();
  }
});
test("OpenCode read permissions accept the workspace alias but reject file and inner directory links", {skip:process.platform==="win32"}, async t => {
  const x=await fixture();
  t.after(x.finish);
  const alias=join(x.root,"work-alias");
  await symlink(x.cwd,alias,"dir");
  await writeFile(join(x.cwd,"note.txt"),"test");
  await symlink(join(x.cwd,"note.txt"),join(x.cwd,"link"));
  await symlink(x.root,join(x.cwd,"linked-dir"),"dir");
  const scope=(path:string)=>workspaceReadScope(alias,"session/request_permission",{
    options:[{kind:"allow_once"}],toolCall:{kind:"read",name:"read",rawInput:{path}}});
  const expected=scope("note.txt");
  assert.ok(expected);
  assert.equal(scope(join(alias,"note.txt")),expected);
  assert.equal(scope(join(x.cwd,"note.txt")),expected);
  assert.equal(scope("link"),null);
  assert.equal(scope("linked-dir/work/note.txt"),null);
  assert.equal(scope("linked-dir/../note.txt"),null);
  assert.equal(scope(join(x.root,"outside")),null);
});
test(
  "discover login-shell PATH with a controlled marker and honor a manual override",
  { skip: process.platform !== "darwin" },
  async () => {
    const x = await fixture();
    try {
      const tools = join(x.root, "tools");
      await mkdir(tools);
      const bin = join(tools, "glint_test_bin");
      await writeFile(bin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      await writeFile(
        join(x.root, ".zshrc"),
        'export PATH="' + tools + ':$PATH"\n',
      );
      const mod = pathToFileURL(
        join(process.cwd(), "packages/daemon/src/providers/common.ts"),
      ).href;
      const code =
        "const m=await import(" +
        JSON.stringify(mod) +
        ');console.log(JSON.stringify([await m.findBinary("glint_test_bin"),await m.findBinary("glint_test_bin",process.execPath)]));';
      const { stdout } = await exec(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", code],
        {
          env: {
            ...process.env,
            HOME: x.root,
            ZDOTDIR: x.root,
            SHELL: "/bin/zsh",
            PATH: "/usr/bin:/bin",
          },
        },
      );
      const rows = JSON.parse(stdout);
      assert.equal(rows[0].path, bin);
      assert.equal(rows[1].source, "custom");
    } finally {
      await x.finish();
    }
  },
);

test("OpenCode price proof retries a transient official response once and never consults another source", async () => {
  const { officialFreeModels, pricingUrl } =
    await import("../packages/daemon/src/providers/free.ts");
  let calls = 0;
  const result = await officialFreeModels(async (url) => {
    assert.equal(url, pricingUrl);
    calls++;
    return calls === 1
      ? new Response("", { status: 503, headers: { "retry-after": "0" } })
      : Response.json({
          data: [
            {
              id: "test-free",
              cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            },
          ],
        });
  });
  assert.equal(calls, 2);
  assert(result.has("opencode/test-free"));
  calls = 0;
  await assert.rejects(
    officialFreeModels(async () => {
      calls++;
      return new Response("", { status: 403 });
    }),
    { code: "ERR_FREE_MODEL_UNCONFIRMED" },
  );
  assert.equal(calls, 1);
});
