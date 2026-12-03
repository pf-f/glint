import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, stat, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, isAbsolute } from "node:path";

export const exec = promisify(execFile);
export type Dict = Record<string, any>;
export type Provider = "codex" | "antigravity" | "opencode";
export const providers: Provider[] = ["codex", "antigravity", "opencode"];
export const names = {
  codex: "Codex CLI",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};
export interface Hooks {
  onStartupStage?: (stage: "pricing" | "launch" | "initialize" | "account" | "session" | "model") => void;
  onEvent?: (event: Dict) => unknown;
  onApproval?: (request: Dict) => Promise<any>;
  onQuestion?: (request: Dict) => Promise<any>;
  signal?: AbortSignal;
}
export function fail(message: string, code: string, delivery = "not_sent") {
  return Object.assign(new Error(message), { code, delivery });
}
export function checkProvider(value: string): Provider {
  if (!providers.includes(value as Provider))
    throw fail("未知助理", "ERR_PROVIDER_UNKNOWN");
  return value as Provider;
}
export async function executable(file: string) {
  if (!isAbsolute(file)) return false;
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
const shellPaths = new Map<string, Promise<string[]>>();
export function refreshDiscovery() {
  shellPaths.clear();
}
async function loginPaths() {
  const shell =
    process.env.SHELL ||
    (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const key = JSON.stringify([
    shell,
    homedir(),
    process.env.PATH,
    process.env.ZDOTDIR,
  ]);
  let cached = shellPaths.get(key);
  if (cached) return cached;
  cached = (async () => {
    if (process.platform === "win32") {
      const exe = join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "reg.exe",
      );
      const keys = [
        "HKCU\\Environment",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
      ];
      const found = await Promise.all(
        keys.map(async (target) => {
          try {
            const { stdout } = await exec(
              exe,
              ["query", target, "/v", "Path"],
              { timeout: 3000, maxBuffer: 65536 },
            );
            const value =
              stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im)?.[1] ||
              "";
            return value
              .replace(/%([^%]+)%/g, (_, k) => process.env[k] || "")
              .split(";");
          } catch {
            return [];
          }
        }),
      );
      return found.flat().filter(isAbsolute);
    }
    if (
      !isAbsolute(shell) ||
      !["zsh", "bash", "sh", "dash", "ksh", "fish"].includes(basename(shell))
    )
      return [];
    try {
      const marker = "__GLINT_LOGIN_PATH__";
      const input =
        basename(shell) === "fish"
          ? 'printf "\\n__GLINT_LOGIN_PATH__%s\\n" (string join : $PATH)'
          : 'printf "\\n__GLINT_LOGIN_PATH__%s\\n" "$PATH"';
      const { stdout } = await exec(shell, ["-ilc", input], {
        timeout: 3000,
        maxBuffer: 65536,
        cwd: homedir(),
      });
      return (stdout.split(/\r?\n/).find((v) => v.startsWith(marker)) || marker)
        .slice(marker.length)
        .split(delimiter)
        .filter(isAbsolute);
    } catch {
      return [];
    }
  })();
  if (shellPaths.size > 8) shellPaths.clear();
  shellPaths.set(key, cached);
  return cached;
}
export async function findBinary(name: string, custom?: string | null) {
  if (custom && (await executable(custom)))
    return { path: custom, source: "custom" };
  if (!/^[a-zA-Z0-9_.+-]+$/.test(name)) return null;
  const names =
    process.platform === "win32"
      ? [name + ".exe", name + ".cmd", name + ".bat", name]
      : [name];
  async function inDirs(dirs: string[], source: string) {
    for (const dir of new Set(dirs.filter(isAbsolute))) {
      for (const filename of names) {
        const path = join(dir, filename);
        if (await executable(path)) return { path, source };
      }
    }
    return null;
  }
  const direct = await inDirs(
    (process.env.PATH || "").split(delimiter),
    "path",
  );
  if (direct) return direct;
  const login = await inDirs(await loginPaths(), "path");
  if (login) return login;
  const home = homedir();
  const nvmRoot = join(home, ".nvm/versions/node");
  const versions = (
    await readdir(nvmRoot, { withFileTypes: true }).catch(() => [])
  )
    .filter((x) => x.isDirectory() && /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(x.name))
    .map((x) => x.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const dirs = [
    join(home, ".local/bin"),
    join(home, ".opencode/bin"),
    ...versions.map((version) => join(nvmRoot, version, "bin")),
    join(home, ".npm-global/bin"),
    join(home, ".volta/bin"),
    join(home, ".local/share/pnpm"),
    join(home, "Library/pnpm"),
    "/Library/Frameworks/R.framework/Resources/bin",
    join(home, "miniconda3/bin"),
    join(home, "miniforge3/bin"),
    join(home, "anaconda3/bin"),
    "/opt/homebrew/Caskroom/miniconda/base/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  if (process.platform === "win32") {
    dirs.push(
      join(home, "scoop/shims"),
      join(home, ".local/bin"),
      join(home, "anaconda3/Scripts"),
      join(home, "miniconda3/Scripts"),
      "D:\\miniconda3\\Scripts",
    );
    if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, "npm"));
    if (process.env.LOCALAPPDATA)
      dirs.push(
        ...[
          "Programs/OpenAI/Codex/bin",
          "Programs/antigravity/bin",
          "Programs/antigravity/resources/app/bin",
        ].map((d) => join(process.env.LOCALAPPDATA!, d)),
      );
    if (name === "opencode" && process.env.LOCALAPPDATA) {
      for (const appId of ["ai.opencode.desktop", "@opencodedesktop"]) {
        const path = join(process.env.LOCALAPPDATA, "Programs", appId, "resources", "opencode-cli.exe");
        if (await executable(path)) return { path, source: "desktop_bundle" };
      }
    }
  }
  const fallback = await inDirs(dirs, "desktop_bundle");
  if (fallback) return fallback;
  const bundle: Record<string, string> = {
    codex: "/Applications/Codex.app/Contents/Resources/codex",
    opencode: "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
    agy: "/Applications/Antigravity.app/Contents/Resources/bin/agy",
  };
  if (
    process.platform === "darwin" &&
    bundle[name] &&
    (await executable(bundle[name]))
  )
    return { path: bundle[name], source: "desktop_bundle" };
  return null;
}
