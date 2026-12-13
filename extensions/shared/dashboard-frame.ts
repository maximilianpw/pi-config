import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Pad every row: Pi composites overlay cells over the existing transcript. */
export function dashboardFrame(theme: Theme, width: number, lines: string[]): string[] {
  const border = (text: string) => theme.fg("borderAccent", text);
  if (width < 5) return lines.map(line => truncateToWidth(line, width));
  const rule = "─".repeat(width - 2);
  return [border("╭" + rule + "╮"),
    ...lines.map(line => border("│") + " " + truncateToWidth(line, width - 4, "…", true) + " " + border("│")),
    border("╰" + rule + "╯")];
}
