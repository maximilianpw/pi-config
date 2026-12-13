import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProfile, projectGroups } from "./profiles.ts";
import { applyOverrides } from "./overrides.ts";

test("auto checks workspace ancestors only up to the repository root", t => {
  const parent = mkdtempSync(join(tmpdir(), "pi-groups-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repo = join(parent, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src"));
  writeFileSync(join(parent, "schema.sql"), "");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ dependencies: { react: "*", wrangler: "*" } }));
  assert.deepEqual(projectGroups(join(repo, "src")), new Set(["general", "research", "frontend", "infrastructure"]));
});

test("profiles narrow specialists without enabling manual skills, and overrides win", () => {
  const skills = ["coding-standards", "planetscale-example", "better-ui", "manual"].map(name => ({ name, disableModelInvocation: name === "manual" }));
  applyProfile(skills, "auto", new Set(["frontend"]));
  assert.deepEqual(skills.map(s => s.disableModelInvocation), [false, true, false, true]);
  applyOverrides(skills, new Map([["planetscale-example", "agent-invocable"]]));
  assert.equal(skills[1].disableModelInvocation, false);
});
