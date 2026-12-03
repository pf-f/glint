import { z } from "zod";
import { fail } from "../providers/common.ts";
export const idRx = /^[a-z0-9][a-z0-9-]{0,63}$/;
const id = z.string().regex(idRx);
const text = z.string().refine((s) => !s.includes("\0"));
const field = text.refine((s) => s.trim().length > 0);
const relativeFile = field.refine(
  (v) =>
    /^(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(v) &&
    !v.split("/").some((x) => x === "." || x === ".."),
);
const starters = z
  .array(
    z.object({
      title: field,
      prompt: field,
      titleEn: field.optional(),
      promptEn: field.optional(),
    }),
  )
  .max(4);
const envMap = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,100}$/), text)
  .refine((env) =>
    Object.entries(env).every(
      ([key, v]) =>
        v.length <= 2048 &&
        (!(
          /(token|secret|passw(or)?d|credential|api_?key|private_?key|access_?key)/i.test(
            key,
          ) || v.includes("${")
        ) ||
          v === "${" + key + "}"),
    ),
  );
const server = z
  .object({
    name: id,
    label: field.optional(),
    transport: z.enum(["stdio", "http"]).default("stdio"),
    command: field.optional(),
    args: z.array(text).max(128).default([]),
    url: field.optional(),
    env: envMap.default({}),
    enabledByDefault: z.boolean().default(true),
  })
  .superRefine((s, ctx) => {
    if (s.transport === "stdio") {
      if (!s.command || s.url)
        ctx.addIssue({ code: "custom", message: "stdio MCP 需要命令。" });
    } else {
      let u: URL | undefined;
      try {
        u = new URL(s.url ?? "");
      } catch {}
      if (
        !u ||
        !["http:", "https:"].includes(u.protocol) ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        s.command ||
        s.args.length ||
        Object.keys(s.env).length
      )
        ctx.addIssue({
          code: "custom",
          message: "HTTP MCP 需要不含凭据的 HTTP 地址。",
        });
    }
  })
  .transform((s) => ({
    ...s,
    label: s.label ?? s.name,
    ...(s.url ? { url: new URL(s.url).href } : {}),
  }));
const environment = z
  .object({
    showPicker: z.boolean().default(false),
    ecosystems: z.array(z.enum(["conda", "uv", "system"])).default([]),
    languages: z.array(z.enum(["python", "r"])).default([]),
    recommendedPackages: z.array(field).default([]),
  })
  .prefault({});
const workspace = z
  .object({
    defaultPanels: z
      .array(z.enum(["files", "preview", "diff", "terminal"]))
      .default(["files"]),
    defaultPermission: z
      .enum(["read_only", "workspace_auto", "full_access"])
      .default("workspace_auto"),
    suggestProtectedDirs: z
      .array(
        field.refine(
          (v) => relativeFile.safeParse(v.replace(/\/$/, "")).success,
        ),
      )
      .default([]),
    starters: starters.default([]),
  })
  .prefault({});
export const ProfileManifestSchema = z.object({
  id,
  name: field,
  description: text.default(""),
  version: z
    .union([field, z.number().int()])
    .transform(String)
    .default("1.0.0"),
  icon: field.default("sparkles"),
  extends: z.array(id).max(8).default([]),
  instructionsFile: relativeFile.default("instructions.md"),
  skillsDir: id.optional(),
  environment,
  workspaceDefaults: workspace,
  starters: starters.optional(),
  mcpServers: z
    .array(server)
    .max(12)
    .refine((v) => new Set(v.map((s) => s.name)).size === v.length)
    .default([]),
});
export function manifest(value: unknown, key: string) {
  const r = ProfileManifestSchema.safeParse(value);
  if (!r.success || r.data.id !== key)
    throw fail(
      "场景清单无效，请检查标识、继承、工具和工作区默认项。",
      "ERR_PROFILE_INVALID",
    );
  const s = r.data,
    cards = s.starters ?? s.workspaceDefaults.starters;
  return {
    ...s,
    starters: cards,
    workspaceDefaults: { ...s.workspaceDefaults, starters: cards },
  };
}
