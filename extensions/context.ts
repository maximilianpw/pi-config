import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { computeSessionUsage } from "./shared/session-usage.ts";
import { dashboardFrame } from "./shared/dashboard-frame.ts";
import { findPromptSections } from "./context-view/vendor/prompt-blocks.ts";
import { buildUsageMap, calculateFitMapScale } from "./context-view/vendor/usage-map.ts";

const colors = {
  Instructions: "accent", Skills: "success", "Tool schemas": "warning",
  Conversation: "mdHeading", "Tool results": "error", Summaries: "muted",
} as const;

export function measureContext(prompt: string, tools: readonly unknown[], messages: readonly AgentMessage[]) {
  const sections = findPromptSections(prompt).map(({ name, start, end }) => ({ name, chars: end - start }));
  const skillChars = sections.reduce((sum, s) => sum + (s.name === "skills" ? s.chars : 0), 0);
  const buckets = {
    Instructions: Math.ceil((prompt.length - skillChars) / 4),
    Skills: Math.ceil(skillChars / 4),
    "Tool schemas": tools.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0,
    Conversation: 0, "Tool results": 0, Summaries: 0,
  };
  const results = new Map<string, number>();
  let cacheHit: number | undefined;
  for (const msg of messages) {
    if (msg.role === "system" || (msg.role === "bashExecution" && msg.excludeFromContext)) continue;
    if (msg.role === "assistant") {
      const { input, cacheRead, cacheWrite } = msg.usage;
      const size = input + cacheRead + cacheWrite;
      cacheHit = size > 0 ? Math.round(cacheRead / size * 100) : undefined;
    }
    const tokens = estimateTokens(msg);
    if (msg.role === "toolResult" || msg.role === "bashExecution") {
      const name = msg.role === "toolResult" ? msg.toolName : "user-bash";
      results.set(name, (results.get(name) ?? 0) + tokens);
      buckets["Tool results"] += tokens;
    } else if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
      buckets.Summaries += tokens;
    } else {
      buckets.Conversation += tokens;
    }
  }
  const categories = Object.entries(buckets).map(([id, tokens]) => ({ id, tokens }));
  return { categories, sections, cacheHit, results: [...results].sort((a,b) => b[1] - a[1]), total: categories.reduce((n,c) => n + c.tokens, 0) };
}

function paint(theme: Theme, key: string, text: string) {
  for (const [label, color] of Object.entries(colors)) if (label === key) return theme.fg(color, text);
  return theme.fg("dim", text);
}

export default function contextView(pi: ExtensionAPI) {
  pi.registerCommand("context", {
    description: "Local context map · Tab for prompt sections · f to fit",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      const active = new Set(pi.getActiveTools());
      const tools = pi.getAllTools().filter(t => active.has(t.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      const report = measureContext(ctx.getSystemPrompt(), tools, ctx.sessionManager.buildSessionProjection().messages);
      const totals = computeSessionUsage(ctx.sessionManager.getEntries());
      const reported = ctx.getContextUsage();
      const window = reported?.contextWindow ?? ctx.model?.contextWindow;
      const usage = { ...report, reported: window ? { contextWindow: window } : undefined };
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        let details = args.trim() === "sections";
        let fit = false;
        let scroll = 0;
        const count = (n: number) => n.toLocaleString("en-US");
        return {
          invalidate() {},
          handleInput(data) {
            if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "enter") || data === "q") return done();
            if (matchesKey(data, "tab")) { details = !details; scroll = 0; }
            if (data === "f") fit = !fit;
            if (matchesKey(data, "up") || data === "k") scroll--;
            if (matchesKey(data, "down") || data === "j") scroll++;
            tui.requestRender();
          },
          render(width) {
            const map = buildUsageMap(usage, Math.max(1, width - 4), 2, fit ? calculateFitMapScale(usage) : undefined);
            const lines: string[] = [];
            if (map) {
              for (let i = 0; i < map.cells.length; i += map.columns) {
                lines.push(map.cells.slice(i, i + map.columns).map(cell =>
                  paint(theme, cell.categoryId ?? "", cell.overflow ? "!" : cell.fill === "full" ? "█" : cell.fill === "partial" ? "▌" : "·")).join(""));
              }
            }
            lines.push(theme.fg("muted", "Estimated tokens · " + (fit ? "fit" : "window") + " scale"));
            if (details) {
              for (const { name, chars } of report.sections) lines.push(name.padEnd(22) + count(Math.ceil(chars / 4)));
              if (!report.sections.length) lines.push("No tagged prompt sections");
            } else {
              for (const { id, tokens } of report.categories) lines.push(paint(theme, id, "▪ " + id.padEnd(20)) + count(tokens));
              if (report.cacheHit !== undefined) lines.push(theme.fg("muted", "Last prompt cache hit · " + report.cacheHit + "%"));
              lines.push(theme.fg("muted", "Session totals · all branches"),
                `  Input ${count(totals.input)} · Output ${count(totals.output)}`,
                `  Cache read ${count(totals.cacheRead)} · Write ${count(totals.cacheWrite)}`);
              if (report.results.length) lines.push(theme.fg("muted", "Largest tool results"));
              for (const [name, tokens] of report.results) lines.push("  " + name.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 20).padEnd(20) + count(tokens));
            }
            const height = Math.max(1, tui.terminal.rows - 9);
            scroll = Math.max(0, Math.min(scroll, lines.length - height));
            const used = reported?.tokens == null ? "?" : count(reported.tokens);
            return dashboardFrame(theme, width, [theme.bold("Context · " + used + " / " + (window ? count(window) : "?") + " reported by Pi"),
              ...lines.slice(scroll, scroll + height),
              theme.fg("dim", "~" + count(report.total) + " estimated · Tab " + (details ? "usage" : "sections") + " · f fit · ↑↓ scroll · Esc close")
            ]);
          },
        };
      }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "95%" } });
    },
  });
}
