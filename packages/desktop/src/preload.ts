import { contextBridge, ipcRenderer } from "electron";
// Start Host work after the renderer has had an opportunity to paint its first frame.
const firstFrame = new Promise<void>((resolve) => {
  window.addEventListener("DOMContentLoaded", () => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    // Hidden or minimized windows can have their animation frames suspended.
    setTimeout(resolve, 500);
  }, { once: true });
});
contextBridge.exposeInMainWorld("glint", {
  rpc: (hostId: string, method: string, params: Record<string, unknown> = {}) =>
    firstFrame.then(() => ipcRenderer.invoke("glint:rpc", hostId, method, params)),
  onEvent: (callback: (value: unknown) => void) => {
    const f = (_event: unknown, value: unknown) => callback(value);
    ipcRenderer.on("glint:event", f);
    if (ipcRenderer.listenerCount("glint:event") === 1) ipcRenderer.send("glint:events-ready");
    return () => ipcRenderer.removeListener("glint:event", f);
  },
  pickDirectory: () => ipcRenderer.invoke("glint:pick", "directory"),
  pickFile: () => ipcRenderer.invoke("glint:pick", "file"),
  desktopInfo: () => ipcRenderer.invoke("glint:desktopInfo"),
  version: () => ipcRenderer.invoke("glint:version"),
  badge: (count: number) => ipcRenderer.send("glint:badge", count),
  openHostLogin: (hostId: string) =>
    ipcRenderer.invoke("glint:hostLogin", hostId),
  authenticateSsh: (hostId: string, credential: string, kind: "password" | "passphrase", deployKey: boolean) =>
    ipcRenderer.invoke("glint:hostAuthenticateSsh", hostId, credential, kind, deployKey),
  openProviderLogin: (host: string, provider: string) =>
    ipcRenderer.invoke("glint:login", host, provider),
  openNativeSession: (host: string, taskId: string, expectedSegmentId: string, destination?: string) =>
    ipcRenderer.invoke("glint:nativeSession", host, taskId, expectedSegmentId, destination),
  openFile: (host: string, taskId: string, file: string) =>
    ipcRenderer.invoke("glint:openFile", host, taskId, file),
  revealFile: (host: string, taskId: string, file: string) =>
    ipcRenderer.invoke("glint:revealFile", host, taskId, file),
});
