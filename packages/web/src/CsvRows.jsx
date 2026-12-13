import React, { useEffect, useRef, useState } from "react";
const height = 29,
  overscan = 4;
export default function CsvRows({
  data,
  totalRows,
  sort,
  desc,
  onSort,
  initialScroll = 0,
  onScrollSave,
}) {
  const ref = useRef(null);
  const save = useRef(onScrollSave);
  save.current = onScrollSave;
  const [range, setRange] = useState({ top: 0, size: 24 });
  useEffect(() => {
    const el = ref.current;
    el.scrollTop = initialScroll;
    let saveTimer = null;
    let pendingScroll = null;
    function update() {
      const top = Math.max(0, Math.floor((el.scrollTop - 35) / height));
      const size = Math.ceil(el.clientHeight / height) + 1;
      setRange((old) => (old.top === top && old.size === size ? old : { top, size }));
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    const scrolled = () => {
      update();
      pendingScroll = el.scrollTop;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const value = pendingScroll;
        pendingScroll = null;
        if (value != null) save.current?.(value);
      }, 200);
    };
    el.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", scrolled);
      clearTimeout(saveTimer);
      if (pendingScroll != null) save.current?.(pendingScroll);
    };
  }, []);
  const start = Math.max(0, range.top - overscan),
    end = Math.min(data.rows.length, range.top + range.size + overscan);
  const spacer = (count) =>
    count > 0 && (
      <tr aria-hidden="true" className="csv-spacer">
        <td colSpan={data.columns.length} style={{ height: height * count }} />
      </tr>
    );
  return (
    <div className="table-scroll" ref={ref}>
      <table aria-rowcount={totalRows == null ? -1 : totalRows + 1}>
        <thead>
          <tr>
            {data.columns.map((c, i) => (
              <th
                key={i}
                aria-sort={
                  sort === i ? (desc ? "descending" : "ascending") : "none"
                }
              >
                <button
                  onClick={() => {
                    ref.current.scrollTop = 0;
                    onSort(i);
                  }}
                >
                  {c}
                  {sort === i ? (desc ? " ↓" : " ↑") : ""}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {spacer(start)}
          {data.rows.slice(start, end).map((row, i) => (
            <tr className="csv-row" key={start + i}>
              {row.map((v, j) => (
                <td title={v} key={j}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
          {spacer(data.rows.length - end)}
        </tbody>
      </table>
    </div>
  );
}
