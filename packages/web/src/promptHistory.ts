// Only a focused, empty editor can initiate browsing. Once a recalled prompt is
// edited, ordinary textarea navigation resumes (including native soft wrapping).
export function historyStep({
  key,
  active,
  text,
  selected,
  composing,
  modifiers,
  menu,
}: {
  key: string;
  active: boolean;
  text: string;
  selected: boolean;
  composing: boolean;
  modifiers: boolean;
  menu: string | null;
}) {
  if (composing || modifiers || selected || menu) return null;
  if (active && key === "Escape") return "restore";
  if (key === "ArrowUp" && (active || text === "")) return "older";
  if (key === "ArrowDown" && active) return "newer";
  return null;
}

type PromptEntry = { id: string; text: string; at?: string };
export function mergeHistory(
  rows: PromptEntry[],
  page: PromptEntry[] | undefined,
) {
  const ids = new Set(rows.map((r) => r.id));
  return rows.concat(
    (page || []).filter((r) => {
      if (!r?.id || !r.text || ids.has(r.id)) return false;
      ids.add(r.id);
      return true;
    }),
  );
}
