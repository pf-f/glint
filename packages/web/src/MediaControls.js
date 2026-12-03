import { useEffect } from "react";
export function useWheelZoom(ref, enabled, setZoom) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    function wheel(event) {
      if (!event.deltaY) return;
      event.preventDefault();
      setZoom((old) =>
        Math.min(400, Math.max(50, old + (event.deltaY < 0 ? 10 : -10))),
      );
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [ref, enabled, setZoom]);
}
export function dragMedia(e) {
  if (e.button !== 0) return;
  const el = e.currentTarget;
  const { clientX, clientY, pointerId } = e;
  const { scrollLeft, scrollTop } = el;
  el.setPointerCapture(pointerId);
  el.onpointermove = (event) => {
    el.scrollLeft = scrollLeft + clientX - event.clientX;
    el.scrollTop = scrollTop + clientY - event.clientY;
  };
  el.onlostpointercapture = () => {
    el.onpointermove = null;
  };
}
