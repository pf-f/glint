import { useCallback, useLayoutEffect, useRef, useState } from "react";

// A file drag belongs to the whole conversation. The textarea still handles
// clipboard paste, but drops anywhere in this area share one upload path.
export function useFileDrop(editorKey, disabled, receive) {
  const [active, setActive] = useState(false);
  const expiry = useRef(null);
  const clear = useCallback(() => {
    clearTimeout(expiry.current);
    expiry.current = null;
    setActive(false);
  }, []);

  useLayoutEffect(() => {
    clear();
    return () => clearTimeout(expiry.current);
  }, [editorKey, disabled, clear]);

  useLayoutEffect(() => {
    if (!active) return;
    const escape = event => {
      if (event.key === "Escape") clear();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", clear);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", clear);
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [active, clear]);

  function over(event) {
    if (disabled || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    // React portals bubble through the conversation even when outside its DOM.
    if (!event.currentTarget.contains(event.target)) return;
    if (expiry.current === null) setActive(true);
    // Chromium repeats dragover while over a target. A cancelled external
    // drag can end without a final dragleave or dragend in this window.
    clearTimeout(expiry.current);
    expiry.current = setTimeout(clear, 1500);
  }
  function leave(event) {
    if (!event.currentTarget.contains(event.relatedTarget)) clear();
  }
  function drop(event) {
    clear();
    if (event.defaultPrevented) return;
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    if (!disabled && event.currentTarget.contains(event.target)) void receive(files);
  }

  return { active, handlers: { onDragEnter: over, onDragOver: over, onDragLeave: leave, onDrop: drop } };
}
