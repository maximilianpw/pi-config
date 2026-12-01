export type SkillInvocationMode = "agent-invocable" | "manual-only";

/** A skill Pi loaded, as shown in the toggle dialog. */
export interface SkillRecord {
  name: string;
  description: string;
  filePath: string;
  /** Where Pi loaded the skill from, such as `user`, `project`, or a package source. */
  source: string;
  /** Mode declared by the skill's own `disable-model-invocation` frontmatter. */
  defaultMode: SkillInvocationMode;
  /** Mode in effect once saved overrides apply. */
  mode: SkillInvocationMode;
}

export type SkillToggleUiResult =
  | { action: "cancel" }
  | { action: "apply"; desired: ReadonlyMap<string, SkillInvocationMode> };
