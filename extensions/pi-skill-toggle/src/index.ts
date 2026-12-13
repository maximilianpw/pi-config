import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { applyProfile, isProfile, profiles, projectGroups, type SkillProfile } from "./profiles.ts";
import { runToggleSkillsCommand } from "./command.ts";
import { applyOverrides, loadOverrides } from "./overrides.ts";

export default function piSkillToggle(pi: ExtensionAPI) {
  const overridesPath = join(getAgentDir(), "skill-toggle.json");
  let lastLoadError: string | undefined;

  let profile: SkillProfile = "all";
  let automatic = new Set<string>();
  function select(name: SkillProfile, cwd: string) {
    profile = name;
    automatic = name === "auto" ? projectGroups(cwd) : new Set();
  }
  pi.on("session_start", (_, ctx) => {
    const entry = ctx.sessionManager.getEntries().findLast((e) => e.type === "custom" && e.customType === "skills-profile");
    select(entry?.type === "custom" && isProfile(entry.data) ? entry.data : "all", ctx.cwd);
  });
  pi.registerCommand("skills-profile", {
    description: "Choose a session skill profile; explicit /toggle-skills choices win",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      const choice = args.trim() || await ctx.ui.select(`Skill profile · ${profile}`, [...profiles]);
      if (!choice) return;
      if (!isProfile(choice)) return ctx.ui.notify(`Choose: ${profiles.join(", ")}`, "warning");
      const overrides = await loadOverrides(overridesPath);
      select(choice, ctx.cwd);
      pi.appendEntry("skills-profile", choice);
      const skills = ctx.getSystemPromptOptions().skills ?? [];
      applyProfile(skills, profile, automatic);
      applyOverrides(skills, overrides);
      const active = skills.filter((skill) => !skill.disableModelInvocation).length;
      ctx.ui.notify(`${profile} · ${active} active · ${skills.length - active} manual from the next message`, "info");
    },
  });

  // Pi hands each run a copy of the loaded skills and renders the prompt's skill list from it,
  // so overrides apply without touching the (often read-only) SKILL.md files.
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const overrides = await loadOverrides(overridesPath);
      applyProfile(event.systemPromptOptions.skills, profile, automatic);
      applyOverrides(event.systemPromptOptions.skills, overrides);
      lastLoadError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === lastLoadError) return;
      lastLoadError = message;
      ctx.ui.notify(`Pi Skill Toggle: overrides not applied: ${message}`, "warning");
    }
  });

  pi.registerCommand("toggle-skills", {
    description: "Toggle whether skills are agent-invocable or manual-only",
    handler: async (_args, ctx) => {
      await runToggleSkillsCommand(ctx, overridesPath, (skills) => applyProfile(skills, profile, automatic));
    },
  });
}
