import { basename, parse, resolve } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";

import { detectVcs, runVcsCommand, type RunVcsCommand, type VcsKind } from "./shared/vcs.ts";

export type { RunVcsCommand } from "./shared/vcs.ts";

const WIDGET_ID = "vcs-status-widget";

function changedFileLabel(count: number) {
  const fileLabel = count === 1 ? "file" : "files";
  return `${count} ${fileLabel}`;
}

export function projectName(cwd: string, home = process.env.HOME ?? process.env.USERPROFILE) {
  const resolvedCwd = resolve(cwd);
  if (home && resolvedCwd === resolve(home)) return "~";
  return basename(resolvedCwd) || parse(resolvedCwd).root;
}

function separator(theme: Theme) {
  return ` ${theme.fg("dim", "›")} `;
}

function colorVcsSummary(summary: string, theme: Theme) {
  const parts = summary.split(" · ");
  const head = parts.shift() ?? summary;
  let coloredHead = theme.fg("muted", head);
  if (head.startsWith(" ")) {
    coloredHead = `${theme.fg("warning", "")} ${theme.fg("success", head.replace(/^\s+/u, ""))}`;
  } else if (head.startsWith("󱗆 ")) {
    coloredHead = `${theme.fg("warning", "󱗆")} ${theme.fg("success", head.replace(/^󱗆\s+/u, ""))}`;
  }

  return [coloredHead, ...parts.map((part, index) =>
    theme.fg(index === parts.length - 1 ? "dim" : "muted", part),
  )].join(` ${theme.fg("dim", "·")} `);
}

type ThinkingLevel = Exclude<ExtensionContext["thinkingLevel"], undefined>;

const RAINBOW_COLORS = [
  "error",
  "warning",
  "success",
  "mdLinkUrl",
  "accent",
  "mdHeading",
  "customMessageLabel",
] satisfies readonly ThemeColor[];

function rainbowText(text: string, theme: Theme) {
  return [...text]
    .map((character, index) => theme.fg(RAINBOW_COLORS[index % RAINBOW_COLORS.length]!, character))
    .join("");
}

function contextMeter(theme: Theme, percent: number | null | undefined, compact: boolean) {
  if (percent == null || !Number.isFinite(percent)) return theme.fg("dim", "—");
  const used = Math.max(0, Math.min(100, percent));
  const fill = Math.round(used * 8 / 100);
  const gauge = compact
    ? "○◔◑◕●"[Math.round(used / 25)]
    : "━".repeat(fill) + "─".repeat(8 - fill);
  const color = percent > 90 ? "error" : percent > 70 ? "warning" : "dim";
  return theme.fg(color, `${gauge} ${Math.round(percent)}%`);
}

export function formatStatusBar(
  ctx: ExtensionContext,
  vcsSummary: string | undefined,
  width: number,
  percent: number | null | undefined,
  theme: Theme = ctx.ui.theme,
) {
  const name = (ctx.model?.name ?? ctx.model?.id ?? "no-model").replace(/ via CLIProxyAPI\b/, "");
  const thinkingLevel: ThinkingLevel = ctx.thinkingLevel ?? "off";
  const project = theme.fg("success", projectName(ctx.cwd));
  const sep = separator(theme);
  const label = (compact: boolean) => {
    const model = compact
      ? name.replace(/^GPT [\d.]+ (Astra|Sol|Luna)\b/, "$1").replace(/^Claude (Opus|Fable) [\d.]+$/, "$1")
      : name;
    const parts = [theme.fg("customMessageLabel", model)];
    if (ctx.model?.reasoning) parts.push(rainbowText(compact ? thinkingLevel : `think:${thinkingLevel}`, theme));
    parts.push(compact ? project : theme.fg("mdLink", "") + " " + project);
    if (vcsSummary) {
      const head = vcsSummary.split(" · ", 1)[0]!.replace(/^(?:|󱗆) /u, "");
      parts.push(compact ? theme.fg("success", head) : colorVcsSummary(vcsSummary, theme));
    }
    return parts.join(sep);
  };

  // Reserve the widest reading even while usage is unknown after compaction.
  const full = label(false);
  const fullWidth = visibleWidth(full);
  const wideRoom = width - visibleWidth("  ━━━━━━━━ 100%");
  const narrowRoom = width - visibleWidth("  ● 100%");
  const compactMeter = width < 72 || (fullWidth > wideRoom && fullWidth <= narrowRoom);
  const meter = contextMeter(theme, percent, compactMeter);
  const room = width - visibleWidth(meter);
  if (room < 4) return truncateToWidth(meter, width, "");
  const available = compactMeter ? narrowRoom : wideRoom;
  const left = fullWidth <= available ? full : truncateToWidth(label(true), Math.max(1, available), "…");
  return left + " ".repeat(room - visibleWidth(left)) + meter;
}

