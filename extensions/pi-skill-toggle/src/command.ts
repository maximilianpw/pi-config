import type { ExtensionCommandContext, Skill } from "@earendil-works/pi-coding-agent";
import { frontmatterMode, loadOverrides, mergeOverrides, saveOverrides, type SkillOverrides } from "./overrides.ts";
import type { SkillRecord } from "./types.ts";
import { showSkillToggleUi } from "./ui/overlay.ts";
import { modeLabel } from "./ui/view-model.ts";

export async function runToggleSkillsCommand(ctx: ExtensionCommandContext, overridesPath: string, applyProfile: (skills: Skill[]) => void): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/toggle-skills requires interactive mode", "error");
    return;
  }

  let overrides: SkillOverrides;
  try {
    overrides = await loadOverrides(overridesPath);
  } catch (error) {
    ctx.ui.notify(`Pi Skill Toggle: ${errorMessage(error)}`, "error");
    return;
  }

  // The session's base options carry the skills as loaded, before any run applied overrides.
  const base = ctx.getSystemPromptOptions().skills ?? [];
  applyProfile(base);
  const skills = toRecords(base, overrides);
  if (skills.length === 0) {
    ctx.ui.notify("Pi Skill Toggle: Pi loaded no skills", "info");
    return;
  }

  const result = await showSkillToggleUi(ctx, skills);
  if (result.action !== "apply") return;

  const changed = skills.filter((skill) => (result.desired.get(skill.name) ?? skill.mode) !== skill.mode);
  if (changed.length === 0) {
    ctx.ui.notify("Pi Skill Toggle: no changes to apply", "info");
    return;
  }

  try {
    // Re-read so choices saved by another session while the dialog was open are kept.
    const latest = await loadOverrides(overridesPath);
    await saveOverrides(overridesPath, mergeOverrides(latest, skills, result.desired));
  } catch (error) {
    ctx.ui.notify(`Pi Skill Toggle: failed to save overrides: ${errorMessage(error)}`, "error");
    return;
  }

  const lines = [`Pi Skill Toggle saved ${changed.length} change${changed.length === 1 ? "" : "s"}; they apply from the next message.`];
  for (const skill of changed.slice(0, 6)) {
    lines.push(`- ${skill.name}: ${modeLabel(skill.mode)} → ${modeLabel(result.desired.get(skill.name) ?? skill.mode)}`);
  }
  if (changed.length > 6) lines.push(`- … ${changed.length - 6} more`);
  ctx.ui.notify(lines.join("\n"), "info");
}

function toRecords(skills: readonly Skill[], overrides: SkillOverrides): SkillRecord[] {
  return skills
    .map((skill) => {
      const defaultMode = frontmatterMode(skill);
      return {
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
        source: `${skill.sourceInfo.scope} ${skill.sourceInfo.source}`,
        defaultMode,
        mode: overrides.get(skill.name) ?? defaultMode,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
