const drive = /^[a-z]:[\\/]/i;

// A drive letter is otherwise parsed as a URL scheme and removed by DOMPurify.
export function localDriveUrl(href: string) {
  return drive.test(href) ? "file:///" + href.replaceAll("\\", "/") : href;
}

export function markdownFile(href: string, cwd: string, previousCwd?: string) {
  if (!href || href.startsWith("#") || /%2f|%5c/i.test(href)) return null;
  const windows = drive.test(cwd);
  if (!windows && (!cwd.startsWith("/") || cwd.startsWith("//"))) return null;
  function folder(value: string) {
    const normalized = windows
      ? "/" + value[0]!.toUpperCase() + value.slice(1).replaceAll("\\", "/")
      : value;
    return normalized.replace(/\/+$/, "") + "/";
  }
  const root = folder(cwd);
  try {
    const base = new URL("file:///");
    base.pathname = root.replaceAll("%", "%25");
    const url = new URL(localDriveUrl(href), base);
    if (url.protocol !== "file:" || url.hostname) return null;
    let file = decodeURIComponent(url.pathname);
    if (/[\0\\]/.test(file) || file.endsWith("/")) return null;
    if (windows) {
      if (!/^\/[a-z]:\//i.test(file) || file.slice(3).includes(":")) return null;
      file = "/" + file[1]!.toUpperCase() + file.slice(2);
      if (file.slice(4).split("/").some(part => /[. ]$/.test(part))) return null;
    }
    if (previousCwd && drive.test(previousCwd) === windows && !file.startsWith(root)) {
      const old = folder(previousCwd);
      if (file.startsWith(old)) file = root + file.slice(old.length);
    }
    if (!file.startsWith(root)) return null;
    return windows ? file.slice(1).replaceAll("/", "\\") : file;
  } catch {
    return null;
  }
}
