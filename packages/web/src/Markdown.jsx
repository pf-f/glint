import loadMermaid from "virtual:glint-mermaid";
import React, { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { localDriveUrl, markdownFile } from "./markdownFiles.ts";
import { useT } from "./shared";
import "./styles/diagram.css";

let sequence = 0;

function sizeDiagram(frame, fitLabel, actualLabel, regionLabel) {
  const svg = frame.querySelector(":scope > svg");
  const width = svg?.viewBox?.baseVal.width;
  if (!Number.isFinite(width) || width <= 0) return;

  // Mermaid's default width="100%" shrinks text together with the drawing.
  // Compare the original viewBox against the available width even when fitted.
  const viewport = document.createElement("div");
  viewport.className = "diagram-viewport";
  viewport.id = svg.id + "-viewport";
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", regionLabel);
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "diagram-scale";
  toggle.setAttribute("aria-controls", viewport.id);
  svg.style.width = width + "px";
  svg.style.height = "auto";
  viewport.append(svg);
  frame.append(toggle, viewport);
  let fit = false;
  function update() {
    const overflow = width > viewport.clientWidth + 0.5;
    toggle.hidden = !overflow;
    toggle.textContent = fit ? actualLabel : fitLabel;
    svg.style.maxWidth = fit ? "100%" : "none";
    viewport.tabIndex = overflow && !fit ? 0 : -1;
  }
  toggle.addEventListener("click", () => {
    fit = !fit;
    update();
  });
  update();
  let lastWidth = viewport.clientWidth;
  const observer = new ResizeObserver(() => {
    if (viewport.clientWidth === lastWidth) return;
    lastWidth = viewport.clientWidth;
    update();
  });
  observer.observe(viewport);
  return observer;
}

function resolvedTheme() {
  return document.documentElement.dataset.resolvedTheme === "dark" ? "dark" : "light";
}

function mermaidConfig(theme) {
  const dark = theme === "dark";
  return {
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    look: "classic",
    theme: "base",
    flowchart: { htmlLabels: false, curve: "basis", nodeSpacing: 34, rankSpacing: 42 },
    themeVariables: dark
      ? {
          darkMode: true,
          background: "transparent",
          dropShadow: "none",
          primaryColor: "#22232c",
          primaryTextColor: "#ececf1",
          primaryBorderColor: "#3c3e4d",
          secondaryColor: "#1d1e26",
          secondaryBorderColor: "#343644",
          tertiaryColor: "#1a1b22",
          lineColor: "#8e94a8",
          textColor: "#ececf1",
          mainBkg: "#22232c",
          nodeBorder: "#3c3e4d",
          clusterBkg: "#1a1b22",
          clusterBorder: "#343644",
          edgeLabelBackground: "#1a1a1e",
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI Variable", "PingFang SC", sans-serif',
          fontSize: "13px",
        }
      : {
          darkMode: false,
          background: "transparent",
          dropShadow: "none",
          primaryColor: "#ffffff",
          primaryTextColor: "#1d202a",
          primaryBorderColor: "#cfd3df",
          secondaryColor: "#f5f6f7",
          secondaryBorderColor: "#d9dce6",
          tertiaryColor: "#eef0f5",
          lineColor: "#626979",
          textColor: "#1d202a",
          mainBkg: "#ffffff",
          nodeBorder: "#cfd3df",
          clusterBkg: "#f5f6f7",
          clusterBorder: "#d9dce6",
          edgeLabelBackground: "#f5f6f7",
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI Variable", "PingFang SC", sans-serif',
          fontSize: "13px",
        },
    maxTextSize: 30000,
  };
}

function useThrottledText(text, streaming) {
  const [shown, setShown] = useState(text);
  const lastAt = useRef(0);
  const timer = useRef(null);
  useEffect(() => {
    if (!streaming) {
      clearTimeout(timer.current);
      timer.current = null;
      lastAt.current = 0;
      setShown(text);
      return;
    }
    const elapsed = performance.now() - lastAt.current;
    if (elapsed >= 65) {
      clearTimeout(timer.current);
      timer.current = null;
      lastAt.current = performance.now();
      setShown(text);
      return;
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      lastAt.current = performance.now();
      setShown(text);
    }, Math.max(16, 65 - elapsed));
    return () => clearTimeout(timer.current);
  }, [text, streaming]);
  return streaming ? shown : text;
}

