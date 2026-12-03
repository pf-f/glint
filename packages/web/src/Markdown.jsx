import loadMermaid from "virtual:glint-mermaid";
import React, { useEffect, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
let sequence = 0;
export default function Markdown({ text, cwd, previousCwd, onFile }) {
  const root = useRef(null),
    openFile = useRef(onFile);
  openFile.current = onFile;
  useEffect(() => {
    const node = root.current;
    let active = true;
    const parsed = marked.parse(text, { async: false, gfm: true });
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
        try {
          const resolved = new URL(
            url,
            "file://" + encodeURI(cwd.replace(/\/$/, "") + "/"),
          );
          if (resolved.protocol !== "file:" || resolved.hostname) return;
          let path = decodeURIComponent(resolved.pathname);
          if (previousCwd && path.startsWith(previousCwd + "/"))
            path = cwd + path.slice(previousCwd.length);
          if (path === cwd || !path.startsWith(cwd + "/")) return;
          a.setAttribute("href", "#");
          a.title = path;
          a.addEventListener("click", (e) => {
            e.preventDefault();
            openFile.current?.(path);
          });
        } catch {
          /* Unsupported link syntax is displayed as text. */
        }
      } else {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
    });
    node.replaceChildren(fragment);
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
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          theme: "neutral",
          maxTextSize: 30000,
        });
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
              USE_PROFILES: { svg: true, svgFilters: true },
              FORBID_TAGS: ["foreignObject", "script", "image", "a"],
              FORBID_ATTR: ["href", "xlink:href"],
            });
            block.parentElement?.replaceWith(div);
          } catch {
            /* The diagram source remains readable. */
          }
        }
      }
      if (!active || !text.includes("$")) return;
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
    };
  }, [text, cwd, previousCwd]);
  return <div className="markdown" ref={root} />;
}