function showWidget(ctx: ExtensionContext, summary: string | undefined) {
  ctx.ui.setWidget(WIDGET_ID, (_tui, theme) => {
    // Pi projects the branch to compute usage. Don't repeat that for spinner frames or resizes.
    let cached: { leaf: string | null; model: ExtensionContext["model"]; percent: number | null | undefined } | undefined;
    return {
      invalidate() {},
      render(width) {
        const leaf = ctx.sessionManager.getLeafId();
        const model = ctx.model;
        if (!cached || cached.leaf !== leaf || cached.model !== model) {
          cached = { leaf, model, percent: ctx.getContextUsage()?.percent };
        }
        const inset = width > 10 ? " " : "";
        return [inset + formatStatusBar(ctx, summary, width - inset.length * 2, cached.percent, theme)];
      },
    };
  });
}

const JJ_SUMMARY_TEMPLATE =
  'change_id.shortest() ++ "\\n" ++ description.first_line() ++ "\\n" ++ self.diff().files().len()';

/** One jj process takes one working-copy snapshot instead of racing several. */
async function getJjSummary(cwd: string, runCommand: RunVcsCommand) {
  const output = await runCommand("jj", ["log", "-r", "@", "--no-graph", "-T", JJ_SUMMARY_TEMPLATE], cwd);
  const [changeId = "", description = "", changed = "0"] = output.split("\n");
  const label = description.trim() || "no description";
  return `󱗆 ${changeId.trim()} · ${label} · ${changedFileLabel(Number.parseInt(changed, 10) || 0)}`;
}

