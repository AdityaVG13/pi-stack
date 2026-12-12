import { truncate, visibleWidth, wrap } from "#terminal";

function rows(text, expanded) {
  const content = text.replaceAll("\t", "   ");
  let layout;

  return {
    render(width) {
      if (!content || width <= 0) return [];

      if (layout?.width !== width) {
        const shown = expanded ? wrap(content, width) : content.split("\n");

        // Even a wrapped row can contain a grapheme wider than the viewport.
        const lines = shown.map(line => visibleWidth(line) > width ? truncate(line, width) : line);
        layout = { width, lines };
      }

      return layout.lines.slice();
    },
    invalidate() {
      layout = undefined;
    },
  };
}

export function toolRenderer(callText, resultText) {
  return {
    renderCall(args, second, third) {
      // OMP also proxies theme methods on its options. Only the third slot is unambiguous.
      const [theme, options] = third?.fg ? [third, second] : [second, third];
      const expanded = options?.expanded;

      return rows(callText(args, theme, expanded), expanded);
    },
    renderResult(result, options, theme, context) {
      const expanded = options?.expanded;

      return rows(resultText(result, theme, expanded, context?.args ?? context), expanded);
    },
  };
}
