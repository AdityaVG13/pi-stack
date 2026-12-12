import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";

export { visibleWidth, wrapTextWithAnsi as wrap } from "@earendil-works/pi-tui";

export function truncate(text, width) {
  const clipped = truncateToWidth(text, width, "…");

  // Pi inserts SGR resets around the ellipsis even for a plain-text theme.
  return text.includes("\u001b") ? clipped : stripVTControlCharacters(clipped);
}