/** `--no-optional-locks` keeps the widget from taking index.lock while the agent runs git. */
async function getGitSummary(cwd: string, runCommand: RunVcsCommand) {
  const status = await runCommand(
    "git",
    ["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
    cwd,
  );
  let branch = "";
  let oid = "";
  let changed = 0;
  for (const line of status.split("\n")) {
    if (line.startsWith("# branch.head ")) branch = line.slice("# branch.head ".length);
    else if (line.startsWith("# branch.oid ")) oid = line.slice("# branch.oid ".length);
    else if (line.length > 0 && !line.startsWith("#")) changed += 1;
  }
  const label = branch && branch !== "(detached)" ? branch : `detached ${oid.slice(0, 7)}`;
  return ` ${label} · ${changedFileLabel(changed)}`;
}

/**
 * Summarizes the working copy. Detected repositories are remembered per cwd so later
 * refreshes spawn a single process; directories without a VCS are probed again.
 */
export function createSummarizer(runCommand: RunVcsCommand = runVcsCommand) {
  const detected = new Map<string, VcsKind>();
  return async (cwd: string) => {
    const kind = detected.get(cwd) ?? (await detectVcs(cwd, runCommand));
    if (!kind) return undefined;
    detected.set(cwd, kind);
    return kind === "jj" ? getJjSummary(cwd, runCommand) : getGitSummary(cwd, runCommand);
  };
}

export function getSummary(cwd: string, runCommand: RunVcsCommand = runVcsCommand) {
  return createSummarizer(runCommand)(cwd);
}

export async function updateWidget(
  ctx: ExtensionContext,
  isCurrent: () => boolean = () => true,
  summarize: (cwd: string) => Promise<string | undefined> = getSummary,
) {
  if (!ctx.hasUI) return;

  // A failed repository probe must not hide the model or the context meter.
  const summary = await summarize(ctx.cwd).catch(() => undefined);
  if (isCurrent()) showWidget(ctx, summary);
}

type Refresh = (ctx: ExtensionContext, isCurrent: () => boolean) => Promise<void>;

export function createRefreshCoordinator(refresh: Refresh) {
  let active = false;
  let epoch = 0;
  let latestContext: ExtensionContext | undefined;
  let inFlight: Promise<void> | undefined;
  let pending = false;
  let activeWaiters: Array<() => void> = [];
  let pendingWaiters: Array<() => void> = [];

  const resolveWaiters = (waiters: Array<() => void>) => {
    for (const resolve of waiters) resolve();
  };

  const resolvePendingWaiters = () => {
    resolveWaiters(pendingWaiters);
    pendingWaiters = [];
  };

  const resolveActiveWaiters = () => {
    resolveWaiters(activeWaiters);
    activeWaiters = [];
  };

  const startNext = () => {
    if (!active || inFlight || !pending || !latestContext) return;

    pending = false;
    const ctx = latestContext;
    const batchEpoch = epoch;
    activeWaiters = pendingWaiters;
    pendingWaiters = [];
    inFlight = Promise.resolve()
      .then(() =>
        refresh(
          ctx,
          () => active && epoch === batchEpoch && latestContext?.cwd === ctx.cwd,
        ),
      )
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => {
        resolveActiveWaiters();
        inFlight = undefined;
        startNext();
      });
  };

  const enqueue = (ctx: ExtensionContext | undefined, waitForBatch: boolean) => {
    if (!active) return Promise.resolve();
    if (ctx) latestContext = ctx;
    pending = true;
    const completed = waitForBatch
      ? new Promise<void>((resolve) => pendingWaiters.push(resolve))
      : Promise.resolve();
    startNext();
    return completed;
  };

  return {
    activate(ctx: ExtensionContext) {
      active = true;
      epoch += 1;
      latestContext = ctx;
      pending = false;
      resolvePendingWaiters();
      return epoch;
    },
    request(ctx: ExtensionContext) {
      return enqueue(ctx, true);
    },
    stop() {
      active = false;
      epoch += 1;
      latestContext = undefined;
      pending = false;
      resolveActiveWaiters();
      resolvePendingWaiters();
    },
  };
}

export interface VcsStatusWidgetOptions {
  summarize?: (cwd: string) => Promise<string | undefined>;
}

export function createVcsStatusWidget(options: VcsStatusWidgetOptions = {}) {
  return function vcsStatusWidget(pi: ExtensionAPI) {
    const baseSummarize = options.summarize ?? createSummarizer();
    let lastSummary: { cwd: string; summary: string | undefined } | undefined;
    const summarize = async (cwd: string) => {
      const summary = await baseSummarize(cwd);
      lastSummary = { cwd, summary };
      return summary;
    };
    const refresh = createRefreshCoordinator((ctx, isCurrent) => updateWidget(ctx, isCurrent, summarize));

    // Model and thinking changes only alter the label, so re-render from the last VCS summary.
    const rerender = (ctx: ExtensionContext) => {
      if (!ctx.hasUI) return;
      if (lastSummary?.cwd !== ctx.cwd) {
        void refresh.request(ctx);
        return;
      }
      showWidget(ctx, lastSummary.summary);
    };

    pi.on("session_start", async (_event, ctx) => {
      refresh.activate(ctx);
      await refresh.request(ctx);
    });

    pi.on("input", (_event, ctx) => {
      void refresh.request(ctx);
      return { action: "continue" };
    });

    pi.on("agent_settled", (_event, ctx) => {
      void refresh.request(ctx);
    });

    pi.on("model_select", (_event, ctx) => rerender(ctx));
    pi.on("thinking_level_select", (_event, ctx) => rerender(ctx));

    pi.on("session_shutdown", async (_event, ctx) => {
      refresh.stop();
      lastSummary = undefined;
      if (ctx.hasUI) ctx.ui.setWidget(WIDGET_ID, undefined);
    });
  };
}

export default createVcsStatusWidget();
