import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { OverridableSkill } from "./overrides.ts";

export const profiles = ["all", "auto", "general", "frontend", "infrastructure", "database", "research", "minimal"] as const;
export type SkillProfile = typeof profiles[number];
export function isProfile(name: unknown): name is SkillProfile {
  return profiles.some((profile) => profile === name);
}

// Keep unknown/project-specific skills available. Never implicitly enable a manual skill.
function group(name: string) {
  if (name.startsWith("planetscale-")) return "database";
  if (["better-ui", "emil-design-eng", "explainer-motion", "psychopomp"].includes(name)) return "frontend";
  if (name === "cloudflare-composition-root") return "infrastructure";
  if (["socratic-tutor", "improve", "first-principles"].includes(name)) return "research";
  if (["file-pr", "babysit-pr", "pr-prep", "pr-brief", "leaving-pr-comments", "takeover", "modernize"].includes(name)) return "general";
  return "core";
}

/** Inspect only project markers, once per profile selection, never environment files. */
export function projectGroups(cwd: string): Set<string> {
  const groups = new Set(["general", "research"]);
  for (let dir = cwd; ; dir = dirname(dir)) {
    const has = (file: string) => existsSync(join(dir, file));
    if (["wrangler.toml", "wrangler.json", "wrangler.jsonc", "alchemy.run.ts", "flake.nix"].some(has)) groups.add("infrastructure");
    if (["drizzle.config.ts", "prisma/schema.prisma", "schema.sql"].some(has)) groups.add("database");
    if (["vite.config.ts", "next.config.js", "index.html"].some(has)) groups.add("frontend");
    if (has("package.json")) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        const names = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
        if (names.some((n) => ["react", "vue", "svelte", "next", "@angular/core"].includes(n))) groups.add("frontend");
        if (names.some((n) => ["drizzle-orm", "pg", "mysql2", "postgres"].includes(n) || n.startsWith("@planetscale/"))) groups.add("database");
        if (names.some((n) => ["wrangler", "alchemy", "@cloudflare/workers-types"].includes(n))) groups.add("infrastructure");
      } catch {
        // A partial/unreadable manifest is not evidence for hiding a specialist skill.
        return new Set(profiles);
      }
    }
    if (dir === dirname(dir) || has(".git") || has(".jj")) return groups;
  }
}

export function applyProfile(skills: OverridableSkill[] | undefined, profile: SkillProfile, automatic: ReadonlySet<string>) {
  if (profile === "all") return;
  for (const skill of skills ?? []) {
    const category = group(skill.name);
    if (category === "core" || (category === "general" && profile !== "minimal")) continue;
    if (profile === "auto" ? !automatic.has(category) : category !== profile) skill.disableModelInvocation = true;
  }
}
