import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { exec, fail } from "./common.ts";

export type CodexEnvironment = { CODEX_HOME?: string; CODEX_SQLITE_HOME?: string };
let shellEnvironment: { key: string; value: Promise<CodexEnvironment> } | undefined;

// Finder-launched daemons do not always inherit variables from the user's
// terminal. Only request these two directory settings; never import credentials.
export async function codexEnvironment(): Promise<CodexEnvironment> {
  const result: CodexEnvironment = {};
  const shell = process.env.SHELL || "/bin/sh";
  let login: CodexEnvironment = {};
  if (process.platform === "darwin" && isAbsolute(shell) &&
      ["sh", "zsh", "bash", "fish", "ksh", "dash"].includes(basename(shell)) &&
      (!process.env.CODEX_HOME || !process.env.CODEX_SQLITE_HOME)) {
    const key = JSON.stringify([shell, homedir(), process.env.ZDOTDIR, process.env.CODEX_HOME, process.env.CODEX_SQLITE_HOME]);
    if (shellEnvironment?.key !== key) {
      const value = exec(shell, ["-ilc", 'printf "\n__GLINT_CODEX_HOME__%s\n__GLINT_CODEX_SQLITE_HOME__%s\n" "$CODEX_HOME" "$CODEX_SQLITE_HOME"'], {
        cwd: homedir(), timeout: 3000, maxBuffer: 65536,
      }).then(({ stdout }) => {
        const values: CodexEnvironment = {};
        for (const name of ["CODEX_HOME", "CODEX_SQLITE_HOME"] as const) {
          const prefix = "__GLINT_" + name + "__";
          const path = stdout.split(/\r?\n/).find((row) => row.startsWith(prefix))?.slice(prefix.length);
          if (path) values[name] = path;
        }
        return values;
      }).catch(() => ({}));
      shellEnvironment = { key, value };
    }
    login = await shellEnvironment.value;
  }
  for (const name of ["CODEX_HOME", "CODEX_SQLITE_HOME"] as const) {
    const path = process.env[name] || login[name];
    if (path) result[name] = resolve(path);
  }
  return result;
}

export function codexHome(env: CodexEnvironment) {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

export function codexGroupingScope(env: CodexEnvironment) {
  return JSON.stringify([codexHome(env), env.CODEX_SQLITE_HOME]);
}

export function legacyCodexIdentity(p: { [key: string]: any }) {
  if (p.nativeStorageRoute === undefined || p.nativeStorageRoute === null)
    return undefined;
  if (
    p.nativeStorageRoute !== "legacy_codex" ||
    p.providerId !== "codex" ||
    typeof p.vendorSessionId !== "string" ||
    !p.vendorSessionId.trim() ||
    typeof p.modelId !== "string" ||
    !p.modelId.trim()
  )
    throw fail(
      "旧版配置仅可用于恢复已记录的 Codex 会话。",
      "ERR_BRANCH_UNAVAILABLE",
    );
  return p.vendorSessionId as string;
}
