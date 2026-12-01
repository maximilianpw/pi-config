import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { runToggleSkillsCommand } from "./command.ts";
import { applyOverrides, loadOverrides } from "./overrides.ts";

export default function piSkillToggle(pi: ExtensionAPI) {
  const overridesPath = join(getAgentDir(), "skill-toggle.json");
  let lastLoadError: string | undefined;

  // Pi hands each run a copy of the loaded skills and renders the prompt's skill list from it,
  // so overrides apply without touching the (often read-only) SKILL.md files.
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      applyOverrides(event.systemPromptOptions.skills, await loadOverrides(overridesPath));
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
      await runToggleSkillsCommand(ctx, overridesPath);
    },
  });
}
