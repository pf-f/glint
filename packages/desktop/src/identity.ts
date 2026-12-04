import type { App } from "electron";

export function setDesktopIdentity(
  app: Pick<App, "setName" | "setAppUserModelId">,
  platform = process.platform,
) {
  app.setName("Glint");
  // Match NSIS before Electron can register a fallback notification shortcut.
  if (platform === "win32") app.setAppUserModelId("app.glint.desktop");
}
