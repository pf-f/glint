import hljs from "highlight.js/lib/common";
const extra = import.meta.glob(
  [
    "../../../node_modules/highlight.js/es/languages/*.js",
    "!../../../node_modules/highlight.js/es/languages/*.js.js",
  ],
  { import: "default" },
);
export async function highlight(block) {
  const name = Array.from(block.classList)
    .find((x) => x.startsWith("language-"))
    ?.slice(9);
  if (!name) return;
  if (!hljs.getLanguage(name)) {
    const load =
      extra["../../../node_modules/highlight.js/es/languages/" + name + ".js"];
    if (!load) return;
    hljs.registerLanguage(name, await load());
  }
  hljs.highlightElement(block);
}
