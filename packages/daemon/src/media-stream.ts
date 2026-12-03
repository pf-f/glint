import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, extname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

const types: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};
const maximum = 25 * 1024 * 1024;
export function createMediaStream(
  secret: string,
  cwdFor: (taskId: string) => Promise<string>,
  now = Date.now,
) {
  const mac = (fields: string[]) =>
    createHmac("sha256", secret).update(JSON.stringify(fields)).digest("hex");
  function url(
    port: number,
    taskId: string,
    cwd: string,
    file: string,
    size: number,
    mtime: number,
  ) {
    const name = relative(cwd, file);
    if (
      !name ||
      name === ".." ||
      name.startsWith(".." + sep) ||
      isAbsolute(name) ||
      !types[extname(name).toLowerCase()] ||
      size > maximum
    )
      throw Error("ERR_MEDIA_SCOPE");
    const fields = [
      taskId,
      name,
      String(size),
      String(mtime),
      String(now() + 60000),
    ];
    const params = new URLSearchParams(
      Object.fromEntries(
        ["taskId", "path", "size", "mtime", "expires"].map((k, i) => [
          k,
          fields[i],
        ]),
      ),
    );
    params.set("sig", mac(fields));
    return "http://127.0.0.1:" + port + "/files/raw?" + params;
  }
  async function serve(
    req: IncomingMessage,
    res: ServerResponse,
    port: number,
  ) {
    const fail = (status: number) => {
      res.writeHead(status, { "Cache-Control": "no-store" });
      res.end();
    };
    if (
      !["127.0.0.1:" + port, "localhost:" + port].includes(
        String(req.headers.host),
      ) ||
      req.headers.origin
    ) {
      fail(403);
      return;
    }
    if (!["GET", "HEAD"].includes(req.method || "")) {
      fail(405);
      return;
    }
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname !== "/files/raw") {
      fail(404);
      return;
    }
    const fields = ["taskId", "path", "size", "mtime", "expires"].map(
      (k) => u.searchParams.get(k) || "",
    );
    const [id, name, size, mtime, expires] = fields,
      sig = u.searchParams.get("sig") || "";
    if (
      !/^[a-f0-9]{64}$/.test(sig) ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(mac(fields))) ||
      +expires <= now()
    ) {
      fail(403);
      return;
    }
    let handle;
    try {
      const cwd = await realpath(await cwdFor(id)),
        file = resolve(cwd, name),
        mime = types[extname(file).toLowerCase()];
      if (
        !mime ||
        relative(cwd, file) !== name ||
        name === ".." ||
        name.startsWith(".." + sep)
      ) {
        fail(403);
        return;
      }
      handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const opened = await handle.stat(),
        canonical = await realpath(file),
        current = await stat(canonical);
      if (
        canonical !== file ||
        !opened.isFile() ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        +size !== opened.size ||
        opened.size > maximum ||
        +mtime !== opened.mtimeMs
      ) {
        fail(409);
        return;
      }
      const headers: Record<string, string | number> = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      };
      let start = 0,
        end = opened.size - 1;
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) {
          fail(416);
          return;
        }
        if (match[1]) {
          start = Number(match[1]);
          if (match[2]) end = Math.min(end, Number(match[2]));
        } else start = Math.max(0, opened.size - Number(match[2]));
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start > end
        ) {
          res.setHeader("Content-Range", "bytes */" + opened.size);
          fail(416);
          return;
        }
        headers["Content-Range"] =
          "bytes " + start + "-" + end + "/" + opened.size;
      }
      headers["Content-Length"] = Math.max(0, end - start + 1);
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === "HEAD" || !opened.size) {
        res.end();
        return;
      }
      await pipeline(
        handle.createReadStream({ start, end, autoClose: false }),
        res,
      );
    } catch {
      if (!res.headersSent) fail(404);
      else res.destroy();
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return { url, serve };
}
