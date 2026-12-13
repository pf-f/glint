export const terminalTheme = {
  background: "#1A1C24",
  foreground: "#E2E5F0",
  cursor: "#9EB9FF",
};
export function bindTheme(theme: string) {
  const system = matchMedia("(prefers-color-scheme: dark)");
  let frame = 0;
  function apply() {
    const dark = theme === "dark" || (theme === "system" && system.matches);
    const next = dark ? "dark" : "light";
    const root = document.documentElement;
    const prev = root.dataset.resolvedTheme;
    if (prev && prev !== next) {
      cancelAnimationFrame(frame);
      root.classList.add("theme-switching");
      root.dataset.resolvedTheme = next;
      void root.offsetHeight;
      frame = requestAnimationFrame(() => {
        root.classList.remove("theme-switching");
      });
    } else {
      root.dataset.resolvedTheme = next;
    }
  }
  apply();
  system.addEventListener("change", apply);
  return () => {
    cancelAnimationFrame(frame);
    document.documentElement.classList.remove("theme-switching");
    system.removeEventListener("change", apply);
  };
}