const Markdown = memo(function Markdown({ text, cwd, previousCwd, onFile, streaming = false }) {
  const t = useT();
  const root = useRef(null),
    openFile = useRef(onFile);
  openFile.current = onFile;
  const renderedText = useThrottledText(text || "", streaming);
  const hasMermaid = !streaming && /```mermaid\b/i.test(renderedText);
  const [theme, setTheme] = useState(resolvedTheme);
  useEffect(() => {
    if (!hasMermaid) return;
    setTheme(resolvedTheme());
    const observer = new MutationObserver(() => setTheme(resolvedTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-resolved-theme"],
    });
    return () => observer.disconnect();
  }, [hasMermaid]);
  const copyLabel = t("复制", "Copy");
  const copiedLabel = t("已复制", "Copied");
  const fitLabel = t("适配宽度", "Fit width");
  const actualLabel = t("原始大小", "Actual size");
  const regionLabel = t("Mermaid 图表", "Mermaid diagram");
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    let active = true;
    const copyTimers = new Set();
    const diagramObservers = [];
    const parsed = marked.parse(renderedText, {
      async: false, gfm: true,
      walkTokens(token) {
        if (token.type === "link") token.href = localDriveUrl(token.href);
      },
    });
    const fragment = DOMPurify.sanitize(parsed, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_URI_REGEXP:
        /^(?:https?:|file:|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
      USE_PROFILES: { html: true },
      FORBID_TAGS: [
        "img",
        "video",
        "audio",
        "source",
        "iframe",
        "form",
        "input",
        "button",
        "style",
        "object",
        "embed",
        "link",
        "meta",
      ],
      FORBID_ATTR: ["style", "srcset", "src", "className"],
    });
    fragment.querySelectorAll("a").forEach((a) => {
      const url = a.getAttribute("href") || "";
      if (!/^https?:\/\//i.test(url)) {
        a.removeAttribute("href");
        if (!url || url.startsWith("#") || !cwd || !openFile.current) return;
        const path = markdownFile(url, cwd, previousCwd);
        if (!path) return;
        a.setAttribute("href", "#");
        a.title = path;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          openFile.current?.(path);
        });
      } else {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
    });
    fragment.querySelectorAll("table").forEach((table) => {
      const wrap = document.createElement("div");
      wrap.className = "md-table-wrap";
      table.replaceWith(wrap);
      wrap.appendChild(table);
    });
    if (!streaming) {
      fragment.querySelectorAll("pre").forEach((pre) => {
        const code = pre.querySelector(":scope > code");
        if (code?.classList.contains("language-mermaid")) return;
        const langMatch = code?.className.match(/language-([a-z0-9_+#.-]+)/i);
        const lang = langMatch ? langMatch[1] : "";
        const wrap = document.createElement("div");
        wrap.className = "md-code-block";
        const bar = document.createElement("div");
        bar.className = "md-code-bar";
        const badge = document.createElement("span");
        badge.className = "md-code-lang";
        badge.textContent = lang || "code";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-code-copy";
        btn.textContent = copyLabel;
        btn.addEventListener("click", () => {
          const raw = code?.textContent ?? pre.textContent ?? "";
          navigator.clipboard?.writeText(raw).then(() => {
            btn.textContent = copiedLabel;
            btn.dataset.copied = "true";
            const timer = setTimeout(() => {
              copyTimers.delete(timer);
              btn.textContent = copyLabel;
              delete btn.dataset.copied;
            }, 1500);
            copyTimers.add(timer);
          }).catch(() => {});
        });
        bar.append(badge, btn);
        pre.replaceWith(wrap);
        wrap.append(bar, pre);
      });
    }
    node.replaceChildren(fragment);
    if (streaming) {
      return () => {
        active = false;
        copyTimers.forEach((timer) => clearTimeout(timer));
      };
    }
    (async () => {
      const codeBlocks = Array.from(
        node.querySelectorAll('pre > code[class*="language-"]'),
      ).filter((c) => !c.classList.contains("language-mermaid"));
      if (codeBlocks.length) {
        const { highlight } = await import("./highlight");
        if (!active) return;
        await Promise.all(codeBlocks.map(highlight));
      }
      const blocks = Array.from(
        node.querySelectorAll("pre > code.language-mermaid"),
      );
      if (blocks.length) {
        const { default: mermaid } = await loadMermaid();
        mermaid.initialize(mermaidConfig(theme));
        for (const block of blocks) {
          if (!active) break;
          try {
            const { svg } = await mermaid.render(
              "glintchart" + ++sequence,
              block.textContent,
            );
            if (!active) break;
            const div = document.createElement("div");
            div.className = "diagram";
            div.innerHTML = DOMPurify.sanitize(svg, {
              USE_PROFILES: { svg: true },
              FORBID_TAGS: ["foreignObject", "script", "image", "a", "filter"],
              FORBID_ATTR: ["href", "xlink:href", "filter"],
            });
            div.querySelectorAll(".node rect, .cluster rect").forEach((rect) => {
              rect.setAttribute("rx", "6");
              rect.setAttribute("ry", "6");
            });
            block.parentElement?.replaceWith(div);
            const observer = sizeDiagram(div, fitLabel, actualLabel, regionLabel);
            if (observer) diagramObservers.push(observer);
          } catch {
            /* The diagram source remains readable. */
          }
        }
      }
      if (!active || !renderedText.includes("$")) return;
      const [{ default: renderMath }] = await Promise.all([
        import("katex/contrib/auto-render"),
        import("katex/dist/katex.min.css"),
      ]);
      if (active)
        renderMath(node, {
          throwOnError: false,
          trust: false,
          strict: "warn",
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "$", right: "$", display: false },
          ],
        });
    })().catch(() => {});
    return () => {
      active = false;
      copyTimers.forEach((timer) => clearTimeout(timer));
      diagramObservers.forEach((observer) => observer.disconnect());
    };
  }, [renderedText, cwd, previousCwd, streaming, theme, copyLabel, copiedLabel, fitLabel, actualLabel, regionLabel]);
  return <div className="markdown" ref={root} />;
});

export default Markdown;
