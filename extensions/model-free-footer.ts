import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { computeSessionUsage, TPS_STATUS_KEY } from "./shared/session-usage.ts";

function sanitizeStatusText(text: string) {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export function installModelFreeFooter(
  ctx: ExtensionContext,
  setFooter: ExtensionContext["ui"]["setFooter"] = ctx.ui.setFooter.bind(ctx.ui),
) {
  if (ctx.mode !== "tui") return;

  // Spinner frames and streaming deltas don't change persisted usage.
  let cached: { session: string; leaf: string | null; cost: number } | undefined;
  setFooter((_tui, theme, footerData) => ({
    invalidate() {},
    render(width: number) {
      const session = ctx.sessionManager.getSessionId();
      const leaf = ctx.sessionManager.getLeafId();
      if (!cached || cached.session !== session || cached.leaf !== leaf) {
        const { cost } = computeSessionUsage(ctx.sessionManager.getEntries());
        cached = { session, leaf, cost };
      }
      const statuses = footerData.getExtensionStatuses();
      const left = [...statuses]
        .filter(([key]) => key !== TPS_STATUS_KEY)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitizeStatusText(text))
        .join(" ");
      const rate = sanitizeStatusText(statuses.get(TPS_STATUS_KEY) ?? "");
      const cost = cached.cost ? theme.fg("dim", `$${cached.cost.toFixed(3)}`) : "";
      const right = [rate, cost].filter(Boolean).join(" ");
      const remaining = width - visibleWidth(right);
      if (!right || remaining < Math.min(12, visibleWidth(left)) + 1) {
        return [truncateToWidth(left || right, width, "…")];
      }
      const status = truncateToWidth(left, remaining - 1, "…");
      return [status + " ".repeat(remaining - visibleWidth(status)) + right];
    },
  }));
}

export default function modelFreeFooter(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    installModelFreeFooter(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setFooter(undefined);
  });
}
