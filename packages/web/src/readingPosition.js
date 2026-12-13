import { useCallback, useLayoutEffect, useRef, useState } from "react";

const gap = el => el.scrollHeight - el.clientHeight - el.scrollTop;

// Store only a row identifier and its offset. Reflow, earlier pages and new
// turns can all change the pixel distance from the beginning of the thread.
function bookmark(el, events) {
  if (!el || !events?.length) return null;
  const top = el.getBoundingClientRect().top;
  const rows = el.querySelectorAll(".timeline > [data-reading-seq]");
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo];
  if (!row) return null;
  return { seq: Number(row.dataset.readingSeq), offset: row.getBoundingClientRect().top - top, count: events.length };
}

function restore(el, saved) {
  const row = el.querySelector('.timeline > [data-reading-seq="' + saved.seq + '"]');
  if (!row) return false;
  el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset;
  return true;
}

export function useReadingPosition(host, id, detail, positions) {
  const key = JSON.stringify([host, id]);
  const scroll = useRef(null);
  const [timeline, setTimeline] = useState(null);
  const [showJumpBottom, showJump] = useState(false);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const prepend = useRef(null);
  const firstSeq = detail?.events[0]?.seq;

  function leave() {
    const stored = positions.current;
    if (id && detail) {
      const saved = !follow.current && bookmark(scroll.current, detail.events);
      stored.delete(key);
      if (saved) stored.set(key, saved);
      if (stored.size > 64) stored.delete(stored.keys().next().value);
    }
    prepend.current = null;
    follow.current = true;
    showJump(false);
  }

  function beforePrepend() {
    const el = scroll.current;
    if (follow.current && el && gap(el) < 48) return;
    follow.current = false;
    if (el) prepend.current = { key, firstSeq, saved: bookmark(el, detail.events),
      height: el.scrollHeight, top: el.scrollTop };
  }

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !timeline || !el.contains(timeline)) return;
    const saved = positions.current.get(key);
    follow.current = !saved || !restore(el, saved);
    if (follow.current) el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
    showJump(!follow.current && gap(el) > 160);
    const observer = new ResizeObserver(() => {
      if (follow.current) {
        // ResizeObserver runs after layout and before the same frame paints.
        // Avoid a second scroll on the next frame for each stream update.
        if (gap(el) > 1) el.scrollTop = el.scrollHeight;
        lastTop.current = el.scrollTop;
      } else showJump(gap(el) > 160);
    });
    observer.observe(el);
    observer.observe(timeline);
    return () => observer.disconnect();
  }, [key, timeline, positions]);

  useLayoutEffect(() => {
    const prev = prepend.current;
    const el = scroll.current;
    if (!prev || prev.key !== key || !el || prev.firstSeq === firstSeq) return;
    if (!prev.saved || !restore(el, prev.saved))
      el.scrollTop = prev.top + el.scrollHeight - prev.height;
    lastTop.current = el.scrollTop;
    showJump(gap(el) > 160);
    prepend.current = null;
  }, [key, firstSeq]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && follow.current && detail) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, [detail?.events]);

  function onScroll(event) {
    const el = event.currentTarget;
    const distance = gap(el);
    if (el.scrollTop < lastTop.current - 2 && distance > 48) follow.current = false;
    else if (distance < 48) follow.current = true;
    lastTop.current = el.scrollTop;
    showJump(!!id && !follow.current && distance > 160);
  }

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scroll.current;
    if (!el) return;
    follow.current = true;
    showJump(false);
    // A native animation across hundreds of rows can take more than a second.
    // Skip the unreadable fly-through, but keep a short motion cue nearby.
    const animate = smooth && gap(el) < el.clientHeight * 2 &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: animate ? "smooth" : "instant" });
  }, []);

  return {scroll, follow, leave, beforePrepend, onScroll, scrollToBottom, showJumpBottom, setTimeline};
}
