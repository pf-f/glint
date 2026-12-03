import { dragMedia, useWheelZoom } from "./MediaControls";
import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import {
  getDocument,
  GlobalWorkerOptions,
  PDFDataRangeTransport,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { ErrorLine, IconButton, errText, rpc, useT } from "./shared";

GlobalWorkerOptions.workerSrc = workerUrl;
const chunkSize = 65536;
export default function PdfPreview({ host, taskId, file, zoom, setZoom }) {
  const t = useT(),
    viewport = useRef(null),
    canvas = useRef(null);
  useWheelZoom(viewport, true, setZoom);
  const [pdf, setPdf] = useState(null),
    [page, setPage] = useState(1),
    [width, setWidth] = useState(0),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true,
      loading;
    setError("");
    setPdf(null);
    const read = async (offset, length) => {
      const response = await rpc(host, "fs.readChunk", {
        taskId,
        relOrAbsPath: file.path,
        mtimeMs: file.mtimeMs,
        offset,
        length,
      });
      return Uint8Array.from(atob(response.base64), (ch) => ch.charCodeAt(0));
    };
    async function open() {
      const initial = await read(0, Math.min(chunkSize, file.size));
      if (!active) return;
      class RangeTransport extends PDFDataRangeTransport {
        async requestDataRange(begin, end) {
          try {
            const received = new Uint8Array(end - begin);
            for (let offset = begin; active && offset < end; ) {
              const data = await read(
                offset,
                Math.min(end - offset, 256 * 1024),
              );
              if (!data.length) throw Error("ERR_MEDIA_RANGE");
              if (!active) return;
              received.set(data, offset - begin);
              offset += data.length;
            }
            if (active) this.onDataRange(begin, received);
          } catch (e) {
            if (active) {
              setError(errText(e));
              loading?.destroy().catch(() => {});
            }
          }
        }
      }
      const transport = new RangeTransport(file.size, initial);
      loading = getDocument({
        range: transport,
        rangeChunkSize: chunkSize,
        disableStream: true,
        disableAutoFetch: true,
        useSystemFonts: true,
        useWasm: false,
        isEvalSupported: false,
      });
      const document = await loading.promise;
      if (active) {
        setPage((p) => Math.min(p, document.numPages));
        setPdf(document);
      }
    }
    open().catch((e) => active && setError(errText(e)));
    return () => {
      active = false;
      loading?.destroy().catch(() => {});
    };
  }, [host, taskId, file.path, file.size, file.mtimeMs]);
  useEffect(() => {
    const element = viewport.current;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!pdf || !width) return;
    let active = true,
      render;
    async function paint() {
      const selected = await pdf.getPage(page);
      if (!active) return;
      const normal = selected.getViewport({ scale: 1 });
      const dimensions = selected.getViewport({
        scale: ((Math.max(1, width - 18) / normal.width) * zoom) / 100,
      });
      const density = Math.min(
        devicePixelRatio || 1,
        2,
        Math.sqrt(8000000 / (dimensions.width * dimensions.height)),
      );
      const staging = document.createElement("canvas");
      staging.width = Math.max(1, Math.round(dimensions.width * density));
      staging.height = Math.max(1, Math.round(dimensions.height * density));
      render = selected.render({
        canvas: staging,
        viewport: dimensions,
        transform: [density, 0, 0, density, 0, 0],
      });
      await render.promise;
      if (!active || !canvas.current) return;
      const visible = canvas.current;
      visible.width = staging.width;
      visible.height = staging.height;
      visible.style.width = dimensions.width + "px";
      visible.style.height = dimensions.height + "px";
      visible.getContext("2d").drawImage(staging, 0, 0);
      visible.dataset.page = String(page);
    }
    paint().catch((e) => active && setError(errText(e)));
    return () => {
      active = false;
      render?.cancel();
    };
  }, [pdf, page, width, zoom]);
  return (
    <div className="pdf-view">
      <div className="paginate">
        <IconButton
          icon={ArrowLeft}
          label={t("上一页", "Previous page")}
          disabled={!pdf || page === 1}
          onClick={() => setPage((v) => v - 1)}
        />
        <span>
          {pdf ? page + " / " + pdf.numPages : t("正在打开…", "Opening…")}
        </span>
        <IconButton
          icon={ArrowRight}
          label={t("下一页", "Next page")}
          disabled={!pdf || page >= pdf.numPages}
          onClick={() => setPage((v) => v + 1)}
        />
      </div>
      <ErrorLine>{error}</ErrorLine>
      <div className="pdf-viewport" ref={viewport} onPointerDown={dragMedia}>
        <canvas
          ref={canvas}
          aria-label={t("PDF 第", "PDF page ") + page + t(" 页", "")}
        />
      </div>
    </div>
  );
}
