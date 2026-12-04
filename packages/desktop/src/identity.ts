import type { App } from "electron";
import { win32 } from "node:path";

export function setDesktopIdentity(
  app: Pick<App, "setName" | "setAppUserModelId" | "setToastActivatorCLSID">,
  platform = process.platform,
) {
  app.setName("Glint");
  if (platform === "win32") {
    // Match NSIS and keep the notification activator stable across launches.
    app.setAppUserModelId("app.glint.desktop");
    app.setToastActivatorCLSID("{9D5BB861-5227-4391-8FEB-28BC51B9E4A5}");
  }
}

// Electron can rewrite the per-user Start menu link when showing a toast.
// Check at delivery time because another installation may have replaced it.
export function ownsNotificationShortcut(
  appData: string,
  exe: string,
  readLink: (file: string) => { target: string; args?: string },
) {
  try {
    const link = win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Glint.lnk");
    const { target, args } = readLink(link);
    return !args && win32.isAbsolute(target) && win32.relative(exe, target) === "";
  } catch {
    return false;
  }
}
