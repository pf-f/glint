import type { App } from "electron";
import { randomUUID } from "node:crypto";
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

function xmlText(text: string) {
  return String(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/gu, "\uFFFD")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function windowsTaskToast(options: { title: string; body: string; silent: boolean }) {
  // Electron's Windows COM activator matches tag in the launch arguments to
  // a live Notification's id. The default toast omits those arguments.
  const id = randomUUID();
  const toastXml = `<toast launch="type=click&amp;tag=${id}">` +
    `<visual><binding template="ToastGeneric"><text>${xmlText(options.title)}</text>` +
    `<text>${xmlText(options.body)}</text></binding></visual>` +
    (options.silent ? '<audio silent="true"/>' : "") + "</toast>";
  return { ...options, id, toastXml };
}
