import { basename } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { dashboardFrame } from "../shared/dashboard-frame.ts";
import type { SessionIndexClient } from "./index-client.ts";
import type { RecentSession } from "./index-store.ts";

interface LivePane { pane: string; state: string }

export function liveSessions(json: string) {
  const panes = new Map<string, LivePane>();
  const agents = JSON.parse(json)?.result?.agents;
  if (!Array.isArray(agents)) throw new Error("No Herdr agent list");
  for (const agent of agents) {
    const session = agent?.agent_session;
    if (agent?.agent !== "pi" || session?.source !== "herdr:pi" || typeof session.value !== "string" ||
      !session.value || typeof agent.pane_id !== "string" || !["id", "path"].includes(session.kind)) continue;
    panes.set(session.kind + ":" + session.value, { pane: agent.pane_id, state: clean(agent.agent_status ?? "unknown") });
  }
  return panes;
}

function clean(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

async function livePanes(pi: ExtensionAPI) {
  if (process.env.HERDR_ENV !== "1") return new Map<string, LivePane>();
  try {
    const result = await pi.exec("herdr", ["agent", "list"], { timeout: 1500 });
    if (result.code === 0) return liveSessions(result.stdout);
  } catch { /* Saved sessions remain accessible without Herdr. */ }
  return undefined;
}

export function matchPane(panes: Map<string, LivePane> | undefined, row: RecentSession) {
  return panes?.get("path:" + row.sessionPath) ?? panes?.get("id:" + row.sessionId);
}

function age(ms: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}

export async function openSessionDashboard(pi: ExtensionAPI, ctx: ExtensionCommandContext, index: SessionIndexClient,
  query: string, confirm: (ctx: ExtensionCommandContext, row: RecentSession) => Promise<boolean>) {
  const [rows, panes] = await Promise.all([index.recent(), livePanes(pi)]);
  const current = ctx.sessionManager.getSessionFile();
  const selected = await ctx.ui.custom<RecentSession | undefined>((tui, theme, keys, done) => {
    const input = new Input();
    input.setValue(query);
    let cursor = 0;
    const filter = () => rows.filter(row => (row.cwd + " " + row.sessionTitle).toLowerCase().includes(input.getValue().toLowerCase()));
    return {
      invalidate() {},
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return done(undefined);
        const hits = filter();
        if (matchesKey(data, "enter")) return done(hits[cursor]);
        if (keys.matches(data, "tui.select.up")) cursor = Math.max(0, cursor - 1);
        else if (keys.matches(data, "tui.select.down")) cursor = Math.max(0, Math.min(cursor + 1, hits.length - 1));
        else { input.handleInput(data); cursor = 0; }
        tui.requestRender();
      },
      render(width) {
        const hits = filter();
        const visible = Math.max(1, Math.min(14, tui.terminal.rows - 10));
        const start = Math.max(0, cursor - visible + 1);
        const lines = [theme.bold("Recent sessions · " + hits.length + (panes ? "" : " · Herdr unavailable")), ...input.render(Math.max(1, width - 4))];
        for (const [i, row] of hits.slice(start, start + visible).entries()) {
          const live = matchPane(panes, row);
          const state = row.sessionPath === current ? "current" : live?.state ?? "saved";
          const project = width > 62 ? truncateToWidth(clean(basename(row.cwd)), 16, "…", true) + " " : "";
          const label = age(row.modified).padStart(4) + "  " + state.padEnd(9) + project + clean(row.sessionTitle || "Untitled");
          lines.push(start + i === cursor ? theme.fg("accent", "› " + label) : "  " + label);
        }
        const row = hits[cursor];
        if (row) lines.push(theme.fg("muted", clean(row.cwd) + " · " + new Date(row.modified).toLocaleString()));
        else lines.push("No matching saved sessions");
        const action = !row || row.sessionPath === current ? "close" : matchPane(panes, row) ? "focus pane" : "resume";
        lines.push(theme.fg("dim", "↑↓ select · Enter " + action + " · Esc close · /find-all for full text"));
        return dashboardFrame(theme, width, lines);
      },
    };
  }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "95%" }, blocked: { kind: "question", message: "Recent sessions" } });
  if (!selected || selected.sessionPath === current) return;
  const live = matchPane(await livePanes(pi), selected);
  if (live?.pane !== matchPane(panes, selected)?.pane) {
    return ctx.ui.notify("Live session changed. Refresh /sessions.", "warning");
  }
  if (live) {
    const result = await pi.exec("herdr", ["agent", "focus", live.pane], { timeout: 2000 });
    if (result.code !== 0) ctx.ui.notify("Pane no longer available. Refresh /sessions.", "warning");
    return;
  }
  if (await confirm(ctx, selected)) await ctx.switchSession(selected.sessionPath);
}
