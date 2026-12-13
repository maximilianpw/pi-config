import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FALLBACK_MODELS } from "./cliproxyapi-models.ts";

async function available(binary: string) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try { await access(join(dir, binary), constants.X_OK); return true; } catch { /* try next directory */ }
  }
  return false;
}

async function metadata(path: string) {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const dependencies = "dependencies" in parsed && parsed.dependencies && typeof parsed.dependencies === "object"
      ? new Map(Object.entries(parsed.dependencies)) : new Map<string, unknown>();
    return { version: "version" in parsed ? parsed.version : undefined, dependencies };
  } catch { return undefined; }
}

/** Inspect only pinned package metadata. Never resolve auth, run package code or contact a remote. */
async function checkPin(pi: ExtensionAPI, dir: string, source: string) {
  const npm = /^npm:((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@([0-9]+\.[0-9]+\.[0-9]+)$/.exec(source);
  if (npm) {
    const pkg = await metadata(join(dir, "npm/node_modules", npm[1], "package.json"));
    return pkg?.version === npm[2];
  }
  const git = /^git:github\.com\/([a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+)@([0-9a-f]{40})$/.exec(source);
  if (!git) return undefined;
  try {
    const result = await pi.exec("git", ["-C", join(dir, "git/github.com", git[1]), "rev-parse", "HEAD"], { timeout: 1500 });
    return result.code === 0 && result.stdout.trim() === git[2];
  } catch { return false; }
}

export function missingFallbacks(settings: ReturnType<ExtensionAPI["getSettings"]>) {
  const ids = new Set(FALLBACK_MODELS.map(m => "cliproxyapi/" + m.id));
  const selected = new Set(settings.enabledModels ?? []);
  if (settings.defaultProvider === "cliproxyapi" && settings.defaultModel) selected.add("cliproxyapi/" + settings.defaultModel);
  return [...selected].filter(id => /^cliproxyapi\/[a-z0-9._-]+$/i.test(id) && !ids.has(id));
}

export default function doctor(pi: ExtensionAPI) {
  pi.registerCommand("doctor", {
    description: "Check Pi, model defaults, packages and terminal integrations locally",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") return;
      const dir = getAgentDir();
      const settings = pi.getSettings();
      const pkg = await metadata(join(dir, "package.json"));
      const sdks = ["pi-ai", "pi-agent-core", "pi-coding-agent", "pi-tui"];
      const versions = await Promise.all(sdks.map(async name => {
        const key = "@earendil-works/" + name;
        const installed = await metadata(join(dir, "node_modules", key, "package.json"));
        return installed?.version === VERSION && pkg?.dependencies.get(key) === VERSION;
      }));
      const lines: string[] = [];
      const check = (ok: boolean, text: string) => lines.push((ok ? "✓  " : "!  ") + text);
      check(versions.every(Boolean), "Pi " + VERSION + " · " + versions.filter(Boolean).length + "/4 SDK pins and installs match");
      const missing = missingFallbacks(settings);
      check(!missing.length, missing.length ? "Missing offline: " + missing.join(", ") : "CLIProxyAPI · configured fallback models covered");
      check(Boolean(ctx.model), "Current model · " + (ctx.model?.id ?? "none"));
      const pins = await Promise.all((settings.packages ?? []).map(p => checkPin(pi, dir, typeof p === "string" ? p : p.source)));
      check(pins.every(Boolean), "Package pins · " + pins.filter(Boolean).length + "/" + pins.length + " verified");
      const commands = new Set(pi.getCommands().map(c => c.name));
      const absent = ["commands", "skills-profile", "context", "review", "handoff", "find-all", "sessions", "checkpoint", "secrets"].filter(c => !commands.has(c));
      check(!absent.length, absent.length ? "Missing commands · " + absent.join(", ") : "Local commands loaded");
      const bins = ["git", "jj", "gh", "terminal-browser", "bun"];
      const missingBins = (await Promise.all(bins.map(async b => await available(b) ? "" : b))).filter(Boolean);
      check(!missingBins.length, missingBins.length ? "Missing CLI · " + missingBins.join(", ") : "CLI · " + bins.join(" · "));
      const pane = process.env.HERDR_PANE_ID;
      if (process.env.HERDR_ENV === "1" && pane) {
        let live = false;
        try {
          const result = await pi.exec("herdr", ["agent", "get", pane], { timeout: 1500 });
          const agent = JSON.parse(result.stdout)?.result?.agent;
          live = agent?.agent_session?.source === "herdr:pi" && agent?.screen_detection_skipped === true;
        } catch { /* no running server */ }
        check(live, live ? "Herdr · Pi lifecycle active" : "Herdr · no live Pi hook detected");
      } else if (process.env.REX_BLOCK) check(await available("rex"), "Rex CLI");
      else lines.push("–  No terminal integration active");
      lines.push("   " + pi.getActiveTools().length + " tools · " + (ctx.getSystemPromptOptions().skills?.length ?? 0) + " skills loaded");
      await ctx.ui.select("Pi doctor · local checks only · Esc to close", lines);
    },
  });
}
