import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const TPS_STATUS_KEY = "tps";

export function computeSessionUsage(entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>) {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;

  for (const entry of entries) {
    let usage;
    if (entry.type === "usage") {
      usage = entry.usage;
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      usage = entry.message.usage;
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      usage = entry.message.usage;
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      usage = entry.usage;
    }

    if (!usage) continue;
    input += usage.input;
    output += usage.output;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    cost += usage.cost.total;
  }

  return { input, output, cacheRead, cacheWrite, cost };
}
