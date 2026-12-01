import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SkillInvocationMode, SkillRecord } from "./types.ts";

/**
 * Invocation modes chosen in `/toggle-skills`, keyed by skill name. Skills are often installed
 * read-only (for example from the Nix store), so choices live here instead of in `SKILL.md`.
 * Only modes that differ from a skill's frontmatter are stored.
 */
export type SkillOverrides = ReadonlyMap<string, SkillInvocationMode>;

interface OverridesFile {
  skills: Record<string, SkillInvocationMode>;
}

/** The subset of Pi's `Skill` that overrides read and write. */
export interface OverridableSkill {
  name: string;
  disableModelInvocation: boolean;
}

export function parseOverrides(raw: string): SkillOverrides {
  const data: unknown = JSON.parse(raw);
  if (!isRecord(data) || !isRecord(data.skills)) {
    throw new Error('expected an object with a "skills" object');
  }
  const overrides = new Map<string, SkillInvocationMode>();
  for (const [name, mode] of Object.entries(data.skills)) {
    if (mode !== "agent-invocable" && mode !== "manual-only") {
      throw new Error(`skill "${name}" has invalid mode ${JSON.stringify(mode)}`);
    }
    overrides.set(name, mode);
  }
  return overrides;
}

export function serializeOverrides(overrides: SkillOverrides): string {
  const sorted = [...overrides].sort(([a], [b]) => a.localeCompare(b));
  const file: OverridesFile = { skills: Object.fromEntries(sorted) };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Reads the overrides file; a missing file means no overrides. */
export async function loadOverrides(path: string): Promise<SkillOverrides> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return new Map();
    throw error;
  }
  try {
    return parseOverrides(raw);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function saveOverrides(path: string, overrides: SkillOverrides): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, serializeOverrides(overrides), "utf8");
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export function frontmatterMode(skill: OverridableSkill): SkillInvocationMode {
  return skill.disableModelInvocation ? "manual-only" : "agent-invocable";
}

/** Sets each overridden skill's `disableModelInvocation`, which decides whether Pi lists it in the prompt. */
export function applyOverrides(skills: OverridableSkill[], overrides: SkillOverrides): void {
  for (const skill of skills) {
    const mode = overrides.get(skill.name);
    if (mode) skill.disableModelInvocation = mode === "manual-only";
  }
}

/**
 * Records the skills the dialog changed. Other entries are kept: skills left alone (which another
 * session may have toggled meanwhile) and skills not loaded here (another project's, a removed package's).
 */
export function mergeOverrides(
  existing: SkillOverrides,
  shown: readonly SkillRecord[],
  desired: ReadonlyMap<string, SkillInvocationMode>,
): SkillOverrides {
  const next = new Map(existing);
  for (const skill of shown) {
    const mode = desired.get(skill.name);
    if (!mode || mode === skill.mode) continue;
    if (mode === skill.defaultMode) next.delete(skill.name);
    else next.set(skill.name, mode);
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
