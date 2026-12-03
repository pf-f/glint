// The first color is Ink Dark, the second Paper Light.
const palette = {
  "bg-canvas": ["#131416", "#FEFDFC"],
  "bg-sidebar": ["#181A1E", "#F3F3F2"],
  "bg-surface-1": ["#1E2026", "#FEFDFC"],
  "bg-surface-2": ["#262931", "#EEF0F4"],
  "bg-hover": ["rgba(255,255,255,.05)", "rgba(0,0,0,.04)"],
  "border-subtle": ["#272A32", "#E5E7EB"],
  "border-focus": ["#8CAFFF", "#355BD0"],
  "text-primary": ["#ECEEF2", "#16181D"],
  "text-muted": ["#9499A6", "#666D7A"],
  "text-faint": ["#8A91A1", "#6B7280"],
  "accent-primary": ["#97B4FF", "#3459C1"],
  "accent-strong": ["#BCCFFF", "#294799"],
  "accent-contrast": ["#141B2F", "#FEFDFC"],
  "danger-solid": ["#D94848", "#C83737"],
  "state-needs": ["#F59E0B", "#D97706"],
  "state-failed": ["#EF4444", "#DC2626"],
  "state-working": ["#3B82F6", "#2563EB"],
  "state-unread": ["#939DF5", "#555ABE"],
  scrim: ["#0007", "#171C2959"],
  shadow: ["0 14px 52px #0004", "0 14px 52px #18243b16, 0 2px 8px #18243b0a"],
  "card-shadow": ["0 1px 3px #0002", "0 2px 5px #19233c08"],
};
export const terminalTheme = {
  background: "#1A1C24",
  foreground: "#E2E5F0",
  cursor: "#9EB9FF",
};
export function bindTheme(theme: string) {
  const system = matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    const dark = theme === "dark" || (theme === "system" && system.matches);
    const root = document.documentElement;
    root.style.colorScheme = dark ? "dark" : "light";
    root.dataset.resolvedTheme = dark ? "dark" : "light";
    for (const [key, colors] of Object.entries(palette))
      root.style.setProperty("--" + key, colors[dark ? 0 : 1]);
    root.style.setProperty("--terminal-bg", terminalTheme.background);
  }
  apply();
  system.addEventListener("change", apply);
  return () => system.removeEventListener("change", apply);
}
